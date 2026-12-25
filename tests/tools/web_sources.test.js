'use strict';
// Keyless sources next to the main search provider (server/web-sources.js).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createWebResearch } = require('../../server/web-research');
const { queryLanguage, newsIntent, sharesTerm, rssItems, USER_AGENT } = require('../../server/web-sources');

const stripTags = s => String(s || '').replace(/<[^>]+>/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n)).replace(/\s+/g, ' ').trim();
const json = (value, statusCode = 200, headers = {}) => ({ statusCode, data: JSON.stringify(value), headers: { 'content-type': 'application/json', ...headers } });
const xml = data => ({ statusCode: 200, data, headers: { 'content-type': 'application/rss+xml' } });
const NOW = Date.parse('2026-11-22T18:00:00Z');

const SEARX = { results: [{ url: 'https://www.imdb.com/title/tt6208148/', title: 'Snow White (2025)', content: 'IMDb page' },
    { url: 'https://en.wikipedia.org/wiki/Snow_White_(2025_film)', title: 'Snow White (2025 film)', content: 'duplicate of the Wikipedia hit' }], unresponsive_engines: [] };
const WIKI = { query: { search: [
    { title: 'Snow White (2025 film)', snippet: 'a <span class="searchmatch">review</span> bombing campaign' },
    { title: 'List of review-bombing incidents', snippet: 'Snow White' },
    { title: 'Seattle Seahawks', snippet: 'unrelated' }] } };
const BING = `<rss><channel><item><title>GTA 6 Review-Bombing: User-Score st&#252;rzt ab</title>
<link>http://www.bing.com/news/apiclick.aspx?ref=FexRss&amp;aid=&amp;url=https%3a%2f%2fwww.notebookcheck.com%2fgta6.html&amp;c=1</link>
<description>Auf Metacritic ...</description><pubDate>Sat, 21 Nov 2026 14:42:00 GMT</pubDate><News:Source>Notebookcheck</News:Source></item></channel></rss>`;
const GOOGLE = `<rss><channel><item><title>‘Grand Theft Auto 6’ Is Being Review Bombed On Metacritic - Forbes</title>
<link>https://news.google.com/rss/articles/CBMiqgFBVV95cUxQ?oc=5</link><pubDate>Sat, 21 Nov 2026 15:00:00 GMT</pubDate>
<description>&lt;a href="https://news.google.com/rss/articles/CBMi"&gt;x&lt;/a&gt;</description><source url="https://www.forbes.com">Forbes</source></item></channel></rss>`;

// The DuckDuckGo top-up is web_research.test.js's subject, not these sources'.
function make(route, env = {}) {
    const seen = [];
    const request = async (url, opts) => { seen.push({ url: new URL(url), opts }); return route(new URL(url), opts); };
    const web = createWebResearch({ request, stripTags, readable: s => s, scrape: () => ({}), gatherImages: async () => [],
        env: { SEARXNG_URL: 'http://127.0.0.1:8888', WEB_SEARCH_SOURCES: 'wikipedia,news', WEB_SEARCH_TOPUP: '0', ...env }, now: () => NOW, sleep: async () => {} });
    return { web, seen };
}

test('language, news intent and the title gate', () => {
    assert.equal(queryLanguage('Wetter Berlin morgen'), 'de');
    assert.equal(queryLanguage('wieso ist das so'), 'de');
    assert.equal(queryLanguage('Last of Us season 2 finale ending'), 'en');
    assert.equal(queryLanguage('why was the Snow White remake hated'), 'en');
    assert.equal(newsIntent('Trump news today'), true);
    assert.equal(newsIntent('GTA 6 review scores metacritic'), true);
    assert.equal(newsIntent('Trump November 16 2026'), true);
    assert.equal(newsIntent('SETI@home BOINC project status active 2025 2026'), false, 'a year alone is not news');
    assert.equal(newsIntent('python asyncio TaskGroup example'), false);
    assert.equal(newsIntent('wie war das Wetter'), false, 'German "war" is not a war');
    assert.equal(sharesTerm('The Last of Us season 2', 'The Last of Us season 2 finale ending'), true);
    assert.equal(sharesTerm('Seattle Seahawks', 'The Last of Us season 2 finale ending'), false);
    assert.equal(sharesTerm('2026 Iran war', 'Trump news today 2026'), false, 'a shared year alone is not a match');
    assert.equal(rssItems(BING)[0].newsSource, 'Notebookcheck');
});

test('off by default: no WEB_SEARCH_SOURCES, only SearXNG is asked', async () => {
    const { web, seen } = make(() => json(SEARX), { WEB_SEARCH_SOURCES: '' });
    const result = await web.search({ query: 'Snow White 2025 review bombing reason' });
    assert.deepEqual(seen.map(s => s.url.host), ['127.0.0.1:8888']);
    assert.equal('sources' in result, false);
    assert.equal('headlines' in result, false);
});

test('a background question: web hits first, matching Wikipedia articles next, duplicates once, no news asked', async () => {
    const { web, seen } = make(url => url.host === 'en.wikipedia.org' ? json(WIKI) : json(SEARX));
    const result = await web.search({ query: 'why was the Snow White remake hated' });
    assert.deepEqual(seen.map(s => s.url.host).sort(), ['127.0.0.1:8888', 'en.wikipedia.org']);
    const wikiCall = seen.find(s => s.url.host === 'en.wikipedia.org');
    assert.equal(wikiCall.opts.headers['User-Agent'], USER_AGENT, 'the request says what it is');
    assert.equal(wikiCall.url.searchParams.get('list'), 'search');
    assert.deepEqual(result.results.map(r => r.url), ['https://www.imdb.com/title/tt6208148/',
        'https://en.wikipedia.org/wiki/Snow_White_(2025_film)']);
    assert.ok(!result.results.some(r => /Seahawks|incidents/.test(r.title)), 'a hit sharing no word with the question is dropped');
    assert.deepEqual(result.sources, ['searxng'], 'the Wikipedia article was already a web hit: kept once, credited to the first');
});

test('a news question: linked articles lead, Google headlines come without their consent-page links', async () => {
    const { web } = make(url => url.host === 'www.bing.com' ? xml(BING) : url.host === 'news.google.com' ? xml(GOOGLE)
        : url.host.endsWith('wikipedia.org') ? json({ query: { search: [{ title: 'Grand Theft Auto VI', snippet: 'game' }] } }) : json(SEARX));
    const result = await web.search({ query: 'GTA 6 review scores metacritic' });
    assert.equal(result.results[0].url, 'https://www.notebookcheck.com/gta6.html');
    assert.equal(result.results[0].date, '2026-11-21');
    assert.equal(result.results[0].outlet, 'Notebookcheck');
    assert.equal(result.results[0].title, 'GTA 6 Review-Bombing: User-Score stürzt ab');
    assert.deepEqual(result.headlines, [{ title: '‘Grand Theft Auto 6’ Is Being Review Bombed On Metacritic', outlet: 'Forbes', date: '2026-11-21' }]);
    assert.ok(!JSON.stringify(result).includes('news.google.com'), 'no link that ends on a consent page');
    assert.match(result.headline_usage, /no link/);
});

test('SearXNG down: the other sources still answer and the warning says so; all down still fails', async () => {
    const { web } = make(url => url.host === '127.0.0.1:8888' ? json({ results: [], unresponsive_engines: [['engine-a', 'access denied']] })
        : url.host === 'html.duckduckgo.com' ? { statusCode: 202, data: '', headers: {} } : json(WIKI));
    const result = await web.search({ query: 'why was Snow White remake review bombing' });
    assert.equal(result.results[0].source, 'wikipedia');
    assert.match(result.warning, /General web search unavailable.*engine-a.*wikipedia only/);
    const { web: dead } = make(url => url.host === '127.0.0.1:8888' ? json({ results: [], unresponsive_engines: [['engine-a', 'access denied']] })
        : url.host === 'html.duckduckgo.com' ? { statusCode: 202, data: '', headers: {} } : json({}, 500));
    await assert.rejects(dead.search({ query: 'why was Snow White remake review bombing' }), /engine-a/);
});

test('Wikipedia answering 429 pauses it for its Retry-After instead of failing the search', async () => {
    let wikiCalls = 0;
    const { web } = make(url => {
        if (url.host !== 'en.wikipedia.org') return json(SEARX);
        wikiCalls++;
        return json({}, 429, { 'retry-after': '60' });
    });
    const first = await web.search({ query: 'Snow White remake review bombing' });
    assert.equal(first.results.length, 2);
    await web.search({ query: 'another question about films' });
    assert.equal(wikiCalls, 1, 'paused: the second search did not ask Wikipedia');
});
