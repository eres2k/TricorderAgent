'use strict';

// Coverage of the /preview/<port>/ mount that makes dev_server previews
// reachable through the Tricorder origin: URL classification, <base> injection,
// the Referer fallback for root-absolute assets, and an end-to-end pass over a
// real dev server (HTML rewrite, asset pass-through, live-reload SSE, unknown
// ports). Everything runs on ephemeral ports in temp dirs.
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const preview = require('../../server/preview-proxy');
const devServer = require('../../server/tools/dev_server');

function tmpRoot() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'tricorder-preview-'));
}

function get(url, headers = {}) {
    return new Promise((resolve, reject) => {
        http.get(url, { headers }, (res) => {
            let body = '';
            res.on('data', (d) => { body += d; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
        }).on('error', reject);
    });
}

// A stand-in for the Tricorder server: preview routes first, 404 otherwise.
function mountHost(handler) {
    return new Promise((resolve) => {
        const srv = http.createServer((req, res) => {
            if (handler(req, res, 1)) return;
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            res.end('host 404');
        });
        srv.listen(0, '127.0.0.1', () => resolve({ srv, base: `http://127.0.0.1:${srv.address().port}` }));
    });
}

after(async () => { await devServer.execute({ action: 'stop' }); });

// --- URL classification ------------------------------------------------------

test('parsePreviewPath classifies index, redirect, proxy and foreign URLs', () => {
    assert.deepStrictEqual(preview.parsePreviewPath('/preview'), { kind: 'index' });
    assert.deepStrictEqual(preview.parsePreviewPath('/preview/'), { kind: 'index' });
    assert.deepStrictEqual(preview.parsePreviewPath('/preview?x=1'), { kind: 'index' });

    assert.deepStrictEqual(preview.parsePreviewPath('/preview/8100'), {
        kind: 'redirect', port: 8100, to: '/preview/8100/',
    });
    assert.deepStrictEqual(preview.parsePreviewPath('/preview/8100?v=2'), {
        kind: 'redirect', port: 8100, to: '/preview/8100/?v=2',
    });

    assert.deepStrictEqual(preview.parsePreviewPath('/preview/8100/'), {
        kind: 'proxy', port: 8100, path: '/',
    });
    assert.deepStrictEqual(preview.parsePreviewPath('/preview/8100/sub/app.js?v=2'), {
        kind: 'proxy', port: 8100, path: '/sub/app.js?v=2',
    });

    // Not ours — must fall through to the rest of the server.
    for (const url of ['/', '/index.html', '/previews/8100/', '/preview-x', '/api/preview',
        '/preview/abc/', '/preview/0/', '/preview/70000/']) {
        assert.strictEqual(preview.parsePreviewPath(url), null, url);
    }
});

test('refererPreviewPort reads the port a preview page was served from', () => {
    assert.strictEqual(preview.refererPreviewPort('https://tricorder.example.com/preview/8100/index.html'), 8100);
    assert.strictEqual(preview.refererPreviewPort('https://tricorder.example.com/preview/8100/'), 8100);
    assert.strictEqual(preview.refererPreviewPort('https://tricorder.example.com/preview/8100'), 8100);
    assert.strictEqual(preview.refererPreviewPort('https://tricorder.example.com/'), null);
    assert.strictEqual(preview.refererPreviewPort('https://evil.example.com/preview-x/8100/'), null);
    assert.strictEqual(preview.refererPreviewPort(undefined), null);
    assert.strictEqual(preview.refererPreviewPort('::not a url::'), null);
});

// --- <base> injection --------------------------------------------------------

test('injectBaseHref places the base tag first, wherever the document allows', () => {
    const inHead = preview.injectBaseHref('<html><head><title>t</title></head><body>x</body></html>', '/preview/8100/');
    assert.match(inHead, /<head><base href="\/preview\/8100\/"><title>/);

    // No <head>: one is synthesized right after <html>.
    const noHead = preview.injectBaseHref('<html><body>x</body></html>', '/preview/8100/');
    assert.match(noHead, /<html><head><base href="\/preview\/8100\/"><\/head><body>/);

    // Bare fragment: the parser hoists a leading <base> into the head.
    assert.match(preview.injectBaseHref('<p>hi</p>', '/preview/8100/'), /^<base href="\/preview\/8100\/"><p>/);

    // The first base element with an href wins, so ours must precede the page's.
    const own = preview.injectBaseHref('<head><base href="/"></head>', '/preview/8100/');
    assert.ok(own.indexOf('/preview/8100/') < own.indexOf('<base href="/">'), 'ours comes first');

    // Attributes on the tags we anchor to are preserved.
    assert.match(
        preview.injectBaseHref('<html lang="de"><head data-x="1">a</head></html>', '/preview/8100/'),
        /<head data-x="1"><base href="\/preview\/8100\/">a<\/head>/,
    );
});

// --- End to end over a real dev server ---------------------------------------

test('a preview is served through the host origin, with assets and live reload', async () => {
    const root = tmpRoot();
    fs.writeFileSync(path.join(root, 'index.html'), '<html><head><title>demo</title></head><body><h1>Hi</h1></body></html>');
    fs.writeFileSync(path.join(root, 'app.js'), 'console.log(1)');
    const dev = await devServer.execute({ action: 'start', root, port: 0 });

    const handler = preview.createPreviewHandler({ listServers: devServer.listServers });
    const { srv, base } = await mountHost(handler);

    const page = await get(`${base}/preview/${dev.port}/`);
    assert.strictEqual(page.status, 200);
    assert.match(page.headers['content-type'], /text\/html/);
    assert.match(page.body, /<h1>Hi<\/h1>/);
    assert.match(page.body, new RegExp(`<base href="/preview/${dev.port}/">`), 'base href injected');
    assert.match(page.body, /__livereload/, 'reload client still present');
    assert.strictEqual(page.headers['cache-control'], 'no-store');
    // Content-Length has to follow the rewritten body, not the original.
    assert.strictEqual(Number(page.headers['content-length']), Buffer.byteLength(page.body));

    const js = await get(`${base}/preview/${dev.port}/app.js`);
    assert.strictEqual(js.status, 200);
    assert.match(js.headers['content-type'], /javascript/);
    assert.strictEqual(js.body, 'console.log(1)');
    assert.ok(!js.body.includes('<base'), 'non-HTML is passed through untouched');

    // The live-reload stream the injected client resolves to under the prefix.
    const sse = await new Promise((resolve, reject) => {
        const req = http.get(`${base}/preview/${dev.port}/__livereload`, (res) => {
            res.once('data', () => { req.destroy(); resolve(res); });
        });
        req.on('error', () => { /* destroyed after resolve */ });
        setTimeout(() => { req.destroy(); reject(new Error('no SSE within 5s')); }, 5000).unref();
    });
    assert.match(sse.headers['content-type'], /text\/event-stream/);
    assert.strictEqual(sse.headers['x-accel-buffering'], 'no', 'proxies must not buffer the stream');

    srv.close();
    await devServer.execute({ action: 'stop', port: dev.port });
});

test('only ports a dev server actually owns are proxied', async () => {
    const root = tmpRoot();
    fs.writeFileSync(path.join(root, 'index.html'), '<html><body>x</body></html>');
    const dev = await devServer.execute({ action: 'start', root, port: 0 });

    // A port nothing is listening on, and one that is listening but is not a
    // dev server — neither may be reachable through the preview mount.
    const decoy = http.createServer((_q, s) => { s.writeHead(200); s.end('SECRET'); });
    await new Promise((r) => decoy.listen(0, '127.0.0.1', r));
    const decoyPort = decoy.address().port;

    const handler = preview.createPreviewHandler({ listServers: devServer.listServers });
    const { srv, base } = await mountHost(handler);

    const unknown = await get(`${base}/preview/64999/`);
    assert.strictEqual(unknown.status, 404);

    const foreign = await get(`${base}/preview/${decoyPort}/`);
    assert.strictEqual(foreign.status, 404, 'a listening non-dev_server port stays unreachable');
    assert.ok(!foreign.body.includes('SECRET'));

    decoy.close();
    srv.close();
    await devServer.execute({ action: 'stop', port: dev.port });
});

test('the index lists running servers and a bare port redirects to its root', async () => {
    const root = tmpRoot();
    fs.writeFileSync(path.join(root, 'index.html'), '<html><body>x</body></html>');
    const dev = await devServer.execute({ action: 'start', root, port: 0 });

    const handler = preview.createPreviewHandler({ listServers: devServer.listServers });
    const { srv, base } = await mountHost(handler);

    const index = await get(`${base}/preview/`);
    assert.strictEqual(index.status, 200);
    assert.match(index.body, new RegExp(`href="/preview/${dev.port}/"`));

    const redirect = await new Promise((resolve, reject) => {
        const req = http.request(`${base}/preview/${dev.port}`, { method: 'GET' }, (res) => {
            res.resume();
            resolve({ status: res.statusCode, location: res.headers.location });
        });
        req.on('error', reject);
        req.end();
    });
    assert.strictEqual(redirect.status, 302);
    assert.strictEqual(redirect.location, `/preview/${dev.port}/`);

    srv.close();
    await devServer.execute({ action: 'stop', port: dev.port });
});

test('the session cookie is not forwarded to the preview server', async () => {
    const root = tmpRoot();
    const dev = await devServer.execute({ action: 'start', root, port: 0 });

    // Read back what the dev server saw by pointing the handler at a recorder
    // that reports the same port.
    const seen = [];
    const recorder = http.createServer((req, res) => {
        seen.push(req.headers);
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
    });
    await new Promise((r) => recorder.listen(0, '127.0.0.1', r));
    const recPort = recorder.address().port;

    const handler = preview.createPreviewHandler({ listServers: () => [{ port: recPort, root, clients: 0, hits: 0 }] });
    const { srv, base } = await mountHost(handler);

    await get(`${base}/preview/${recPort}/`, { cookie: 'tricorder_auth=secret', authorization: 'Bearer secret' });
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].cookie, undefined);
    assert.strictEqual(seen[0].authorization, undefined);

    recorder.close();
    srv.close();
    await devServer.execute({ action: 'stop', port: dev.port });
});
