'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createCache, createWebResearch, RESULT_BUDGET } = require('../../server/web-research');

const { stripTags, htmlToReadableText, pageHeader, scrapeHtml } = require('../../server/html-text');

// The same wiring as in server.js, with the network, the clock and the
// environment replaced.
function loadWeb(request, env = {}, extra = {}) {
    const web = createWebResearch({
        request, readable: htmlToReadableText, stripTags, header: pageHeader, scrape: scrapeHtml,
        gatherImages: async (query, results, opts) => opts.searchImages ? opts.searchImages(query) : [], env, ...extra,
    });
    return { searchWeb: web.search, fetchWebPage: web.fetchPage, scrapePage: web.scrapePage, htmlToReadableText };
}

function response(data, extras = {}) {
    return { data, statusCode: 200, headers: { 'content-type': 'text/html' }, finalUrl: 'https://example.org/article', ...extras };
}
const ddg = `<a href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fa%3Fx%3D1%26y%3D2" class='extra result__a'>A &amp; B</a>
<a href='#' class='result__snippet'>${'Useful detail '.repeat(60)}</a>
<a class="result__a" href="https://example.org/b">No snippet</a>`;

test('cache joins simultaneous work, isolates returned objects, expires and refreshes', async () => {
    let now = 0, calls = 0;
    const cache = createCache({ ttl: 100, now: () => now });
    const work = async () => ({ generation: ++calls });
    const [a, b] = await Promise.all([cache('x', work), cache('x', work)]);
    assert.equal(calls, 1); assert.equal(b.cached, true);
    a.value.generation = 99;
    assert.equal((await cache('x', work)).value.generation, 1);
    assert.equal((await cache('x', work, { fresh: true })).value.generation, 2);
    now = 101;
    assert.equal((await cache('x', work)).value.generation, 3);
    await assert.rejects(cache('error', async () => { throw new Error('failed'); }));
    assert.equal((await cache('error', work)).value.generation, 4);
});

test('a slow older download cannot overwrite a completed fresh download', async () => {
    const cache = createCache();
    let completeOld;
    const old = cache('page', () => new Promise(resolve => { completeOld = resolve; }));
    await Promise.resolve();
    await cache('page', async () => 'new', { fresh: true });
    completeOld('old');
    await old;
    assert.equal((await cache('page', async () => 'unexpected')).value, 'new');
});

test('DuckDuckGo tolerates attribute order and missing snippets; images are opt-in', async () => {
    let calls = 0;
    const web = loadWeb(async () => { calls++; return response(ddg); });
    const result = await web.searchWeb({ query: 'a search' });
    assert.equal(result.results.length, 2);
    assert.equal(result.results[0].title, 'A & B');
    assert.equal(result.results[0].url, 'https://example.org/a?x=1&y=2');
    assert.ok(result.results[0].snippet.length > 220);
    assert.deepEqual(result.images, []);
    assert.equal((await web.searchWeb({ query: ' a   search ' })).cached, true);
    assert.equal(calls, 1);
});

test('blocked, malformed and failed search responses do not become cached empty results', async () => {
    let calls = 0;
    const instant = { sleep: async () => {} };
    const web = loadWeb(async () => { calls++; return response(calls <= 3 ? '<form class="challenge-form">' : ddg); }, {}, instant);
    await assert.rejects(web.searchWeb({ query: 'x' }), /blocked.*after 2 retries/);
    assert.equal(calls, 3); // two retries, then the model is told to wait
    assert.equal((await web.searchWeb({ query: 'x' })).results.length, 2);
    assert.equal(calls, 4);
    await assert.rejects(loadWeb(async () => response('unrecognized')).searchWeb({ query: 'x' }), /unrecognized/);
    await assert.rejects(loadWeb(async () => response('blocked', { statusCode: 403 }), {}, instant).searchWeb({ query: 'x' }), /403.*Try again later/);
});

test('a refused or missing page tells the model what to do instead of retrying the host', async () => {
    const at = status => loadWeb(async () => response('nope', { statusCode: status })).fetchWebPage({ url: 'https://example.org/job/1' });
    await assert.rejects(at(403), /HTTP 403.*refuses automated fetches.*web_search snippet/);
    await assert.rejects(at(404), /HTTP 404.*does not exist.*never guess/);
    await assert.rejects(at(401), /HTTP 401.*needs a login/);
    await assert.rejects(at(500), /^Error: Page fetch failed \(HTTP 500\)$/);
});

test('a DuckDuckGo bot check (HTTP 202) is retried once and parallel searches are spaced out', async () => {
    const slept = [], seen = [];
    let calls = 0, clock = 1000;
    const web = loadWeb(async () => { calls++; seen.push(clock); return calls === 1 ? response('', { statusCode: 202 }) : response(ddg); }, {},
        { sleep: async ms => { slept.push(ms); clock += ms; }, now: () => clock });
    const [one, two] = await Promise.all([web.searchWeb({ query: 'one' }), web.searchWeb({ query: 'two' })]);
    assert.equal(one.results.length, 2); assert.equal(two.results.length, 2);
    assert.equal(calls, 3);
    assert.ok(slept.some(ms => ms >= 2000), 'the retry waits before asking DuckDuckGo again');
    for (let i = 1; i < seen.length; i++) assert.ok(seen[i] - seen[i - 1] >= 800, `requests ${i - 1}/${i} were not spaced: ${seen}`);
});

test('a bot check widens the gap for the queries queued behind it', async () => {
    const seen = [];
    let calls = 0, clock = 1000;
    // First query is blocked twice, then succeeds; the second query must wait
    // the cooldown gap rather than the normal 800 ms, so it does not walk into
    // the same bot check.
    const web = loadWeb(async () => { calls++; seen.push(clock); return calls <= 2 ? response('', { statusCode: 202 }) : response(ddg); }, {},
        { sleep: async ms => { clock += ms; }, now: () => clock });
    await Promise.all([web.searchWeb({ query: 'one' }), web.searchWeb({ query: 'two' })]);
    const gaps = seen.slice(1).map((at, i) => at - seen[i]);
    assert.ok(gaps.every(ms => ms >= 800), `requests were not spaced: ${seen}`);
    assert.ok(gaps.some(ms => ms >= 4000), `no cooldown gap after the bot check: ${gaps}`);
});

test('Brave uses bounded context and credentials only in the provider header', async () => {
    let seen;
    const env = { WEB_SEARCH_PROVIDER: 'brave', BRAVE_SEARCH_API_KEY: 'test-secret' };
    const api = createWebResearch({ env, request: async (url, opts) => {
        seen = { url, opts };
        return response(JSON.stringify({ grounding: { generic: [{ title: 'Title', url: 'https://example.org/', snippets: ['First passage', 'Second passage'] }] }, sources: {} }));
    } });
    const result = await api.search({ query: 'a question' });
    assert.match(seen.url, /\/llm\/context$/);
    assert.equal(seen.opts.headers['X-Subscription-Token'], 'test-secret');
    assert.equal(seen.opts.maxRedirects, 0);
    assert.equal(JSON.parse(seen.opts.body).maximum_number_of_tokens, 1536);
    assert.match(result.results[0].snippet, /First passage\n\nSecond passage/);
    assert.equal(result.provider, 'brave');
    assert.ok(!JSON.stringify(result).includes('test-secret'));
});

test('Brave config/errors are explicit and never silently call a second provider', async () => {
    await assert.rejects(createWebResearch({ env: { WEB_SEARCH_PROVIDER: 'brave' } }).search({ query: 'x' }), /BRAVE_SEARCH_API_KEY/);
    let calls = 0;
    const api = createWebResearch({ env: { WEB_SEARCH_PROVIDER: 'brave', BRAVE_SEARCH_API_KEY: 'secret' }, request: async () => {
        calls++; return response('secret', { statusCode: 429 });
    } });
    await assert.rejects(api.search({ query: 'x' }), e => /429/.test(e.message) && !e.message.includes('secret'));
    assert.equal(calls, 1);
});

test('search payloads stay valid and bounded even with long citations', async () => {
    const api = createWebResearch({ env: { WEB_SEARCH_PROVIDER: 'brave', BRAVE_SEARCH_API_KEY: 'test' }, request: async () => response(JSON.stringify({ grounding: { generic: Array.from({ length: 8 }, (_, i) => ({ url: 'https://example.org/' + i + 'a'.repeat(1800), snippets: ['details '.repeat(400)] })) } })) });
    const result = await api.search({ query: 'a search' });
    assert.ok(JSON.stringify(result).length <= RESULT_BUDGET);
    assert.equal(result.truncated, true);
    assert.ok(result.results.length > 0);
    for (const entry of result.results) assert.equal(new URL(entry.url).pathname.length, 1802);
});

test('fetch focuses beyond the old 15k cut, paginates, and shares downloads with scrape', async () => {
    const article = `<title>A page</title><main><p>${'Unrelated opening. '.repeat(1800)}</p><p>needle timeout behavior is documented here.</p><p>${'More detail. '.repeat(800)}</p></main>`;
    let calls = 0;
    const web = loadWeb(async (url, options) => { calls++; assert.equal(options.blockPrivate, true); return response(article); });
    const first = await web.fetchWebPage({ url: 'https://example.org/article#top', max_chars: 1000 });
    assert.equal(first.content.length, 1000);
    const focus = await web.fetchWebPage({ url: 'https://example.org/article', query: 'needle timeout', max_chars: 1000 });
    assert.match(focus.content, /needle timeout behavior/);
    assert.ok(focus.start_char > 15000);
    assert.equal(focus.query_matched, true);
    const next = await web.fetchWebPage({ url: 'https://example.org/article', start_char: first.next_start_char });
    assert.equal(next.start_char, 1000);
    const scraped = await web.scrapePage('https://example.org/article', { include: ['meta'], maxBytes: 300000, blockPrivate: true });
    assert.equal(scraped.cached, true);
    assert.equal(scraped.meta.title, 'A page');
    assert.equal(calls, 1);
    await web.fetchWebPage({ url: 'https://example.org/article', fresh: true });
    assert.equal(calls, 2);
});

test('fetch bounds JSON including escaped content, preserves plain text and reports partial downloads', async () => {
    const web = loadWeb(async () => response('"\\\n'.repeat(4000), { headers: { 'content-type': 'text/plain' }, truncated: true }));
    const result = await web.fetchWebPage({ url: 'https://example.org/article' });
    assert.ok(JSON.stringify(result).length <= RESULT_BUDGET);
    assert.equal(result.download_truncated, true);
    assert.equal(result.next_start_char, result.content.length);
});

test('errors and access challenges are not cached as articles; non-HTML text is preserved', async () => {
    let calls = 0;
    const web = loadWeb(async () => response(++calls === 1 ? '<title>Just a moment...</title>' : 'if (a < b) return true;', { headers: { 'content-type': 'text/plain' } }));
    await assert.rejects(web.fetchWebPage({ url: 'https://example.org/article' }), /challenge/);
    assert.equal((await web.fetchWebPage({ url: 'https://example.org/article' })).content, 'if (a < b) return true;');
    const pdf = loadWeb(async () => response('%PDF', { headers: { 'content-type': 'application/pdf' } }));
    await assert.rejects(pdf.fetchWebPage({ url: 'https://example.org/file.pdf' }), /document tool/);
});

test('extraction preserves nested articles, captions and math, removes unfinished scripts and navigation', () => {
    const web = loadWeb();
    const prose = 'Article content. '.repeat(25);
    const html = `<head><title>title</title></head><nav>NOISE</nav><main><article>${prose}</article><p>AFTER ARTICLE</p><figure><figcaption>CAPTION</figcaption></figure><math>FORMULA</math></main><footer>FOOTER</footer>`;
    const result = web.htmlToReadableText(html, Infinity);
    assert.match(result, /AFTER ARTICLE/); assert.match(result, /CAPTION/); assert.match(result, /FORMULA/);
    assert.doesNotMatch(result, /NOISE|FOOTER/);
    assert.doesNotMatch(web.htmlToReadableText(`<main>${prose}<script>SECRET JAVASCRIPT`, Infinity), /SECRET/);
    assert.doesNotMatch(web.htmlToReadableText(`<div id="sidebar">NAVIGATION</div><div id="apicontent">${prose}</div>`, Infinity), /NAVIGATION/);
    assert.doesNotMatch(web.htmlToReadableText(`<div role=navigation>NAVIGATION</div><div role=main id=apicontent>${prose}`, Infinity), /NAVIGATION/);
});

test('short excerpts contain the matched term and larger downloads use a separate cache entry', async () => {
    const limits = [];
    const web = loadWeb(async (url, opts) => {
        limits.push(opts.maxBytes);
        return response('x'.repeat(850) + ' rarekeyword ' + 'y'.repeat(1000), { headers: { 'content-type': 'text/plain' } });
    });
    const excerpt = await web.fetchWebPage({ url: 'https://example.org/article', query: 'rarekeyword', max_chars: 500 });
    assert.match(excerpt.content, /rarekeyword/);
    const larger = await web.fetchWebPage({ url: 'https://example.org/article', max_bytes: 1000000 });
    assert.equal(larger.max_bytes, 1000000);
    assert.deepEqual(limits, [300000, 1000000]);
});

const SEARXNG = { SEARXNG_URL: 'http://127.0.0.1:8888/' };
const isSearxng = url => url.startsWith('http://127.0.0.1:8888/search?');
const searx = (results, extra = {}) => response(JSON.stringify({ query: 'q', results, unresponsive_engines: [], ...extra }), { headers: { 'content-type': 'application/json' } });
const instant = { sleep: async () => {} };

test('SearXNG is the provider once SEARXNG_URL is set, and its JSON becomes cited results', async () => {
    let seen;
    const web = loadWeb(async (url, opts) => {
        seen = { url: new URL(url), opts };
        return searx([
            { url: 'https://example.org/a', title: 'A &amp; B', content: 'First <b>hit</b>', engines: ['bing', 'brave'] },
            { url: 'https://example.org/a', title: 'Duplicate', content: '' },
            { url: 'javascript:alert(1)', title: 'Not a page', content: '' },
            { url: 'http://go/v1/AXugg3HyZGZQawM1XAH2bHUa', title: 'Snow White (2025 film) - Wikipedia', content: 'a redirect with no public host' },
            { url: 'https://example.org/b', content: 'No title' },
        ]);
    }, { ...SEARXNG, WEB_SEARCH_TOPUP: '0' }, instant);
    const result = await web.searchWeb({ query: 'a question' });
    assert.equal(`${seen.url.origin}${seen.url.pathname}`, 'http://127.0.0.1:8888/search');
    assert.equal(seen.url.searchParams.get('q'), 'a question');
    assert.equal(seen.url.searchParams.get('format'), 'json');
    assert.equal(seen.url.searchParams.get('categories'), 'general');
    assert.equal(seen.opts.maxRedirects, 0);
    assert.equal(result.provider, 'searxng');
    assert.equal('fallback_from' in result, false);
    assert.deepEqual(result.results.map(r => r.url), ['https://example.org/a', 'https://example.org/b']);
    assert.equal(result.results[0].title, 'A & B');
    assert.equal(result.results[0].snippet, 'First hit');
    assert.equal(result.results[1].title, 'https://example.org/b');
});

test('a failed SearXNG search is answered by DuckDuckGo, and the result and the log say so', async () => {
    const failures = {
        down: () => { throw new Error('connect ECONNREFUSED 127.0.0.1:8888'); },
        'HTTP 500': () => response('oops', { statusCode: 500 }),
        'json not enabled': () => response('Forbidden', { statusCode: 403 }),
        'every engine suspended': () => searx([], { unresponsive_engines: [['brave', 'Suspended: too many requests'], ['bing', 'timeout']] }),
        'not JSON': () => response('<html>an error page</html>'),
    };
    for (const [name, failure] of Object.entries(failures)) {
        const logged = [];
        const web = loadWeb(async url => isSearxng(url) ? failure() : response(ddg), SEARXNG,
            { ...instant, log: (level, message) => logged.push({ level, message }) });
        const result = await web.searchWeb({ query: 'x' });
        assert.equal(result.provider, 'duckduckgo', name);
        assert.equal(result.fallback_from, 'searxng', name);
        assert.equal(result.results.length, 2, name);
        assert.equal(logged.length, 1, name);
        assert.equal(logged[0].level, 'WARN', name);
        assert.match(logged[0].message, /SearXNG/, name);
    }
});

test('the fallback log names what failed in SearXNG', async () => {
    const logged = [];
    const web = loadWeb(async url => isSearxng(url)
        ? searx([], { unresponsive_engines: [['brave', 'Suspended: too many requests']] }) : response(ddg), SEARXNG,
    { ...instant, log: (level, message) => logged.push(message) });
    await web.searchWeb({ query: 'x' });
    assert.match(logged[0], /brave \(Suspended: too many requests\)/);
    const forbidden = [];
    await loadWeb(async url => isSearxng(url) ? response('', { statusCode: 403 }) : response(ddg), SEARXNG,
        { ...instant, log: (level, message) => forbidden.push(message) }).searchWeb({ query: 'x' });
    assert.match(forbidden[0], /HTTP 403.*json to search\.formats/);
});

test('SearXNG with every engine answering and no hits is a real empty result, not an outage', async () => {
    let ddgCalls = 0;
    const web = loadWeb(async url => { if (!isSearxng(url)) ddgCalls++; return searx([]); }, SEARXNG, instant);
    const result = await web.searchWeb({ query: 'x' });
    assert.equal(result.provider, 'searxng');
    assert.deepEqual(result.results, []);
    assert.match(result.warning, /No matching search results/);
    assert.equal(ddgCalls, 0);
});

test('when SearXNG and DuckDuckGo both fail, the error names both', async () => {
    const web = loadWeb(async url => isSearxng(url) ? response('', { statusCode: 500 }) : response('blocked', { statusCode: 403 }), SEARXNG, instant);
    await assert.rejects(web.searchWeb({ query: 'x' }), /SearXNG search failed \(HTTP 500\); the DuckDuckGo fallback failed too: DuckDuckGo search blocked or unavailable \(HTTP 403\)/);
});

test('a cancelled search neither falls back to DuckDuckGo nor logs a SearXNG failure', async () => {
    const controller = new AbortController();
    const logged = [];
    let ddgCalls = 0;
    const web = loadWeb(async url => {
        if (isSearxng(url)) { controller.abort(); throw new Error('This operation was aborted'); }
        ddgCalls++; return response(ddg);
    }, SEARXNG, { ...instant, log: (level, message) => logged.push(message) });
    await assert.rejects(web.searchWeb({ query: 'x', __signal: controller.signal }), /aborted/);
    assert.equal(ddgCalls, 0);
    assert.deepEqual(logged, []);
});

test('an explicit provider wins over SEARXNG_URL, and an unknown one lists the choices', async () => {
    const web = loadWeb(async url => { assert.ok(!isSearxng(url)); return response(ddg); }, { ...SEARXNG, WEB_SEARCH_PROVIDER: 'duckduckgo' });
    assert.equal((await web.searchWeb({ query: 'x' })).provider, 'duckduckgo');
    await assert.rejects(loadWeb(async () => response(ddg), { WEB_SEARCH_PROVIDER: 'bing' }).searchWeb({ query: 'x' }), /must be searxng, duckduckgo, brave/);
    const logged = [];
    const unset = await loadWeb(async () => response(ddg), { WEB_SEARCH_PROVIDER: 'searxng' },
        { ...instant, log: (level, message) => logged.push(message) }).searchWeb({ query: 'x' });
    assert.equal(unset.fallback_from, 'searxng');
    assert.match(logged[0], /requires SEARXNG_URL/);
});

test('SearXNG searches go one at a time, spaced for its engines\' rate limits', async () => {
    const seen = [];
    let clock = 1000;
    const web = loadWeb(async () => { seen.push(clock); return searx([{ url: `https://example.org/${seen.length}`, title: 't', content: 'c' }]); }, { ...SEARXNG, WEB_SEARCH_TOPUP: '0' },
        { sleep: async ms => { clock += ms; }, now: () => clock });
    const results = await Promise.all(['one', 'two', 'three'].map(query => web.searchWeb({ query })));
    assert.ok(results.every(r => r.provider === 'searxng' && r.results.length === 1));
    const gaps = seen.slice(1).map((at, i) => at - seen[i]);
    assert.ok(gaps.length === 2 && gaps.every(ms => ms >= 1500), `SearXNG requests were not spaced: ${gaps}`);
});

test('images come from SearXNG when it is the provider', async () => {
    const web = loadWeb(async url => new URL(url).searchParams.get('categories') === 'images'
        ? searx([{ url: 'https://example.org/tower', title: 'A tower', img_src: 'https://img.example.org/tower.jpg' }, { url: 'https://example.org/none', title: 'No image' }])
        : searx([{ url: 'https://example.org/a', title: 'A', content: 'c' }]), { ...SEARXNG, WEB_SEARCH_TOPUP: '0' }, instant);
    const { images } = await web.searchWeb({ query: 'a tower', include_images: true });
    assert.deepEqual(images, [{ title: 'A tower', image: 'https://img.example.org/tower.jpg', source: 'https://example.org/tower' }]);
});

test('a Brave key alone selects Brave', async () => {
    const web = loadWeb(async url => { assert.match(url, /api\.search\.brave\.com/); return response(JSON.stringify({ grounding: { generic: [{ url: 'https://example.org/', title: 'T', snippets: ['s'] }] } })); }, { BRAVE_SEARCH_API_KEY: 'k' });
    assert.equal((await web.searchWeb({ query: 'x' })).provider, 'brave');
});

test('web searches go through the shared provider, never a direct DuckDuckGo scrape', () => {
    // A tool that scrapes on its own bypasses the spacing, and its bursts walk
    // web_search into the bot check.
    assert.ok(!fs.readFileSync(path.resolve(__dirname, '../../server.js'), 'utf8').includes('html.duckduckgo.com'));
});

test('HTML entities are decoded once, and characters above U+FFFF survive', () => {
    assert.equal(stripTags('<b>&amp;lt;b&amp;gt;</b> &#128512; &#x1F600; &#39;q&#39;'), "&lt;b&gt; \u{1F600} \u{1F600} 'q'");
});

test('scraped images carry an embeddable reference', () => {
    const page = scrapeHtml('<img src="/a.png" alt="A">', { url: 'https://example.org/', include: ['images'], imageUrl: src => `/proxy?url=${src}` });
    assert.deepEqual(page.images, [{ src: 'https://example.org/a.png', alt: 'A', embed: '/proxy?url=https://example.org/a.png' }]);
});
