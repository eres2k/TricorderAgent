/* Keyless sources that web_search can ask next to its main provider. They are
   published for programs, need no account or key, and are told who is asking.
   Off unless WEB_SEARCH_SOURCES names them, because every source is one more
   party that sees your queries:

     wikipedia   the full-text search API of {en,de}.wikipedia.org. It allows a
                 short burst, then answers HTTP 429: one request per search,
                 spaced, and skipped during a cooldown.
     news        for news-like questions only: Bing News RSS (articles with a
                 real link and summary) and Google News RSS (headline, outlet
                 and date only: its links end on a consent page, so they are
                 not passed on as URLs).

   WEB_SEARCH_SOURCES=wikipedia,news turns both on. */
'use strict';

const USER_AGENT = 'TricorderAgent/1.0 (self-hosted assistant; low volume)';
const SOURCES = ['wikipedia', 'news'];
const WIKI_GAP_MS = 2500, WIKI_COOLDOWN_MS = 120000;
const NEWS_GAP_MS = 1500, NEWS_COOLDOWN_MS = 300000;
const SOURCE_TIMEOUT_MS = 8000;

// Not "was" or "die": both are English words too ("why was …").
const GERMAN = /[äöüß]|\b(der|das|und|ist|sind|wie|wer|wann|warum|wieso|weshalb|heute|morgen|gestern|wetter|nachrichten|aktuelle?|für|mit|von|nicht|bei|neue[snrm]?|spiel|staffel)\b/i;
function queryLanguage(query) { return GERMAN.test(query) ? 'de' : 'en'; }

// A question about something that happens or changes: the news feeds are asked.
const NEWS = /\b(news|nachrichten|schlagzeilen|today|heute|gestern|yesterday|latest|aktuell\w*|neueste[nrs]?|this week|diese woche|breaking|reviews?|kritiken?|bewertung\w*|scores?|metacritic|released?|release date|erscheint|erscheinungs\w*|launch(ed|es)?|announced?|angekündigt|elections?|wahl\w*|ergebnis\w*|results?|kurs|stock|aktien?|trailer|season \d+|staffel \d+|patch|leaks?|rumou?rs?|gerüchte?|died|gestorben|verhaftet|arrested|krieg|fight|kampf|january|february|march|april|may|june|july|august|september|october|november|december|jänner|januar|februar|märz|mai|juni|juli|oktober|dezember)\b/i;
// A year alone is not news: many queries carry one. A month name is.
function newsIntent(query) {
    return NEWS.test(query);
}

// A Wikipedia hit counts only when its title shares a real word with the query:
// the full-text ranking returns something for anything.
const STOP = new Set(('the and for with from what why how when who which this that are was were will '
    + 'der die das und oder für mit von ist sind wie wann wer warum wieso was ein eine einer '
    + 'news today heute latest neue neues aktuell review reviews').split(' '));
function terms(text) {
    return new Set((String(text).toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || []).filter(w => !STOP.has(w) && !/^\d+$/.test(w)));
}
function sharesTerm(title, query) {
    const wanted = terms(query);
    return [...terms(title)].some(w => wanted.has(w));
}

function retryAfterMs(response, fallback) {
    const seconds = Number(response?.headers?.['retry-after']);
    return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds * 1000, 3600000) : fallback;
}
function isoDay(raw) {
    const at = new Date(String(raw || ''));
    return Number.isNaN(at.getTime()) ? '' : at.toISOString().slice(0, 10);
}
function rssItems(xml) {
    return [...String(xml).matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)].map(([, body]) => {
        const tag = name => {
            const m = body.match(new RegExp(`<${name}\\b([^>]*)>([\\s\\S]*?)</${name}>`, 'i'));
            return m ? { attrs: m[1], text: m[2].replace(/^\s*<!\[CDATA\[|\]\]>\s*$/g, '').trim() } : null;
        };
        return { title: tag('title')?.text || '', link: tag('link')?.text || '', description: tag('description')?.text || '',
            pubDate: tag('pubDate')?.text || '', source: tag('source'), newsSource: tag('News:Source')?.text || '' };
    });
}

function createWebSources({ request, stripTags, env = process.env, now = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)), log = () => {} }) {
    // Text inside RSS is escaped HTML: one pass decodes it, the second strips what that revealed.
    const text = raw => stripTags(stripTags(raw));
    const enabled = () => new Set(String(env.WEB_SEARCH_SOURCES || '').split(',').map(s => s.trim().toLowerCase()).filter(s => SOURCES.includes(s)));

    function spacedTurns(gap) {
        let queue = Promise.resolve(), last = 0;
        return () => {
            const turn = queue.then(async () => {
                const wait = last + gap - now();
                if (wait > 0) await sleep(wait);
                last = now();
            });
            queue = turn.catch(() => {});
            return turn;
        };
    }
    // One queue per host: their rate limits are their own.
    const wikiSlot = spacedTurns(WIKI_GAP_MS), bingSlot = spacedTurns(NEWS_GAP_MS), googleSlot = spacedTurns(NEWS_GAP_MS);
    const pausedUntil = { wikipedia: 0, bing: 0, google: 0 };
    function pause(name, response, fallback) {
        pausedUntil[name] = now() + retryAfterMs(response, fallback);
        log('WARN', `${name} search paused for ${Math.round((pausedUntil[name] - now()) / 1000)} s (HTTP ${response.statusCode})`);
    }
    const get = (url, signal, accept) => request(url, { timeoutMs: SOURCE_TIMEOUT_MS, maxBytes: 400000, maxRedirects: 0, signal,
        headers: { 'User-Agent': USER_AGENT, 'Accept': accept } });

    async function wikipedia(query, lang, signal) {
        if (now() < pausedUntil.wikipedia) return [];
        await wikiSlot();
        signal?.throwIfAborted();
        const response = await get(`https://${lang}.wikipedia.org/w/api.php?${new URLSearchParams({
            action: 'query', list: 'search', srsearch: query, srlimit: '4', srprop: 'snippet', format: 'json', utf8: '1' })}`, signal, 'application/json');
        if (response.statusCode === 429) { pause('wikipedia', response, WIKI_COOLDOWN_MS); return []; }
        if (response.statusCode !== 200) throw new Error(`Wikipedia search failed (HTTP ${response.statusCode})`);
        let hits;
        try { hits = JSON.parse(response.data)?.query?.search; } catch { throw new Error('Wikipedia returned invalid JSON'); }
        if (!Array.isArray(hits)) throw new Error('Wikipedia returned an unexpected response format');
        return hits.filter(h => typeof h?.title === 'string' && sharesTerm(h.title, query)).slice(0, 2).map(h => ({
            title: `${h.title} – Wikipedia`.slice(0, 160),
            url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(h.title.replace(/ /g, '_'))}`,
            snippet: stripTags(h.snippet || '').slice(0, 400), source: 'wikipedia' }));
    }

    async function bingNews(query, lang, signal) {
        if (now() < pausedUntil.bing) return [];
        await bingSlot();
        signal?.throwIfAborted();
        const response = await get(`https://www.bing.com/news/search?${new URLSearchParams({ q: query, format: 'rss', mkt: lang === 'de' ? 'de-DE' : 'en-US' })}`, signal, 'application/rss+xml, application/xml');
        if ([403, 429, 503].includes(response.statusCode)) { pause('bing', response, NEWS_COOLDOWN_MS); return []; }
        if (response.statusCode !== 200) throw new Error(`Bing News failed (HTTP ${response.statusCode})`);
        return rssItems(response.data).map(item => {
            let url = text(item.link);
            try { url = new URL(url).searchParams.get('url') || url; } catch { /* kept as is */ }
            return { title: text(item.title).slice(0, 160), url, snippet: text(item.description).slice(0, 500),
                date: isoDay(item.pubDate), outlet: text(item.newsSource).slice(0, 60), source: 'bing news' };
        });
    }

    async function googleNews(query, lang, signal) {
        if (now() < pausedUntil.google) return [];
        await googleSlot();
        signal?.throwIfAborted();
        const locale = lang === 'de' ? { hl: 'de', gl: 'DE', ceid: 'DE:de' } : { hl: 'en-US', gl: 'US', ceid: 'US:en' };
        const response = await get(`https://news.google.com/rss/search?${new URLSearchParams({ q: query, ...locale })}`, signal, 'application/rss+xml, application/xml');
        if ([403, 429, 503].includes(response.statusCode)) { pause('google', response, NEWS_COOLDOWN_MS); return []; }
        if (response.statusCode !== 200) throw new Error(`Google News failed (HTTP ${response.statusCode})`);
        return rssItems(response.data).map(item => {
            const outlet = text(item.source?.text || '');
            let title = text(item.title);
            if (outlet && title.endsWith(` - ${outlet}`)) title = title.slice(0, -(outlet.length + 3));
            return { title: title.slice(0, 160), outlet: outlet.slice(0, 60), date: isoDay(item.pubDate) };
        }).filter(h => h.title);
    }

    // Each source fails on its own: a reason is reported, the others still count.
    async function gather(query, signal) {
        const on = enabled();
        if (!on.size) return { results: [], headlines: [], failures: [], news: false };
        const lang = queryLanguage(query);
        const news = on.has('news') && newsIntent(query);
        const failures = [];
        const settle = (name, job) => job.catch(error => {
            if (signal?.aborted) throw error;
            failures.push(`${name}: ${error.message}`);
            return [];
        });
        const [wiki, bing, google] = await Promise.all([
            on.has('wikipedia') ? settle('wikipedia', wikipedia(query, lang, signal)) : [],
            news ? settle('bing news', bingNews(query, lang, signal)) : [],
            news ? settle('google news', googleNews(query, lang, signal)) : [],
        ]);
        return { results: [...bing.slice(0, 4), ...wiki], headlines: google.slice(0, 6), failures, news };
    }

    return { gather, enabled };
}

module.exports = { createWebSources, queryLanguage, newsIntent, sharesTerm, rssItems, SOURCES, USER_AGENT };
