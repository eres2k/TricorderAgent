'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');
const dns = require('node:dns');
const { httpRequest, isPrivateHost } = require('../../server/web-http');

async function server(t, handler) {
    const instance = http.createServer(handler);
    await new Promise(resolve => instance.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { instance.close(resolve); instance.closeAllConnections(); }));
    return `http://127.0.0.1:${instance.address().port}`;
}

test('byte cap preserves the crossing chunk and closes the upstream transfer', async t => {
    let closed;
    const didClose = new Promise(resolve => { closed = resolve; });
    let chunks = 0;
    const url = await server(t, (req, res) => {
        res.write('a'.repeat(8192)); chunks++;
        const interval = setInterval(() => { res.write('b'.repeat(8192)); chunks++; }, 20);
        res.on('close', () => { clearInterval(interval); closed(); });
    });
    const result = await httpRequest(url, { maxBytes: 1024 });
    assert.equal(result.data, 'a'.repeat(1024));
    assert.equal(result.retainedBytes, 1024);
    assert.equal(result.truncated, true);
    await didClose;
    assert.ok(chunks < 4, 'the transfer must stop instead of continuing to drain');
});

test('split UTF-8 is decoded once and an incomplete capped character is omitted', async t => {
    const euro = Buffer.from('€');
    const url = await server(t, (req, res) => {
        res.write(euro.subarray(0, 1));
        setImmediate(() => res.end(Buffer.concat([euro.subarray(1), Buffer.from('!')])));
    });
    assert.equal((await httpRequest(url)).data, '€!');
    const capped = await httpRequest(url, { maxBytes: 2 });
    assert.equal(capped.data, '');
    assert.equal(capped.truncated, true);
});

test('compressed responses are decoded and capped after decompression', async t => {
    const url = await server(t, (req, res) => {
        res.writeHead(200, { 'Content-Encoding': 'gzip' });
        res.end(zlib.gzipSync('hello '.repeat(10000)));
    });
    assert.equal((await httpRequest(url)).data.length, 60000);
    const capped = await httpRequest(url, { maxBytes: 1000 });
    assert.equal(capped.data.length, 1000);
    assert.equal(capped.truncated, true);
});

test('complete body exactly at cap is not reported as truncated', async t => {
    const url = await server(t, (req, res) => res.end('four'));
    const result = await httpRequest(url, { maxBytes: 4 });
    assert.equal(result.data, 'four');
    assert.equal(result.truncated, false);
});

test('deadline stops a response that keeps trickling data', async t => {
    const url = await server(t, (req, res) => {
        const interval = setInterval(() => res.write('x'), 10);
        res.on('close', () => clearInterval(interval));
    });
    await assert.rejects(httpRequest(url, { timeoutMs: 80 }), /timed out/);
});

test('abort cancels a pending request and rejects already-aborted signals', async t => {
    const url = await server(t, () => {});
    const controller = new AbortController();
    const job = httpRequest(url, { signal: controller.signal });
    controller.abort();
    await assert.rejects(job, /aborted/);
    await assert.rejects(httpRequest(url, { signal: controller.signal }), /aborted/);
});

test('redirects change POST to GET and strip credentials across origins', async t => {
    const target = await server(t, (req, res) => res.end(JSON.stringify({ method: req.method, headers: req.headers })));
    const source = await server(t, (req, res) => { res.writeHead(303, { Location: target }); res.end(); });
    const response = await httpRequest(source, { method: 'POST', body: 'x', headers: {
        Authorization: 'private', Cookie: 'secret', 'X-Subscription-Token': 'key', 'Content-Length': 1,
    } });
    const result = JSON.parse(response.data);
    assert.equal(result.method, 'GET');
    assert.equal(result.headers.authorization, undefined);
    assert.equal(result.headers.cookie, undefined);
    assert.equal(result.headers['x-subscription-token'], undefined);
    assert.equal(result.headers['content-length'], undefined);
    assert.equal(response.finalUrl, target + '/');
});

test('redirect limit and unsupported protocols reject promptly', async t => {
    const url = await server(t, (req, res) => { res.writeHead(302, { Location: '/again' }); res.end(); });
    await assert.rejects(httpRequest(url, { maxRedirects: 1 }), /Too many redirects/);
    await assert.rejects(httpRequest('file:///tmp/test'), /http\/https/);
});

test('incomplete response rejects instead of hanging', async t => {
    const url = await server(t, (req, res) => {
        res.writeHead(200, { 'Content-Length': 1000 }); res.write('partial');
        setImmediate(() => res.destroy());
    });
    await assert.rejects(httpRequest(url), /before download|aborted|reset|hang up/i);
});

test('private host checks cover IPv4-mapped IPv6 without blocking public names', async () => {
    for (const host of ['localhost', '127.0.0.1', '10.0.0.1', '[::1]', '[::ffff:7f00:1]', '[::ffff:c0a8:1]', 'fd00::1']) assert.equal(isPrivateHost(host), true, host);
    for (const host of ['fda.gov', 'fc.example.org', '8.8.8.8', '2606:4700:4700::1111']) assert.equal(isPrivateHost(host), false, host);
    const previous = process.env.ALLOW_PRIVATE_HTTP;
    process.env.ALLOW_PRIVATE_HTTP = 'false';
    try { await assert.rejects(httpRequest('http://127.0.0.1:9', { blockPrivate: true }), /private\/internal/); }
    finally { if (previous == null) delete process.env.ALLOW_PRIVATE_HTTP; else process.env.ALLOW_PRIVATE_HTTP = previous; }
});

test('DNS guard rejects a public hostname with any private resolved address', async t => {
    t.mock.method(dns, 'lookup', (host, opts, callback) => {
        callback(null, [{ address: '8.8.8.8', family: 4 }, { address: '127.0.0.1', family: 4 }]);
    });
    const previous = process.env.ALLOW_PRIVATE_HTTP;
    process.env.ALLOW_PRIVATE_HTTP = 'false';
    try { await assert.rejects(httpRequest('http://public.example.org/', { blockPrivate: true }), /private\/internal/); }
    finally { if (previous == null) delete process.env.ALLOW_PRIVATE_HTTP; else process.env.ALLOW_PRIVATE_HTTP = previous; }
});
