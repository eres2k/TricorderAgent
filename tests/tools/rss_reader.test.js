'use strict';

// Store logic (add/remove/get_new_since/cache) exercised WITHOUT network or
// Python: the fetcher is injected and the JSON store relocated to a temp file.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const registry = require('../../server/tools');
const rss = require('../../server/tools/rss_reader');

const FEED = 'https://example.com/feed.xml';
let dir;
let fetchCalls;

function stubItems(ids) {
    return ids.map((id) => ({
        feed: 'Example', feed_url: FEED, id: `item-${id}`,
        title: `Title ${id}`, link: `https://example.com/${id}`,
        published: '2026-01-01T00:00:00Z', summary: `Summary ${id}`,
    }));
}

before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tricorder-rss-')); });
after(() => {
    rss._setFetchItems(null);
    rss._setStorePath(null);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});
let storePath;
beforeEach(() => {
    storePath = path.join(dir, `store-${Date.now()}-${Math.random()}.json`);
    rss._setStorePath(storePath);
    fetchCalls = [];
    rss._setFetchItems(async (urls) => {
        fetchCalls.push(urls);
        return { ok: true, items: urls.flatMap(() => stubItems([1, 2, 3])) };
    });
});

test('add_feed + list_feeds + remove_feed roundtrip', async () => {
    const add = await registry.execute('rss_reader', { action: 'add_feed', feed_url: FEED });
    assert.strictEqual(add.ok, true);
    assert.strictEqual(add.total_feeds, 1);
    const list = await registry.execute('rss_reader', { action: 'list_feeds' });
    assert.deepStrictEqual(list.feeds.map((f) => f.url), [FEED]);
    const rm = await registry.execute('rss_reader', { action: 'remove_feed', feed_url: FEED });
    assert.strictEqual(rm.ok, true);
    const list2 = await registry.execute('rss_reader', { action: 'list_feeds' });
    assert.deepStrictEqual(list2.feeds, []);
});

test('get_new_since reports items once, then dedupes via seen ids', async () => {
    await registry.execute('rss_reader', { action: 'add_feed', feed_url: FEED });
    const first = await registry.execute('rss_reader', { action: 'get_new_since', feed_url: FEED });
    assert.strictEqual(first.count, 3);
    const second = await registry.execute('rss_reader', { action: 'get_new_since', feed_url: FEED });
    assert.strictEqual(second.count, 0, 'already-seen items are not re-reported');
});

test('get_new_since on an unsubscribed feed is NOT_FOUND', async () => {
    const r = await registry.execute('rss_reader', { action: 'get_new_since', feed_url: FEED });
    assert.strictEqual(r.code, 'NOT_FOUND');
});

test('subscribed feeds are served from the 10-minute cache', async () => {
    await registry.execute('rss_reader', { action: 'add_feed', feed_url: FEED });
    await registry.execute('rss_reader', { action: 'get_items', feed_url: FEED });
    assert.strictEqual(fetchCalls.length, 1);
    const again = await registry.execute('rss_reader', { action: 'get_items', feed_url: FEED });
    assert.strictEqual(fetchCalls.length, 1, 'second read within the TTL must not refetch');
    assert.strictEqual(again.count, 3);
    // A stale cache triggers a refetch.
    const store = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    store.feeds[FEED].cache.fetched_at = new Date(Date.now() - 11 * 60 * 1000).toISOString();
    fs.writeFileSync(storePath, JSON.stringify(store));
    await registry.execute('rss_reader', { action: 'get_items', feed_url: FEED });
    assert.strictEqual(fetchCalls.length, 2, 'expired cache refetches');
});

test('search_feeds filters cached/fetched items by keyword', async () => {
    await registry.execute('rss_reader', { action: 'add_feed', feed_url: FEED });
    const hit = await registry.execute('rss_reader', { action: 'search_feeds', keyword: 'title 2' });
    assert.strictEqual(hit.count, 1);
    assert.strictEqual(hit.items[0].id, 'item-2');
    const miss = await registry.execute('rss_reader', { action: 'search_feeds', keyword: 'zzz-nope' });
    assert.strictEqual(miss.count, 0);
});

test('actions missing their feed_url/keyword are structured MISSING_PARAM', async () => {
    for (const action of ['add_feed', 'remove_feed', 'get_items', 'get_new_since', 'summarize_items']) {
        const r = await registry.execute('rss_reader', { action });
        assert.strictEqual(r.code, 'MISSING_PARAM', `${action} without feed_url`);
    }
    const r = await registry.execute('rss_reader', { action: 'search_feeds' });
    assert.strictEqual(r.code, 'MISSING_PARAM');
});
