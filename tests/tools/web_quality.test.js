'use strict';
// Search ranking + DuckDuckGo top-up, page header, extractor fixes, honest
// User-Agent and fetch limits.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rankResults, queryTerms } = require('../../server/web-rank');
const { createWebResearch, createLimiter } = require('../../server/web-research');
const { pageHeader, htmlToReadableText } = require('../../server/html-text');

const stripTags = s => String(s).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const json = value => ({ statusCode: 200, data: JSON.stringify(value), headers: { 'content-type': 'application/json' } });
const html = (data, extra = {}) => ({ statusCode: 200, data, headers: { 'content-type': 'text/html' }, finalUrl: 'https://example.org/page', ...extra });
const SEARXNG = 'http://127.0.0.1:8888';
const isSearx = url => String(url).startsWith(`${SEARXNG}/search?`);
const ddgPage = hits => hits.map(h => `<a class="result__a" href="${h.url}">${h.title}</a><a class="result__snippet">${h.snippet}</a>`).join('\n');

function make(request, { env = {}, ...deps } = {}) {
    return createWebResearch({ request, stripTags, readable: s => stripTags(s), scrape: () => ({}), gatherImages: async () => [],
        env: { SEARXNG_URL: SEARXNG, ...env }, sleep: async () => {}, ...deps });
}

const HITS = [
    { url: 'https://ada.example/', title: 'ADA Shop – Ada watches', snippet: 'Watches for every day' },
    { url: 'https://history.example/engine', title: 'Ada Lovelace and the Analytical Engine', snippet: 'her notes of 1843' },
    { url: 'https://portal.ada.example/', title: 'Ada', snippet: 'Portal' },
    { url: 'https://video.example/watch?v=1', title: 'Ada Lovelace: the 1843 notes on the Analytical Engine', snippet: '' },
    { url: 'https://ada.example/product/b8/', title: 'ADA watch B8', snippet: 'Shop' },
    { url: 'https://museum.example/engine', title: 'Analytical Engine – notes and drawings, 1843', snippet: 'Lovelace' },
];

test('query terms drop function words, recency words and search operators', () => {
    assert.deepEqual(queryTerms('site:example.com latest nodejs releases in 2026'), ['nodejs', 'releases']);
    assert.deepEqual(queryTerms('Wie wird das Wetter in Berlin morgen'), ['wetter', 'berlin', 'morgen']);
});

test('results that cover the query lead; one-word matches drop once three good ones remain', () => {
    const ranked = rankResults('Ada Lovelace Analytical Engine notes 1843', HITS);
    // Both cover the whole query; ties keep the engine's order.
    assert.deepEqual(ranked.results.map(r => r.url).slice(0, 2), ['https://history.example/engine', 'https://video.example/watch?v=1']);
    assert.ok(!ranked.results.some(r => /ada\.example/.test(r.url)), 'the watch shop is gone');
    assert.equal(ranked.dropped, 3);
    // With fewer than three on-topic results nothing is dropped, only reordered.
    const few = rankResults('Ada Lovelace Analytical Engine notes 1843', HITS.slice(0, 3));
    assert.equal(few.results.length, 3);
    assert.equal(few.results[0].url, 'https://history.example/engine');
});

test('weak SearXNG results are topped up from DuckDuckGo, ranked together and credited', async () => {
    const seen = [];
    const web = make(async (url, opts) => {
        seen.push(String(url));
        if (isSearx(url)) return json({ results: HITS.slice(0, 3).map(r => ({ url: r.url, title: r.title, content: r.snippet })) });
        return html(ddgPage([HITS[3], HITS[5]]));
    });
    const result = await web.search({ query: 'Ada Lovelace Analytical Engine notes 1843' });
    assert.equal(result.provider, 'searxng');
    assert.equal(result.topped_up_from, 'duckduckgo');
    assert.ok(seen.some(u => u.includes('duckduckgo')));
    assert.deepEqual(result.results.map(r => r.url), ['https://history.example/engine', 'https://video.example/watch?v=1', 'https://museum.example/engine'],
        'SearXNG\'s good hit, then DuckDuckGo\'s in its own order');
    assert.ok(!result.results.some(r => /ada\.example/.test(r.url)));
});

test('strong SearXNG results need no top-up; a failed top-up keeps SearXNG\'s list', async () => {
    let ddg = 0;
    const strong = make(async url => {
        if (!isSearx(url)) { ddg++; return html(''); }
        return json({ results: HITS.slice(1).map(r => ({ url: r.url, title: r.title, content: r.snippet })) });
    });
    await strong.search({ query: 'Lovelace Analytical Engine notes' });
    assert.equal(ddg, 0);

    const logged = [];
    const failing = make(async url => isSearx(url)
        ? json({ results: HITS.slice(0, 3).map(r => ({ url: r.url, title: r.title, content: r.snippet })) })
        : { statusCode: 500, data: 'down', headers: {} }, { log: (level, message) => logged.push(message) });
    const result = await failing.search({ query: 'Ada Lovelace Analytical Engine notes 1843' });
    assert.equal(result.provider, 'searxng');
    assert.equal('topped_up_from' in result, false);
    assert.equal(result.results.length, 3);
    assert.ok(logged.some(m => /top-up skipped/.test(m)));
});

test('DuckDuckGo results keep DuckDuckGo\'s order, as provider and as fallback', async () => {
    const hits = [HITS[0], HITS[1], HITS[2]];
    const web = make(async () => html(ddgPage(hits)), { env: { WEB_SEARCH_PROVIDER: 'duckduckgo' } });
    const result = await web.search({ query: 'Ada Lovelace Analytical Engine notes 1843' });
    assert.deepEqual(result.results.map(r => r.url), hits.map(h => h.url));
});

test('WEB_SEARCH_TOPUP=0 turns the top-up off', async () => {
    let ddg = 0;
    const web = make(async url => {
        if (!isSearx(url)) { ddg++; return html(''); }
        return json({ results: [{ url: 'https://a.example/x', title: 'unrelated', content: '' }] });
    }, { env: { WEB_SEARCH_TOPUP: '0' } });
    await web.search({ query: 'something specific' });
    assert.equal(ddg, 0);
});

test('page fetches identify themselves, and a 403 gets one retry with the browser string', async () => {
    const agents = [];
    const web = make(async (url, opts) => {
        agents.push(opts.headers['User-Agent']);
        assert.match(opts.headers['Accept-Language'], /^en-US/);
        return agents.length === 1 ? { statusCode: 403, data: 'no', headers: {} } : html(`<main><p>${'Text '.repeat(200)}</p></main>`);
    });
    const result = await web.fetchPage({ url: 'https://example.org/page' });
    assert.equal(result.status, 200);
    assert.match(agents[0], /^TricorderAgent\//);
    assert.match(agents[1], /^Mozilla\//);
    assert.equal(agents.length, 2);
});

test('the limiter holds one job per host and a global cap', async () => {
    const limited = createLimiter({ global: 3, perHost: 1 });
    let running = 0, peak = 0;
    const perHost = new Map(), hostPeak = new Map();
    const job = host => limited(host, async () => {
        running++; peak = Math.max(peak, running);
        perHost.set(host, (perHost.get(host) || 0) + 1); hostPeak.set(host, Math.max(hostPeak.get(host) || 0, perHost.get(host)));
        await new Promise(r => setTimeout(r, 5));
        running--; perHost.set(host, perHost.get(host) - 1);
    });
    await Promise.all(['a', 'a', 'a', 'b', 'c', 'd', 'e', 'b'].map(job));
    assert.equal(peak, 3);
    assert.ok([...hostPeak.values()].every(v => v === 1));
});

test('fetched pages open with title, date and summary from meta tags and JSON-LD', async () => {
    const page = `<html><head><title>Version 21.1 released</title>
        <meta property="og:description" content="Major update adds AI assistant integration.">
        <script type="application/ld+json">{"@graph":[{"@type":"NewsArticle","datePublished":"2025-03-08T09:00:00Z"}]}</script>
        </head><body><main><p>${'Body text. '.repeat(40)}</p></main></body></html>`;
    assert.equal(pageHeader(page), 'Title: Version 21.1 released\nPublished: 2025-03-08T09:00:00Z\nSummary: Major update adds AI assistant integration.');
    const web = make(async () => html(page), { header: pageHeader });
    const result = await web.fetchPage({ url: 'https://example.org/page' });
    assert.match(result.content, /^Title: Version 21\.1 released\nPublished: 2025-03-08/);
    assert.equal(result.title, 'Version 21.1 released');
});

test('the summary line is skipped when the body opens with it, even with different spacing', async () => {
    const page = `<html><head><title>T</title><meta name="description" content="Key word(s): MiscellaneousAcme launches a model family for everyone…"></head>
        <body><main><p>Key word(s): Miscellaneous</p><p>Acme launches a model family for everyone, with more text. ${'Body. '.repeat(40)}</p></main></body></html>`;
    const web = make(async () => html(page), { header: pageHeader });
    const result = await web.fetchPage({ url: 'https://example.org/page' });
    assert.doesNotMatch(result.content, /Summary:/);
    assert.match(result.content, /^Title: T\n/);
});

test('web components no longer erase the page, and a page-wide form keeps its text', () => {
    const notes = 'Media-V3.1.1: fixes hardware encoding with the latest NVIDIA driver.';
    const github = `<main><nav-list><a>Code</a></nav-list><select-panel title="branch">x</select-panel><h2>Releases</h2><p>${notes}</p>${'<p>More release text.</p>'.repeat(20)}</main>`;
    assert.match(htmlToReadableText(github, Infinity), /fixes hardware encoding/);
    const aspnet = `<body><form id="aspnetForm"><nav>Menu</nav><div><p>${'Press release body. '.repeat(100)}</p></div></form></body>`;
    const text = htmlToReadableText(aspnet, Infinity);
    assert.match(text, /Press release body/);
    assert.doesNotMatch(text, /Menu/);
    assert.doesNotMatch(htmlToReadableText(`<main><p>${'Article. '.repeat(40)}</p><form><input name=q>Search this site</form></main>`, Infinity), /Search this site/);
});

