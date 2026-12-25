'use strict';
/* Who may talk to the server (server/net-guard.js).

   The API runs shell commands. Until this guard existed the server listened on
   every network interface without a login and answered every origin with
   "Access-Control-Allow-Origin: *", so any website open in the same browser
   could run commands. The second half of this file repeats exactly that request
   against a real server. */

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createNetGuard, LoginLimiter, bindHost, isLocalBind, clientIp, safeEqual } = require('../../server/net-guard');

const ROOT = path.join(__dirname, '..', '..');
const req = (headers = {}, extra = {}) => ({ method: 'GET', url: '/api/ai/capabilities', headers: { host: 'localhost:3000', ...headers }, socket: { remoteAddress: '127.0.0.1' }, ...extra });
const passes = (guard, ...args) => guard.check(req(...args)) === null;

test('without a password the server stays on this computer', () => {
    assert.equal(bindHost({}), '127.0.0.1');
    assert.equal(bindHost({ SITE_PW: 'x' }), '0.0.0.0');
    assert.equal(bindHost({ BIND_HOST: '0.0.0.0' }), '0.0.0.0');
    assert.equal(bindHost({ BIND_HOST: '127.0.0.1', SITE_PW: 'x' }), '127.0.0.1');
    assert.equal(bindHost({ BIND_HOST: '[::1]' }), '::1');
    assert.ok(isLocalBind('127.0.0.1') && isLocalBind('::1') && isLocalBind('localhost'));
    assert.ok(!isLocalBind('0.0.0.0') && !isLocalBind('::') && !isLocalBind('192.168.1.5'));
});

test('the app itself and command-line clients pass', () => {
    const guard = createNetGuard({ machine: 'workstation' });
    assert.ok(passes(guard), 'curl sends neither Origin nor Sec-Fetch-Site');
    assert.ok(passes(guard, { origin: 'http://localhost:3000' }));
    assert.ok(passes(guard, { origin: 'http://localhost:3000', 'sec-fetch-site': 'same-origin' }));
    assert.ok(passes(guard, { 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate' }), 'an address typed into the browser');
    assert.ok(passes(guard, { host: '192.168.1.5:3000', origin: 'http://192.168.1.5:3000' }));
    assert.ok(passes(guard, { host: '[::1]:3000', origin: 'http://[::1]:3000' }));
    assert.ok(passes(guard, { host: 'workstation.local:3000', origin: 'http://workstation.local:3000' }));
});

test('other sites and other ports are refused', () => {
    const guard = createNetGuard();
    for (const origin of ['https://evil.example', 'http://localhost:5173', 'https://localhost:3001', 'null', 'garbage']) {
        assert.equal(guard.check(req({ origin }))?.status, 403, origin);
    }
    // <img src="http://localhost:3000/api/…"> carries no Origin.
    for (const site of ['cross-site', 'same-site']) {
        assert.ok(!passes(guard, { 'sec-fetch-site': site, 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' }), site);
    }
    const link = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
    assert.ok(passes(guard, link, { url: '/' }), 'a link may open the app');
    assert.ok(!passes(guard, link, { url: '/api/agents/events' }), 'but not an API address');
    assert.ok(!passes(guard, { ...link, 'sec-fetch-dest': 'iframe' }, { url: '/' }), 'and not inside a frame');
    assert.ok(!passes(guard, link, { url: '/', method: 'POST' }));
});

test('a rebound host name does not count as this server', () => {
    const rebound = { host: 'evil.example:3000', origin: 'http://evil.example:3000' };
    assert.match(createNetGuard().check(req(rebound)).reason, /Unknown host name "evil\.example"/);
    assert.ok(passes(createNetGuard({ allowedHosts: 'box.lan, agent.example.com' }), { host: 'box.lan:3000' }));
    assert.ok(passes(createNetGuard({ publicUrl: 'https://agent.example.com' }), { host: 'agent.example.com', origin: 'https://agent.example.com' }));
    // With a login the cookie belongs to the real name, so the name may be anything.
    assert.ok(passes(createNetGuard({ authEnabled: true }), { host: 'agent.example.com', origin: 'https://agent.example.com' }));
});

test('behind a reverse proxy that rewrites Host', () => {
    const guard = createNetGuard({ authEnabled: true });
    const headers = { host: '127.0.0.1:3000', origin: 'https://agent.example.com' };
    assert.ok(!passes(guard, headers));
    assert.ok(passes(guard, { ...headers, 'x-forwarded-host': 'agent.example.com' }));
    assert.ok(passes(guard, { ...headers, 'sec-fetch-site': 'same-origin' }));
    assert.ok(passes(createNetGuard({ authEnabled: true, publicUrl: 'https://agent.example.com/' }), headers));
});

test('CORS headers go to listed origins only', () => {
    const guard = createNetGuard({ allowedOrigins: 'http://localhost:5173/, https://tools.example' });
    assert.ok(passes(guard, { origin: 'http://localhost:5173' }));
    assert.equal(guard.corsOrigin(req({ origin: 'http://localhost:5173' })), 'http://localhost:5173');
    assert.equal(guard.corsOrigin(req({ origin: 'https://evil.example' })), '');
    assert.equal(guard.corsOrigin(req()), '');
});

test('the login limiter locks an address, not the world, and forgets in time', () => {
    let now = 0;
    const limiter = new LoginLimiter({ max: 3, windowMs: 60_000, now: () => now, limit: 2 });
    for (let i = 0; i < 3; i++) { assert.equal(limiter.wait('a'), 0); limiter.fail('a'); }
    assert.equal(limiter.wait('a'), 60);
    assert.equal(limiter.wait('b'), 0);
    now = 60_000;
    assert.equal(limiter.wait('a'), 0);
    limiter.fail('a'); limiter.ok('a'); limiter.fail('b'); limiter.fail('c'); limiter.fail('d');
    assert.equal(limiter.seen.size, 2, 'the list does not grow without end');
});

test('forwarding headers count only when a proxy on this machine sent them', () => {
    const from = (remoteAddress, headers) => clientIp({ headers, socket: { remoteAddress } });
    assert.equal(from('203.0.113.9', { 'x-forwarded-for': '1.2.3.4' }), '203.0.113.9');
    assert.equal(from('127.0.0.1', { 'x-forwarded-for': '6.6.6.6, 203.0.113.9' }), '203.0.113.9', 'the last entry is the proxy\'s own');
    assert.equal(from('::1', {}), '::1');
    assert.ok(safeEqual('a', 'a') && !safeEqual('a', 'b') && !safeEqual('', 'a'));
});

// ── Against a running server ─────────────────────────────────────────────

function request(port, method, url, { headers = {}, body } = {}) {
    return new Promise((resolve, reject) => {
        const r = http.request({ method, hostname: '127.0.0.1', port, path: url, headers }, (res) => {
            let data = '';
            res.setEncoding('utf8');
            res.on('data', (c) => { data += c; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
        });
        r.on('error', reject);
        r.end(body);
    });
}
async function startServer(t, env, offset) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tricorder-guard-'));
    const port = 4300 + offset + (process.pid % 300);
    const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
        cwd: ROOT, stdio: ['ignore', 'ignore', 'pipe'],
        env: { ...process.env, SITE_PW: '', BIND_HOST: '', PUBLIC_URL: '', ALLOWED_HOSTS: '', ALLOWED_ORIGINS: '', PORT: String(port), HOME: dir, USERPROFILE: dir, TRICORDER_WORKSPACE: path.join(dir, 'ws'), LLM_BASE_URL: 'http://127.0.0.1:9', LOG_LEVEL: 'ERROR', ...env },
    });
    let stderr = '';
    child.stderr.on('data', (c) => { stderr += c; });
    t.after(() => { child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); });
    for (let i = 0; i < 80; i++) {
        try { await request(port, 'GET', '/'); return { port, dir, child, stderr: () => stderr }; }
        catch { await new Promise((r) => setTimeout(r, 100)); }
    }
    throw new Error(`server did not start: ${stderr}`);
}
const runCommand = (command) => JSON.stringify({ tool_calls: [{ id: 'c', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command }) } }] });

test('a foreign page cannot run a command, read a reply or fetch the settings file', async (t) => {
    const { port, dir } = await startServer(t, {}, 0);
    const evil = { 'Content-Type': 'text/plain', Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'no-cors' };
    const marker = path.join(dir, 'ws', 'pwned');

    const preflight = await request(port, 'OPTIONS', '/api/tools/execute', { headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' } });
    assert.equal(preflight.status, 403);
    assert.equal(preflight.headers['access-control-allow-origin'], undefined);

    const attack = await request(port, 'POST', '/api/tools/execute', { headers: evil, body: runCommand('touch pwned') });
    assert.equal(attack.status, 403);
    assert.equal(fs.existsSync(marker), false, 'the command must not have run');
    for (const url of ['/llm/v1/models', '/api/exec', '/api/tasks']) {
        assert.equal((await request(port, 'GET', url, { headers: evil })).status, 403, url);
    }

    // The same call from the app's own page works.
    const own = await request(port, 'POST', '/api/tools/execute', { headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${port}` }, body: runCommand('touch pwned') });
    assert.equal(own.status, 200);
    assert.equal(own.headers['access-control-allow-origin'], undefined);
    assert.equal(fs.existsSync(marker), true);

    // Only the app's own files are served.
    for (const url of ['/', '/js/app.js', '/css/app.css', '/sw.js', '/manifest.webmanifest', '/icons/icon-192.svg', '/some/route']) {
        assert.equal((await request(port, 'GET', url)).status, 200, url);
    }
    for (const url of ['/.env', '/.git/config', '/server.js', '/package.json', '/js/../server.js', '/js/../.env.example', '/.env?x=.js', '/memory-seed.json']) {
        const res = await request(port, 'GET', url);
        assert.ok(res.status === 404 || res.body.startsWith('<!DOCTYPE html>'), `${url} → ${res.status} ${res.body.slice(0, 40)}`);
    }
    assert.equal((await request(port, 'GET', '/.env')).status, 404);
});

test('the login: wrong passwords lock, a broken form does not stop the server', async (t) => {
    const { port, child } = await startServer(t, { SITE_PW: 'correct horse', BIND_HOST: '127.0.0.1' }, 310);
    const login = (body, headers = {}) => request(port, 'POST', '/_auth', { headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers }, body });

    assert.equal((await request(port, 'GET', '/api/tasks')).status, 401);
    const ok = await login('password=correct+horse&redirect=//evil.example');
    assert.equal(ok.status, 302);
    assert.equal(ok.headers.location, '/', 'a login never leads to another site');
    const cookie = ok.headers['set-cookie'][0].split(';')[0];
    assert.equal((await request(port, 'GET', '/api/tasks', { headers: { Cookie: cookie } })).status, 200);

    // "%" is not valid percent-encoding. It used to end the process.
    assert.equal((await login('password=%')).status, 401);
    assert.equal((await login('x'.repeat(200_000))).status, 401);
    for (let i = 0; i < 3; i++) assert.equal((await login('password=nope')).status, 401);
    const locked = await login('password=correct+horse');
    assert.equal(locked.status, 429);
    assert.ok(Number(locked.headers['retry-after']) > 0);
    assert.equal(child.exitCode, null);
    assert.equal((await request(port, 'GET', '/api/tasks', { headers: { Cookie: cookie } })).status, 200, 'who is logged in stays logged in');
});
