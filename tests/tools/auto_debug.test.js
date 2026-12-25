'use strict';

// AUTO-DEBUG: the syntax_check server tool, and the client-side gate that
// decides when the agent loop runs it and how a failure is reported.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const registry = require('../../server/tools');
const lib = require('../../server/tools/_lib');

const PY = process.env.TRICORDER_PYTHON || (process.platform === 'win32' ? 'py' : 'python3');
const hasPython = (() => {
    try { return spawnSync(PY, ['--version'], { stdio: 'ignore' }).status === 0; } catch { return false; }
})();

let dir;
const ctx = { isPathAllowed: () => true };
const w = (name, text) => { const p = path.join(dir, name); fs.writeFileSync(p, text); return p; };

before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tricorder-syntax-')); });
after(() => {
    lib._killPyWorker();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('syntax_check: JavaScript, JSON and shell — ok and error with line numbers', async () => {
    const good = w('good.js', 'const a = 1;\nconsole.log(a);\n');
    const bad = w('bad.js', 'const a = 1;\nlet = ;\nconsole.log(a);\n');
    const goodJson = w('good.json', '{"a": [1, 2]}');
    const badJson = w('bad.json', '{\n  "a": 1,\n  "b": }\n');
    const goodSh = w('good.sh', 'for f in a b; do echo "$f"; done\n');
    const badSh = w('bad.sh', 'echo hi\nif [ 1 ]; then\necho x\n');
    const r = await registry.execute('syntax_check', { paths: [good, bad, goodJson, badJson, goodSh, badSh] }, ctx);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.checked, 6);
    assert.strictEqual(r.failed, 3);
    const by = Object.fromEntries(r.results.map(x => [path.basename(x.path), x]));
    assert.strictEqual(by['good.js'].ok, true);
    assert.strictEqual(by['bad.js'].ok, false);
    assert.strictEqual(by['bad.js'].line, 2, JSON.stringify(by['bad.js']));
    assert.match(by['bad.js'].error, /SyntaxError/);
    assert.strictEqual(by['good.json'].ok, true);
    assert.strictEqual(by['bad.json'].ok, false);
    assert.strictEqual(by['bad.json'].line, 3);
    assert.strictEqual(by['good.sh'].ok, true);
    assert.strictEqual(by['bad.sh'].ok, false);
    assert.ok(by['bad.sh'].error.length > 0);
});

test('syntax_check: Python via ast.parse (no __pycache__)', { skip: hasPython ? false : 'python not available' }, async () => {
    const good = w('good.py', 'def f(x):\n    return x * 2\n');
    const bad = w('bad.py', 'def f(x)\n    return x\n');
    const r = await registry.execute('syntax_check', { paths: [good, bad] }, ctx);
    assert.strictEqual(r.ok, false);
    const by = Object.fromEntries(r.results.map(x => [path.basename(x.path), x]));
    assert.strictEqual(by['good.py'].ok, true);
    assert.strictEqual(by['bad.py'].ok, false);
    assert.strictEqual(by['bad.py'].line, 1);
    assert.match(by['bad.py'].error, /SyntaxError/);
    assert.ok(!fs.existsSync(path.join(dir, '__pycache__')), 'parse check must not leave a __pycache__ behind');
});

test('syntax_check: inline HTML scripts are checked, line mapped to the HTML file', async () => {
    const good = w('good.html', '<!doctype html>\n<script src="x.js"></script>\n<script type="application/json">{not js}</script>\n<script>\nconst ok = 1;\n</script>\n');
    const bad = w('bad.html', '<html>\n<body>\n<script>\nlet a = 1;\nlet = ;\nconsole.log(a);\n</script>\n</body>\n');
    const unbalanced = w('cut.html', '<html><script>\nconst x = 1;\n');
    const r = await registry.execute('syntax_check', { paths: [good, bad, unbalanced] }, ctx);
    const by = Object.fromEntries(r.results.map(x => [path.basename(x.path), x]));
    assert.strictEqual(by['good.html'].ok, true, JSON.stringify(by['good.html']));
    assert.strictEqual(by['good.html'].scripts, 1, 'src= and JSON blocks are not JavaScript');
    assert.strictEqual(by['bad.html'].ok, false);
    assert.strictEqual(by['bad.html'].line, 5, JSON.stringify(by['bad.html']));
    assert.match(by['bad.html'].error, /inline <script> #1/);
    assert.strictEqual(by['cut.html'].ok, false);
    assert.match(by['cut.html'].error, /unbalanced <script>/);
});

test('syntax_check: unknown types are skipped, not failed; missing file is an error', async () => {
    const css = w('style.css', 'body { color: red');
    const r = await registry.execute('syntax_check', { paths: [css] }, ctx);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.checked, 0);
    assert.ok(r.results[0].skipped);
    // The registry turns tool errors into { error, code } payloads.
    const missing = await registry.execute('syntax_check', { paths: [path.join(dir, 'nope.js')] }, ctx);
    assert.match(String(missing.error), /Not found/);
    const noArgs = await registry.execute('syntax_check', {}, ctx);
    assert.match(String(noArgs.error), /paths is required/);
});

// --- client gate --------------------------------------------------------------

const JS_DIR = path.join(__dirname, '..', '..', 'js');
function loadTricorderLLM(savedSettings) {
    const read = (f) => fs.readFileSync(path.join(JS_DIR, f), 'utf8');
    let bundle = read(path.join('llm-tools', 'registry.js'));
    for (const f of fs.readdirSync(path.join(JS_DIR, 'llm-tools')).sort()) {
        if (!f.endsWith('.js') || f === 'registry.js' || f === 'tool-index.js') continue;
        bundle += '\n' + read(path.join('llm-tools', f));
    }
    bundle += '\n' + read(path.join('llm-tools', 'tool-index.js'));
    bundle += '\n' + read('llm.js');
    bundle += '\nreturn TricorderLLM;';
    const windowStub = { location: { origin: 'http://127.0.0.1:5173' }, dispatchEvent() {}, addEventListener() {}, TricorderToolIndex: null };
    const noFetch = async () => ({ ok: false, status: 503, headers: { get: () => '' }, json: async () => ({}), text: async () => '' });
    const localStorageStub = {
        getItem: (key) => (key === 'tricorder_llm_settings' && savedSettings) ? JSON.stringify(savedSettings) : null,
        setItem() {}, removeItem() {},
    };
    const factory = new Function('window', 'localStorage', 'fetch', 'navigator', 'document', 'module', bundle);
    return factory(windowStub, localStorageStub, noFetch, { userAgent: 'node-test' }, {}, undefined);
}
const S = (o) => ({ effortScheme: 2, internetAccess: true, ...o });

test('auto-debug needs the tool layer, and can be switched off', () => {
    assert.strictEqual(loadTricorderLLM(S())._agentLoop.autoDebugEnabled(), true);
    assert.strictEqual(loadTricorderLLM(S({ internetAccess: false }))._agentLoop.autoDebugEnabled(), false, 'needs the tool layer');
    assert.strictEqual(loadTricorderLLM(S({ autoDebug: false }))._agentLoop.autoDebugEnabled(), false, 'setting off');
});

test('the AUTO-DEBUG message lists each failing file with its line and asks for file_edit fixes', () => {
    const LLM = loadTricorderLLM(S());
    const report = LLM._agentLoop.parseAutoDebugResult(JSON.stringify({
        ok: false, checked: 2, failed: 1,
        results: [
            { path: '/w/code/app.js', lang: 'javascript', ok: false, line: 12, error: 'SyntaxError: Unexpected token }' },
            { path: '/w/code/index.html', lang: 'html', ok: true, scripts: 1 },
        ],
    }));
    assert.ok(report && report.ok === false);
    const msg = LLM._agentLoop.autoDebugMessage(report);
    assert.match(msg, /^\[System: AUTO-DEBUG/);
    assert.match(msg, /app\.js:12 — SyntaxError: Unexpected token \}/);
    assert.doesNotMatch(msg, /index\.html/, 'passing files are not listed');
    assert.match(msg, /file_edit/);
    // Garbage or non-JSON tool output never becomes a fake failure.
    assert.strictEqual(LLM._agentLoop.parseAutoDebugResult('Tool execution failed'), null);
    assert.strictEqual(LLM._agentLoop.parseAutoDebugResult('{"error":"boom"}'), null);
});
