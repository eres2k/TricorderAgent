'use strict';

// Guards the "broken stub" path: what happens when a reply hits its output
// token ceiling while a write_file call is still being emitted.
//
// The failure this replaces was silent and looked like success. A cut-off
// tool call arrives with an unparseable arguments blob, and the server's
// salvage heuristic (written for a COMPLETE call whose content broke the JSON
// escaping) could not tell the two apart: the leading "path" survives a
// truncation intact, and half an HTML file still contains plenty of quotes for
// the content grab to end on. So the fragment was written to disk, reported
// `ok: true`, and — being over the soft size threshold — came back with a
// notice claiming it had been "written in full" and advising chunked writes
// next time. The operator saw a file ending mid-tag and a model announcing it
// would switch to chunk writing.
//
// Three things have to hold now:
//   - an unterminated arguments blob is REFUSED, not salvaged (server.js),
//   - a complete-but-badly-escaped one is still salvaged (the original bug
//     that recovery exists for — regenerate-the-whole-file retry loops),
//   - the client stops hiding finish_reason "length" behind "tool_calls", so
//     the agent loop can tell the model why its call never ran.
//
// server.js is a single large file with no exports, so each function under
// test is sliced out by brace matching and evaluated (same trick as
// chat_push.test.js). js/llm.js is loaded whole in a sandbox with browser
// stubs (same trick as effort_tiers.test.js).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
// The server sources: the entry file plus every server/ domain module —
// functions under test are sliced out of whichever file they live in.
const SERVER_SRC = [path.join(ROOT, 'server.js')]
    .concat(fs.readdirSync(path.join(ROOT, 'server'))
        .filter(f => f.endsWith('.js'))
        .map(f => path.join(ROOT, 'server', f)))
    .map(f => fs.readFileSync(f, 'utf8'))
    .join('\n');
const JS_DIR = path.join(ROOT, 'js');

// Slice a top-level `function NAME(...) {...}` out of the source. Brace
// counting (chat_push.test.js) cannot be used here: these functions carry
// braces inside string and regex literals — '}' and /\}$/ are the very things
// under test — and a naive counter closes the body on the first one it sees.
// Top-level declarations start at column 0, so their closing brace is the next
// line that is exactly "}".
function extractFunction(src, name) {
    const lines = src.split('\n');
    const start = lines.findIndex(l => l.startsWith(`function ${name}(`)
        || l.startsWith(`async function ${name}(`));
    assert.notStrictEqual(start, -1, `function ${name} not found in server.js`);
    const end = lines.indexOf('}', start);
    assert.notStrictEqual(end, -1, `no top-level close found for ${name}`);
    return lines.slice(start, end + 1).join('\n');
}

function compile(name, deps = {}) {
    const body = extractFunction(SERVER_SRC, name);
    // The server split moved cross-domain references to module-alias form
    // ($log.log, $tasks.computeNextRun, ...). Bridge each alias object to the
    // SAME injected dependency the test already provides under the bare name,
    // so the extraction-based tests keep exercising the real source.
    const aliasProps = {};
    for (const m of body.matchAll(/\$([a-z]+)\.([A-Za-z_$][\w$]*)/g)) {
        (aliasProps['$' + m[1]] = aliasProps['$' + m[1]] || new Set()).add(m[2]);
    }
    const aliasObjs = {};
    for (const [alias, props] of Object.entries(aliasProps)) {
        aliasObjs[alias] = {};
        for (const prop of props) {
            if (Object.prototype.hasOwnProperty.call(deps, prop)) {
                aliasObjs[alias][prop] = deps[prop];
                continue;
            }
            // An accessor (getFoo) whose VALUE the test stubs as `foo`: serve a getter.
            const valueName = prop.replace(/^(get|is)([A-Z])/, (_, __, c) => c.toLowerCase());
            if (valueName !== prop && Object.prototype.hasOwnProperty.call(deps, valueName)) {
                aliasObjs[alias][prop] = () => deps[valueName];
                continue;
            }
            aliasObjs[alias][prop] = (...args) => { throw new Error(`${alias}.${prop} not stubbed for ${name}`); };
        }
    }
    const names = [...Object.keys(deps), ...Object.keys(aliasObjs)];
    const values = [...Object.keys(deps).map(n => deps[n]), ...Object.values(aliasObjs)];
    const factory = new Function(...names, `${body}; return ${name};`);
    return factory(...values);
}

const argsBlobTerminated = compile('argsBlobTerminated');
const recoverToolArgs = compile('recoverToolArgs');

const HTML = '<!doctype html>\n<html><body><div class="card">hi</div></body></html>';

test('a closed arguments object reads as terminated, however mangled its content', () => {
    assert.ok(argsBlobTerminated(JSON.stringify({ path: '/w/i.html', content: HTML })));
    assert.ok(argsBlobTerminated(JSON.stringify({ path: '/w/i.html', content: HTML, append: true })),
        'a trailing scalar field after the string value still counts as closed');
    // The case recovery exists for: raw newlines and bare quotes inside the
    // content break JSON.parse, but the model DID finish the call.
    assert.ok(argsBlobTerminated('{"path":"/w/i.html","content":"<div class="card">\nhi\n</div>"}'),
        'broken escaping is not truncation');
});

test('an arguments blob cut off mid-content reads as unterminated', () => {
    assert.ok(!argsBlobTerminated('{"path":"/w/i.html","content":"<!doctype html>\\n<html><body><div class='),
        'the token ceiling landed inside the content value');
    assert.ok(!argsBlobTerminated('{"path":"/w/i.html","content":"<!doctype html>\\n<p>done</p>"'),
        'value closed but the object never was');
    assert.ok(!argsBlobTerminated('{"path":"/w/i.html","con'), 'cut before the content key');
});

test('a truncated write is not salvaged into a stub on disk', () => {
    // recoverToolArgs on its own WOULD hand back a usable-looking fragment —
    // that is exactly why the caller checks termination first.
    const cut = '{"path":"/w/i.html","content":"<!doctype html>\\n<html><body><div class="card';
    const salvaged = recoverToolArgs('write_file', cut);
    assert.ok(salvaged && salvaged.path === '/w/i.html',
        'the fragment looks recoverable, which is the trap');
    assert.ok(!argsBlobTerminated(cut),
        'so termination is what must gate it, not recoverability');
});

test('a complete call with broken escaping is still recovered', () => {
    // The regression guard: refusing these too would restore the original
    // failure — the model regenerating the whole file on every retry.
    const mangled = '{"path":"/w/i.html","content":"<div class="card">\nhi\n</div>"}';
    const args = recoverToolArgs('write_file', mangled);
    assert.ok(args, 'a closed-but-mangled write_file is recoverable');
    assert.strictEqual(args.path, '/w/i.html');
    assert.match(args.content, /<div class="card">/);
    assert.ok(!('append' in args), 'no append field means a plain overwrite');
});

test('append survives recovery, so a chunk continuation is not turned into an overwrite', () => {
    const mangled = '{"path":"/w/i.html","content":"<p>chunk "two"</p>","append":true}';
    const args = recoverToolArgs('write_file', mangled);
    assert.ok(args && args.append === true);
    assert.ok(!/append/.test(args.content), 'the append field is not swallowed into the content');
});

test('the size notice reports what reached disk instead of claiming completeness', () => {
    // The guard sees the content it was handed, not whether the model finished
    // generating it — "written in full" was a claim it could not make, and it
    // was attached to the very fragments this suite is about.
    const chunkSizeNotice = compile('chunkSizeNotice', {
        WRITE_FILE_MAX_CHARS: 100,
        WRITE_FILE_HARD_MAX_CHARS: 1000,
    });
    assert.strictEqual(chunkSizeNotice('write_file', 'content', 'x'.repeat(50)), null,
        'a small write gets no notice at all');
    const notice = chunkSizeNotice('write_file', 'content', 'x'.repeat(200));
    assert.ok(!/in full/i.test(notice), 'no completeness claim');
    assert.match(notice, /200 chars/, 'says how much was written');
    assert.match(notice, /append:true/, 'still steers toward chunked delivery');
    assert.throws(() => chunkSizeNotice('write_file', 'content', 'x'.repeat(2000)),
        /Nothing was written/, 'the hard cap still rejects outright');
});

// --- client side -----------------------------------------------------------

function loadTricorderLLM(fetchImpl) {
    const read = (f) => fs.readFileSync(path.join(JS_DIR, f), 'utf8');
    let bundle = read(path.join('llm-tools', 'registry.js'));
    for (const f of fs.readdirSync(path.join(JS_DIR, 'llm-tools')).sort()) {
        if (!f.endsWith('.js') || f === 'registry.js' || f === 'tool-index.js') continue;
        bundle += '\n' + read(path.join('llm-tools', f));
    }
    bundle += '\n' + read(path.join('llm-tools', 'tool-index.js'));
    bundle += '\n' + read('llm.js');
    bundle += '\nreturn TricorderLLM;';
    const windowStub = {
        location: { origin: 'http://127.0.0.1:5173' },
        dispatchEvent() {}, addEventListener() {}, TricorderToolIndex: null,
    };
    const localStorageStub = { getItem: () => null, setItem() {}, removeItem() {} };
    const factory = new Function(
        'window', 'localStorage', 'fetch', 'navigator', 'document', 'module', bundle);
    return factory(windowStub, localStorageStub, fetchImpl, { userAgent: 'node-test' }, {}, undefined);
}

// Minimal SSE response: one chunk carrying every event, then [DONE].
function sseResponse(events) {
    const payload = events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n';
    const bytes = new TextEncoder().encode(payload);
    let sent = false;
    return {
        ok: true, status: 200,
        headers: { get: () => 'text/event-stream' },
        body: {
            getReader: () => ({
                read: async () => (sent ? { done: true } : (sent = true, { done: false, value: bytes })),
                cancel() {}, releaseLock() {},
            }),
        },
    };
}

const CUT_ARGS = '{"path":"/w/index.html","content":"<!doctype html>\\n<html><body><div class=';

test('a round cut off at the token ceiling tells the model, instead of passing for a finished call', async () => {
    const chatBodies = [];
    let round = 0;
    const fetchStub = async (url, opts) => {
        const u = String(url);
        if (u.includes('/v1/chat/completions')) {
            chatBodies.push(JSON.parse(opts.body));
            round++;
            if (round === 1) {
                // The model starts a write_file and runs out of budget inside
                // the content value — the call arrives as a fragment.
                return sseResponse([
                    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'write_file', arguments: CUT_ARGS } }] } }] },
                    { choices: [{ delta: {}, finish_reason: 'length' }] },
                ]);
            }
            return sseResponse([
                { choices: [{ delta: { content: 'Resuming in chunks.' } }] },
                { choices: [{ delta: {}, finish_reason: 'stop' }] },
            ]);
        }
        if (u.includes('/api/tools/execute-stream')) {
            // Force the fallback to the blocking endpoint below.
            return new Response('', { headers: { 'Content-Type': 'text/event-stream', 'X-Tricorder-Tool-Replay': JSON.parse(opts.body).execution_id } });
        }
        if (u.includes('/api/tools/execute')) {
            const calls = JSON.parse(opts.body).tool_calls;
            return {
                ok: true, status: 200,
                headers: { get: () => 'application/json' },
                json: async () => ({
                    results: calls.map(tc => ({
                        tool_call_id: tc.id,
                        // What the server now returns for an unterminated blob.
                        output: JSON.stringify({ error: 'write_file arguments were cut off mid-call (…) — the reply hit its output token limit before the call finished. NOTHING was written.' }),
                    })),
                }),
                text: async () => '',
            };
        }
        return { ok: false, status: 503, headers: { get: () => '' }, json: async () => ({}), text: async () => '' };
    };

    const LLM = loadTricorderLLM(fetchStub);
    LLM.saveSettings({ model: 'qwen3.8-30b-a3b', effort: 'medium', internetAccess: true, confirmCodeChanges: false });
    const reply = await LLM.sendStream('build me a page', null, () => {}, () => {});

    assert.strictEqual(reply.trim(), 'Resuming in chunks.');
    assert.strictEqual(chatBodies.length, 2, 'the turn continued into a second round');

    const nudges = chatBodies[1].messages
        .filter(m => typeof m.content === 'string' && m.content.startsWith('[System:'))
        .map(m => m.content);
    const cutNotice = nudges.find(n => n.includes('CUT OFF'));
    assert.ok(cutNotice, `the second round must carry the truncation notice, got: ${nudges.join(' | ')}`);
    assert.match(cutNotice, /write_file/, 'names the call that was cut');
    assert.match(cutNotice, /nothing it was writing reached disk/i, 'contradicts the "it worked" reading');
    assert.match(cutNotice, /append:true/, 'points at the delivery shape that survives a ceiling');
});

test('a round that ends normally carries no truncation notice', async () => {
    const chatBodies = [];
    let round = 0;
    const fetchStub = async (url, opts) => {
        const u = String(url);
        if (u.includes('/v1/chat/completions')) {
            chatBodies.push(JSON.parse(opts.body));
            round++;
            if (round === 1) {
                return sseResponse([
                    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: '/w/index.html', content: HTML }) } }] } }] },
                    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
                ]);
            }
            return sseResponse([
                { choices: [{ delta: { content: 'Done.' } }] },
                { choices: [{ delta: {}, finish_reason: 'stop' }] },
            ]);
        }
        if (u.includes('/api/tools/execute-stream')) {
            return new Response('', { headers: { 'Content-Type': 'text/event-stream', 'X-Tricorder-Tool-Replay': JSON.parse(opts.body).execution_id } });
        }
        if (u.includes('/api/tools/execute')) {
            const calls = JSON.parse(opts.body).tool_calls;
            return {
                ok: true, status: 200,
                headers: { get: () => 'application/json' },
                json: async () => ({ results: calls.map(tc => ({ tool_call_id: tc.id, output: JSON.stringify({ ok: true, path: '/w/index.html' }) })) }),
                text: async () => '',
            };
        }
        return { ok: false, status: 503, headers: { get: () => '' }, json: async () => ({}), text: async () => '' };
    };

    const LLM = loadTricorderLLM(fetchStub);
    LLM.saveSettings({ model: 'qwen3.8-30b-a3b', effort: 'medium', internetAccess: true, confirmCodeChanges: false });
    await LLM.sendStream('build me a page', null, () => {}, () => {});
    assert.strictEqual(chatBodies.length, 2);
    const nudges = chatBodies[1].messages
        .filter(m => typeof m.content === 'string' && m.content.startsWith('[System:'))
        .map(m => m.content);
    assert.ok(!nudges.some(n => n.includes('CUT OFF')),
        `a complete round must not be reported as truncated, got: ${nudges.join(' | ')}`);
});
