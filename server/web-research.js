/* Search, fetch and scrape for the web tools and /api/web. Dependencies are
   passed in, so provider and cache behaviour can be tested offline. */
'use strict';

const { htmlAttributes } = require('./html-text');
const { createWebSources } = require('./web-sources');
const { rankResults, queryTerms, coverage, KEEP, GOOD } = require('./web-rank');

// The search page gets a browser-like string. Page fetches say who they are:
// firewalls refuse the shortened browser string more often than an honest one.
// The few sites that refuse the honest one get one retry with the other.
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
const FETCH_AGENT = 'TricorderAgent/1.0 (self-hosted assistant)';
// Eight page downloads at once, one per host: the limit protects the sites.
const FETCH_GLOBAL = 8, FETCH_PER_HOST = 1;
const PAGE_BYTES = 300000;
const RESULT_BUDGET = 7800; // fits the default 8k background and 12k chat caps
// DuckDuckGo answers a burst of searches with HTTP 202 (bot check). Requests are
// serialized with a gap, a blocked one is retried with growing waits, and the
// gap widens for a while after a block, so that the queries queued behind it do
// not walk into the same wall.
const DDG_GAP_MS = 800, DDG_RETRY_MS = 2500, DDG_RETRIES = 2;
const DDG_COOLDOWN_MS = 60000, DDG_COOLDOWN_GAP_MS = 4000;
// SearXNG asks several engines at once, and those engines rate-limit too.
const SEARXNG_GAP_MS = 1500, SEARXNG_TIMEOUT_MS = 10000;
const PROVIDERS = ['searxng', 'duckduckgo', 'brave'];

function boundedInt(value, fallback, min, max) {
    return Number.isFinite(Number(value)) && value != null ? Math.min(max, Math.max(min, Math.floor(Number(value)))) : fallback;
}

function pageUrl(raw) {
    let url;
    try { url = new URL(String(raw || '')); } catch { throw new Error('A valid http(s) URL is required'); }
    if (!/^https?:$/.test(url.protocol)) throw new Error('Web tools fetch http(s) URLs only. For a local file, use read_file.');
    if (url.username || url.password) throw new Error('Use http_request for URLs requiring credentials');
    if (url.href.length > 2048) throw new Error('URL exceeds 2048 characters');
    url.hash = '';
    return url.href;
}

function createCache({ ttl = 600000, max = 50, now = Date.now } = {}) {
    const values = new Map(), pending = new Map(), generations = new Map();
    let sequence = 0;
    return async function cached(key, work, { fresh = false, accept = () => true } = {}) {
        const hit = values.get(key);
        if (!fresh && hit && now() - hit.at < ttl) {
            values.delete(key); values.set(key, hit);
            return { value: structuredClone(hit.value), cached: true };
        }
        if (hit && now() - hit.at >= ttl) values.delete(key);
        const pendingKey = key + (fresh ? ':fresh' : ':normal');
        const joined = pending.has(pendingKey);
        if (!joined) {
            const generation = ++sequence;
            generations.set(key, generation);
            const job = Promise.resolve().then(work).then(value => {
                if (generations.get(key) === generation && accept(value)) {
                    values.delete(key); values.set(key, { value: structuredClone(value), at: now() });
                    while (values.size > max) values.delete(values.keys().next().value);
                }
                return value;
            }).finally(() => {
                pending.delete(pendingKey);
                if (generations.get(key) === generation) generations.delete(key);
            });
            pending.set(pendingKey, job);
        }
        return { value: structuredClone(await pending.get(pendingKey)), cached: joined };
    };
}

function challengePage(data) {
    return /anomaly-modal|challenge-form|<title[^>]*>\s*(?:just a moment|access denied|attention required)|cf-chl-/i.test(data);
}

// Keep passages verbatim and return offsets so another call can read adjacent
// text from the same cached page. Scoring only chooses a starting point.
function passageStart(text, query, size) {
    const words = [...new Set((query.toLowerCase().match(/[\p{L}\p{N}_-]{2,}/gu) || []))].slice(0, 32);
    if (!words.length) return { start: 0, matched: false };
    const lower = text.toLowerCase();
    const margin = Math.min(200, Math.floor(size / 5));
    const width = Math.min(1000, size - margin);
    let best = -1, bestIndex = 0;
    const lines = /[^\n]+/g;
    let line;
    while ((line = lines.exec(text))) {
        // Bounded windows also handle a minified document with no paragraphs.
        for (let offset = 0; offset < line[0].length; offset += Math.max(100, Math.floor(width / 2))) {
            const index = line.index + offset;
            const window = lower.slice(index, index + width);
            const score = words.reduce((sum, word) => sum + (window.includes(word) ? 1 : 0), 0)
                + (window.includes(query.toLowerCase()) ? 2 : 0);
            if (score > best) { best = score; bestIndex = index; }
        }
    }
    if (best <= 0) return { start: 0, matched: false };
    return { start: Math.max(0, bestIndex - margin), matched: true };
}

function fitSearch(payload) {
    // Trim text before sacrificing citations; never shorten URLs into broken
    // links or let a caller's generic output clamp split JSON mid-string.
    while (JSON.stringify(payload).length > RESULT_BUDGET) {
        const longest = payload.results.reduce((a, r) => !a || r.snippet.length > a.snippet.length ? r : a, null);
        if (longest && longest.snippet.length > 180) longest.snippet = longest.snippet.slice(0, Math.max(180, longest.snippet.length - 200));
        else if (payload.images.length) payload.images.pop();
        else if (payload.results.length) payload.results.pop();
        else break;
        payload.truncated = true;
    }
    if (!payload.images.length) delete payload.image_usage;
    return payload;
}

// At most `global` jobs at once and `perHost` per host; FIFO within each.
function createLimiter({ global = FETCH_GLOBAL, perHost = FETCH_PER_HOST } = {}) {
    let running = 0;
    const hosts = new Map(), queue = [];
    function pump() {
        for (let i = 0; i < queue.length && running < global; i++) {
            const job = queue[i];
            if ((hosts.get(job.host) || 0) >= perHost) continue;
            queue.splice(i--, 1);
            running++; hosts.set(job.host, (hosts.get(job.host) || 0) + 1);
            Promise.resolve().then(job.work).then(job.resolve, job.reject).finally(() => {
                running--;
                const n = hosts.get(job.host) - 1;
                if (n) hosts.set(job.host, n); else hosts.delete(job.host);
                pump();
            });
        }
    }
    return (host, work) => new Promise((resolve, reject) => { queue.push({ host, work, resolve, reject }); pump(); });
}

function createWebResearch({ request, readable, stripTags, scrape, gatherImages, header = () => '',
    limits = {}, env = process.env, now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), log = () => {} }) {
    const cache = createCache({ now });
    const limited = createLimiter(limits);
    const sources = createWebSources({ request, stripTags, env, now, sleep, log });
    // A search result must name a public host: metasearch engines sometimes pass
    // on a relative redirect that reads as a host without a dot.
    const resultUrl = raw => { try { const url = pageUrl(raw); return new URL(url).hostname.includes('.') ? url : null; } catch { return null; } };

    // One request at a time per upstream, at least gap() ms apart.
    function spacedTurns(gap) {
        let queue = Promise.resolve(), last = 0;
        return () => {
            const turn = queue.then(async () => {
                const wait = last + gap() - now();
                if (wait > 0) await sleep(wait);
                last = now();
            });
            queue = turn.catch(() => {});
            return turn;
        };
    }
    let ddgBlockedUntil = 0;
    const ddgSlot = spacedTurns(() => now() < ddgBlockedUntil ? DDG_COOLDOWN_GAP_MS : DDG_GAP_MS);
    function ddgBlocked() { ddgBlockedUntil = now() + DDG_COOLDOWN_MS; }
    const searxngSlot = spacedTurns(() => SEARXNG_GAP_MS);

    async function duckDuckGo(query, signal) {
        const body = new URLSearchParams({ q: query }).toString();
        let response;
        for (let attempt = 0; ; attempt++) {
            await ddgSlot();
            signal?.throwIfAborted();
            response = await request('https://html.duckduckgo.com/html/', {
                method: 'POST', body, maxBytes: 300000, signal,
                headers: { 'User-Agent': USER_AGENT, 'Accept': 'text/html', 'Content-Type': 'application/x-www-form-urlencoded',
                    'Content-Length': Buffer.byteLength(body), 'Referer': 'https://html.duckduckgo.com/' },
            });
            const challenged = challengePage(response.data);
            if (response.statusCode === 200 && !challenged) break;
            const transient = challenged || [202, 429, 503].includes(response.statusCode);
            if (transient) ddgBlocked();
            // Jitter, or every queued query retries in lockstep.
            if (transient && attempt < DDG_RETRIES) {
                await sleep(DDG_RETRY_MS * (attempt + 1) + Math.floor(Math.random() * 400));
                continue;
            }
            throw new Error(`DuckDuckGo search blocked or unavailable (HTTP ${response.statusCode})${transient
                ? ` even after ${DDG_RETRIES} retries. Wait a minute before searching again, combine related queries into one, or set SEARXNG_URL or BRAVE_SEARCH_API_KEY.`
                : '. Try again later, or set SEARXNG_URL or BRAVE_SEARCH_API_KEY.'}`);
        }
        if (response.truncated) throw new Error('DuckDuckGo search response exceeded the download limit');
        const results = [], seen = new Set();
        // Read anchors independently: attribute order and absent snippets must
        // not silently discard otherwise valid search hits.
        const anchors = [...response.data.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)];
        for (const [index, anchor] of anchors.entries()) {
            const attributes = htmlAttributes(anchor[1]);
            const cls = attributes.class || '';
            if (!cls.split(/\s+/).includes('result__a')) continue;
            let raw = attributes.href;
            if (!raw) continue;
            try {
                const link = new URL(raw.replace(/&amp;/g, '&'), 'https://duckduckgo.com');
                raw = link.searchParams.get('uddg') || link.href;
            } catch { continue; }
            const url = resultUrl(raw);
            if (!url || seen.has(url)) continue;
            seen.add(url);
            let snippet = '';
            for (let j = index + 1; j < anchors.length; j++) {
                if (/\bresult__a\b/.test(anchors[j][1])) break;
                if (/\bresult__snippet\b/.test(anchors[j][1])) { snippet = stripTags(anchors[j][2]); break; }
            }
            results.push({ title: stripTags(anchor[2]).slice(0, 160), url, snippet: snippet.slice(0, 900) });
            if (results.length >= 8) break;
        }
        if (!results.length && !/no-results|no results found/i.test(response.data)) throw new Error('DuckDuckGo returned an unrecognized search page. Try again later, or set SEARXNG_URL or BRAVE_SEARCH_API_KEY.');
        return results;
    }

    async function brave(query, signal) {
        const apiKey = String(env.BRAVE_SEARCH_API_KEY || '').trim();
        if (!apiKey) throw new Error('Brave search requires BRAVE_SEARCH_API_KEY. Set it on the server or use WEB_SEARCH_PROVIDER=duckduckgo.');
        if (query.length > 400 || query.split(/\s+/).length > 50) throw new Error('Brave queries support at most 400 characters and 50 words');
        const body = JSON.stringify({ q: query, count: 8, maximum_number_of_urls: 8,
            maximum_number_of_tokens: 1536, maximum_number_of_tokens_per_url: 512,
            context_threshold_mode: 'balanced' });
        const response = await request('https://api.search.brave.com/res/v1/llm/context', {
            method: 'POST', body, maxBytes: 200000, timeoutMs: 15000, maxRedirects: 0, signal,
            headers: { 'Accept': 'application/json', 'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(body), 'X-Subscription-Token': apiKey },
        });
        // Never echo provider error bodies: they can contain request headers.
        if (response.statusCode !== 200) throw new Error(`Brave search failed (HTTP ${response.statusCode})${response.statusCode === 429 ? '; rate limit reached, try again later' : ''}`);
        if (response.truncated) throw new Error('Brave search response exceeded the download limit');
        let data;
        try { data = JSON.parse(response.data); } catch { throw new Error('Brave returned invalid JSON'); }
        if (!Array.isArray(data.grounding?.generic)) throw new Error('Brave returned an unexpected response format');
        const entries = [...data.grounding.generic];
        if (data.grounding.poi && typeof data.grounding.poi === 'object') entries.push(data.grounding.poi);
        if (Array.isArray(data.grounding.map)) entries.push(...data.grounding.map);
        const results = [], seen = new Set();
        for (const entry of entries) {
            const url = resultUrl(entry?.url);
            if (!url || seen.has(url)) continue;
            seen.add(url);
            results.push({ url, title: String(entry.title || data.sources?.[url]?.title || url).slice(0, 160),
                snippet: (Array.isArray(entry.snippets) ? entry.snippets.filter(s => typeof s === 'string').join('\n\n') : '').slice(0, 1800) });
            if (results.length >= 8) break;
        }
        return results;
    }

    // A self-hosted SearXNG answering its JSON API. The URL
    // is operator configuration, so a loopback address is allowed here.
    async function searxngQuery(query, category, signal) {
        const base = String(env.SEARXNG_URL || '').trim().replace(/\/+$/, '');
        if (!/^https?:\/\/[^/]/.test(base)) throw new Error('SearXNG search requires SEARXNG_URL, e.g. http://127.0.0.1:8888');
        await searxngSlot();
        signal?.throwIfAborted();
        const response = await request(`${base}/search?${new URLSearchParams({ q: query, format: 'json', categories: category })}`, {
            maxBytes: 1000000, timeoutMs: SEARXNG_TIMEOUT_MS, maxRedirects: 0, signal,
            headers: { 'Accept': 'application/json' },
        });
        if (response.statusCode !== 200) throw new Error(`SearXNG search failed (HTTP ${response.statusCode})${
            response.statusCode === 403 ? '; add json to search.formats in its settings.yml'
            : response.statusCode === 429 ? '; its limiter is on, set server.limiter: false for a private instance' : ''}`);
        if (response.truncated) throw new Error('SearXNG search response exceeded the download limit');
        let data;
        try { data = JSON.parse(response.data); } catch { throw new Error('SearXNG returned invalid JSON'); }
        if (!Array.isArray(data.results)) throw new Error('SearXNG returned an unexpected response format');
        // Blocked or suspended engines are listed instead of failing the
        // request: with none left to answer, an empty list is an outage.
        const failed = (Array.isArray(data.unresponsive_engines) ? data.unresponsive_engines : [])
            .map(entry => Array.isArray(entry) ? `${entry[0]} (${entry[1]})` : String(entry));
        if (!data.results.length && failed.length) throw new Error(`SearXNG engines did not answer: ${failed.join(', ')}`);
        return data.results;
    }

    async function searxng(query, signal) {
        const results = [], seen = new Set();
        for (const entry of await searxngQuery(query, 'general', signal)) {
            const url = resultUrl(entry?.url);
            if (!url || seen.has(url)) continue;
            seen.add(url);
            results.push({ title: stripTags(String(entry.title || url)).slice(0, 160), url, snippet: stripTags(String(entry.content || '')).slice(0, 900) });
            if (results.length >= 8) break;
        }
        return results;
    }

    async function searxngImages(query, signal) {
        const images = [];
        for (const entry of await searxngQuery(query, 'images', signal)) {
            const image = resultUrl(entry?.img_src);
            if (image) images.push({ title: stripTags(String(entry.title || '')), image, thumbnail: resultUrl(entry.thumbnail_src) || image, source: resultUrl(entry.url) || '' });
        }
        return images;
    }

    // Unset, the provider is the one that is configured: SearXNG, Brave, DuckDuckGo.
    function configuredProvider() {
        const provider = String(env.WEB_SEARCH_PROVIDER || (String(env.SEARXNG_URL || '').trim() ? 'searxng'
            : String(env.BRAVE_SEARCH_API_KEY || '').trim() ? 'brave' : 'duckduckgo')).trim().toLowerCase();
        if (!PROVIDERS.includes(provider)) throw new Error(`WEB_SEARCH_PROVIDER must be ${PROVIDERS.join(', ')}`);
        return provider;
    }

    // SearXNG's results are sorted by how much of the query each covers and the
    // off-topic tail is dropped (web-rank.js); DuckDuckGo and Brave keep their own
    // order. With fewer than three good hits DuckDuckGo tops the list up. A failed
    // top-up costs only the wait. WEB_SEARCH_TOPUP=0 turns it off.
    async function rankedSearxng(query, signal) {
        const first = rankResults(query, await searxng(query, signal));
        if (first.good >= 3 || !first.results.length || String(env.WEB_SEARCH_TOPUP || '').trim() === '0') return { provider: 'searxng', results: first.results };
        let extra;
        try { extra = await duckDuckGo(query, signal); } catch (error) {
            if (signal?.aborted) throw error;
            log('INFO', `DuckDuckGo top-up skipped: ${error.message}`);
            return { provider: 'searxng', results: first.results };
        }
        const terms = queryTerms(query);
        const good = first.results.filter(r => coverage(terms, r) >= GOOD);
        const rest = first.results.filter(r => { const c = coverage(terms, r); return c < GOOD && c >= KEEP; });
        const merged = [], seen = new Set();
        for (const r of [...good, ...extra, ...rest]) if (!seen.has(r.url)) { seen.add(r.url); merged.push(r); }
        return { provider: 'searxng', topped_up_from: 'duckduckgo', results: merged.slice(0, 8) };
    }

    // SearXNG falls back to DuckDuckGo and says so in the result. Brave does not:
    // a paid provider's failure is reported, never silently replaced.
    async function providerSearch(provider, query, signal) {
        if (provider === 'brave') return { provider, results: await brave(query, signal) };
        if (provider === 'duckduckgo') return { provider, results: await duckDuckGo(query, signal) };
        let reason;
        try { return await rankedSearxng(query, signal); } catch (error) {
            if (signal?.aborted) throw error;
            reason = error.message;
        }
        log('WARN', `SearXNG search failed, falling back to DuckDuckGo: ${reason}`);
        try { return { provider: 'duckduckgo', fallback_from: 'searxng', results: await duckDuckGo(query, signal) }; } catch (error) {
            if (signal?.aborted) throw error;
            throw new Error(`${reason}; the DuckDuckGo fallback failed too: ${error.message}`);
        }
    }

    // The configured provider plus the keyless sources of web-sources.js, merged:
    // news articles lead a news-like question, Wikipedia follows the first web
    // hits, duplicates go. SearXNG failing no longer empties the search while
    // the other sources answered; it is said in `warning`.
    async function combinedSearch(configured, query, signal) {
        const [main, more] = await Promise.all([
            providerSearch(configured, query, signal).then(value => ({ value }), error => {
                if (signal?.aborted) throw error;
                return { error };
            }),
            sources.gather(query, signal),
        ]);
        if (main.error && !more.results.length && !more.headlines.length) throw main.error;
        const web = main.value?.results || [];
        const wiki = more.results.filter(r => r.source === 'wikipedia'), news = more.results.filter(r => r.source !== 'wikipedia');
        const ordered = more.news ? [...news.slice(0, 3), ...web.slice(0, 4), ...wiki, ...news.slice(3), ...web.slice(4)]
            : [...web.slice(0, 4), ...wiki, ...web.slice(4)];
        const results = [], seen = new Set();
        for (const entry of ordered) {
            const url = resultUrl(entry.url);
            if (!url || seen.has(url)) continue;
            seen.add(url);
            results.push({ ...entry, url });
            if (results.length >= 10) break;
        }
        const used = [...new Set([...(web.length ? [main.value.provider] : []), ...(main.value?.topped_up_from ? [main.value.topped_up_from] : []),
            ...results.map(r => r.source).filter(Boolean), ...(more.headlines.length ? ['google news'] : [])])];
        return { provider: main.value?.provider || configured, ...(main.value?.fallback_from ? { fallback_from: main.value.fallback_from } : {}),
            ...(main.value?.topped_up_from ? { topped_up_from: main.value.topped_up_from } : {}),
            sources: used, results, headlines: more.headlines,
            ...(main.error ? { warning: `General web search unavailable (${main.error.message}); results come from ${used.join(', ')} only.` } : {}),
            ...(more.failures.length ? { source_failures: more.failures } : {}) };
    }

    async function search(args = {}) {
        const query = typeof args.query === 'string' ? args.query.trim().replace(/\s+/g, ' ') : '';
        if (!query || query.length > 400) throw new Error('query is required (maximum 400 characters)');
        const configured = configuredProvider();
        const extra = [...sources.enabled()].sort();
        const { value: { provider, fallback_from, topped_up_from, results, sources: used, headlines = [], warning: sourceWarning, source_failures }, cached } = await cache(
            `search:${configured}${extra.length ? `+${extra.join('+')}` : ''}:${query}`,
            () => extra.length ? combinedSearch(configured, query, args.__signal) : providerSearch(configured, query, args.__signal), {
                fresh: args.fresh === true, accept: value => value.results.length > 0 || (value.headlines || []).length > 0,
            });
        let images = [], imageWarning;
        if (args.include_images === true) {
            try {
                const result = await cache(`images:${configured}:${query}`, () => gatherImages(query, results, {
                    maxImages: 4, ...(configured === 'searxng' ? { searchImages: searxngImages } : {}),
                }), { fresh: args.fresh === true, accept: value => value.length > 0 });
                images = result.value.slice(0, 4).map(im => ({ title: String(im.title || '').slice(0, 80), image: im.image, source: im.source }));
            } catch { imageWarning = 'Image search unavailable; text results are still usable.'; }
        }
        return fitSearch({ query, provider, ...(fallback_from ? { fallback_from } : {}), ...(topped_up_from ? { topped_up_from } : {}), ...(used ? { sources: used } : {}), cached, results, images,
            ...(headlines.length ? { headlines, headline_usage: 'Headlines are titles only (no link): quote them with outlet and date; to read one, web_search its title.' } : {}),
            ...(source_failures ? { source_failures } : {}),
            ...(imageWarning ? { image_warning: imageWarning } : {}),
            ...(sourceWarning ? { warning: sourceWarning } : !results.length ? { warning: headlines.length ? 'No linked results; only the headlines below.' : 'No matching search results. Try different terms.' } : {}),
            ...(images.length ? { image_usage: 'Embed relevant images as ![title](image). Copy the image reference exactly; never invent an image URL.' } : {}),
        });
    }

    // A bare status code was answered with the next guessed URL of the same host.
    // Say what the code means for the caller.
    function fetchFailureHint(status) {
        if (status === 403) return '. This site refuses automated fetches; use the web_search snippet for it and do not fetch other pages of the same host';
        if (status === 404) return '. This URL does not exist; open only links returned by web_search and never guess or reconstruct a URL';
        if (status === 401) return '. This page needs a login; report it as unavailable instead of retrying';
        if (status === 429) return '. Too many requests; try this host again later, not immediately';
        return '';
    }
    async function download(url, { limit, blockPrivate, onProgress, signal }) {
        const host = new URL(url).hostname;
        const get = agent => request(url, { maxBytes: limit, blockPrivate, onProgress, signal,
            headers: { 'User-Agent': agent, 'Accept': 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5',
                'Accept-Language': String(env.WEB_ACCEPT_LANGUAGE || 'en-US,en;q=0.9'), 'Accept-Encoding': 'gzip, br, deflate' } });
        return limited(host, async () => {
            const response = await get(FETCH_AGENT);
            return [403, 406].includes(response.statusCode) ? get(USER_AGENT) : response;
        });
    }

    async function page(url, { maxBytes = PAGE_BYTES, fresh = false, onProgress = null, blockPrivate = true, signal } = {}) {
        const normalized = pageUrl(url);
        const limit = boundedInt(maxBytes, PAGE_BYTES, 10000, 1000000);
        return cache(`page:${blockPrivate}:${limit}:${normalized}`, async () => {
            const response = await download(normalized, { limit, blockPrivate, onProgress, signal });
            if (response.statusCode < 200 || response.statusCode >= 300) throw new Error(`Page fetch failed (HTTP ${response.statusCode})${fetchFailureHint(response.statusCode)}`);
            if (challengePage(response.data)) throw new Error('Page returned an access challenge. Try browser_navigate to inspect it.');
            // Apply the URL bound to redirects too, so metadata alone cannot
            // overflow a tool result even after its content is reduced.
            const finalUrl = pageUrl(response.finalUrl || normalized);
            const type = String(response.headers?.['content-type'] || '').split(';')[0].toLowerCase();
            if (type && !/^(text\/|application\/(xhtml\+xml|json|xml)$)/.test(type)) throw new Error(`Unsupported page content type: ${type}. Use a document tool for PDFs or other files.`);
            return { ...response, finalUrl, contentType: type };
        }, { fresh, accept: response => !!response.data?.trim() });
    }

    // The readable text of a page: header (title, date, summary) plus body.
    async function documentText(url, { maxBytes, fresh, onProgress, signal }) {
        const { value: response, cached } = await page(url, { maxBytes, fresh, onProgress, signal });
        const isHtml = /html/.test(response.contentType) || (!response.contentType && /<(?:html|body|main|article)\b/i.test(response.data));
        const body = isHtml ? readable(response.data, Infinity) : response.data;
        let head = isHtml ? header(response.data) : '';
        // The summary line is left out when the body already opens with it.
        const squash = t => t.replace(/[\s\u00a0]+/g, '').toLowerCase();
        const summary = (head.match(/^Summary: (.{20,})$/m) || [])[1];
        if (summary && squash(body.slice(0, 2000)).includes(squash(summary.replace(/…$/, '')).slice(0, 80))) {
            head = head.split('\n').filter(l => !l.startsWith('Summary:')).join('\n');
        }
        const text = head ? `${head}\n\n${body}` : body;
        const title = isHtml ? (head.match(/^Title: (.*)$/m) || [])[1] || stripTags((response.data.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '').slice(0, 200) : '';
        return { text, title, isHtml, bodyChars: body.trim().length, finalUrl: response.finalUrl || url, status: response.statusCode, truncated: !!response.truncated, cached };
    }

    async function fetchPage(args = {}) {
        const url = pageUrl(args.url);
        const maxBytes = boundedInt(args.max_bytes, PAGE_BYTES, 10000, 1000000);
        const doc = await documentText(url, { maxBytes, fresh: args.fresh === true, onProgress: args.__progress, signal: args.__signal });
        const text = doc.text;
        const size = boundedInt(args.max_chars, 6000, 500, 6000);
        const query = String(args.query || '').trim().slice(0, 400);
        const focus = query ? passageStart(text, query, size) : { start: 0 };
        const start = args.start_char != null ? boundedInt(args.start_char, 0, 0, text.length) : focus.start;
        const result = { url, final_url: doc.finalUrl || url, status: doc.status, title: doc.title, cached: doc.cached,
            start_char: start, total_chars: text.length, max_bytes: maxBytes, download_truncated: doc.truncated,
            ...(query ? { query_matched: focus.matched } : {}),
            ...(!text.trim() || (doc.isHtml && doc.bodyChars < 200) ? { warning: 'Little readable text was found. Try browser_navigate if the page needs JavaScript.' } : {}),
            content: text.slice(start, start + size), truncated: false };
        const setCursor = () => {
            const end = start + result.content.length;
            result.truncated = start > 0 || end < text.length || doc.truncated;
            if (end < text.length) result.next_start_char = end;
            else delete result.next_start_char;
        };
        setCursor();
        while (JSON.stringify(result).length > RESULT_BUDGET && result.content.length) {
            result.content = result.content.slice(0, Math.max(0, result.content.length - 200));
            setCursor();
        }
        return result;
    }

    async function scrapePage(url, opts = {}) {
        const { value: response, cached } = await page(url, opts);
        return { ...scrape(response.data, { url: response.finalUrl || pageUrl(url), include: opts.include }),
            status: response.statusCode, cached, download_truncated: !!response.truncated };
    }

    return { search, fetchPage, scrapePage };
}

module.exports = { createWebResearch, createCache, createLimiter, passageStart, RESULT_BUDGET };
