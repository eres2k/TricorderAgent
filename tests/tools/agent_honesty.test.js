'use strict';

// Guards the two degenerate-turn breakers added after the observed
// "Watch-Auftrag" failure (js/llm.js):
//   • the no-op success-loop guard — an identical call returning identical
//     output is answered from cache with a stop notice from the third run
//     on (the observed turn burned 12 of 15 rounds on run_command
//     "echo ok" while the task tools it wanted sat unused),
//   • the unbacked action-claim detector — a reply claiming a COMPLETED
//     side-effecting action (task created, mail sent) in a turn where no
//     successful matching tool call ran.
// Loads the REAL js/llm.js in a sandbox with browser-global stubs.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const JS_DIR = path.join(__dirname, '..', '..', 'js');

function loadTricorderLLM() {
    const read = (f) => fs.readFileSync(path.join(JS_DIR, f), 'utf8');
    // Same load order as index.html: registry, category files, tool index, llm.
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
        dispatchEvent() {},
        addEventListener() {},
        TricorderToolIndex: null,
    };
    const noFetch = async () => ({
        ok: false, status: 503,
        headers: { get: () => '' },
        json: async () => ({}),
        text: async () => '',
    });
    const localStorageStub = { getItem: () => null, setItem() {}, removeItem() {} };
    const factory = new Function(
        'window', 'localStorage', 'fetch', 'navigator', 'document', 'module',
        bundle
    );
    return factory(windowStub, localStorageStub, noFetch, { userAgent: 'node-test' }, {}, undefined);
}

const LLM = loadTricorderLLM();
const A = LLM._agentLoop;

// --- No-op success-loop guard ---

const echoCall = (id, cmd) => ({
    id, function: { name: 'run_command', arguments: JSON.stringify({ command: cmd }) },
});

test('no-op guard: identical call + identical output blocks from the third run on', () => {
    const cache = new Map();
    const tc = echoCall('t1', 'echo ok');
    assert.strictEqual(A.noopLoopNotice(cache, tc), null, 'first call runs');
    A.recordSuccessRepeat(cache, tc, 'ok');
    assert.strictEqual(A.noopLoopNotice(cache, tc), null, 'second call runs — a legit state re-read');
    A.recordSuccessRepeat(cache, tc, 'ok');
    const notice = A.noopLoopNotice(cache, tc);
    assert.match(notice, /NO-OP LOOP/);
    assert.match(notice, /run_command/);
    assert.match(notice, /ok/, 'cached output is included');
});

test('no-op guard: changed output resets the counter (genuine polling never blocked)', () => {
    const cache = new Map();
    const tc = echoCall('t2', 'git status');
    A.recordSuccessRepeat(cache, tc, 'dirty: 2 files');
    A.recordSuccessRepeat(cache, tc, 'dirty: 1 file');   // state moved
    assert.strictEqual(A.noopLoopNotice(cache, tc), null);
    A.recordSuccessRepeat(cache, tc, 'clean');           // moved again
    assert.strictEqual(A.noopLoopNotice(cache, tc), null);
});

test('no-op guard: different arguments are tracked independently', () => {
    const cache = new Map();
    A.recordSuccessRepeat(cache, echoCall('a', 'echo ok'), 'ok');
    A.recordSuccessRepeat(cache, echoCall('b', 'echo ok'), 'ok');
    assert.strictEqual(A.noopLoopNotice(cache, echoCall('c', 'echo done')), null,
        'a different command is not the same no-op');
});

// --- Unbacked action-claim detector ---

const claims = (text, events) => LLM.findUnbackedActionClaims(text, events || []);

test('claims: the observed German watch-task claim is flagged without a create_task run', () => {
    const flagged = claims('Ich hab einen Watch-Auftrag eingerichtet. Er prüft alle 2 Stunden.');
    assert.strictEqual(flagged.length, 1);
    assert.ok(flagged[0].tools.includes('create_task'));
});

test('claims: a successful create_task this turn backs the claim', () => {
    const flagged = claims('Ich hab einen Watch-Auftrag eingerichtet.',
        [{ name: 'create_task', ok: true, error: null }]);
    assert.deepStrictEqual(flagged, []);
});

test('claims: a FAILED create_task does not back the claim', () => {
    const flagged = claims('I created the task as requested.',
        [{ name: 'create_task', ok: false, error: 'boom' }]);
    assert.strictEqual(flagged.length, 1);
});

test('claims: the honest correction is not re-flagged (negation)', () => {
    assert.deepStrictEqual(claims('Der Task wurde nicht angelegt — das war mein Fehler.'), []);
    assert.deepStrictEqual(claims("I haven't created the task yet."), []);
});

test('claims: questions and future intent are not claims', () => {
    assert.deepStrictEqual(claims('Soll ich einen Watch-Task einrichten?'), []);
    assert.deepStrictEqual(claims('I will set up a task for that if you want.'), []);
});

test('claims: English task claim and email claim are detected per family', () => {
    const flagged = claims('Done. I scheduled a reminder for 8am and sent the email to Anna.');
    const families = flagged.map(f => f.tools[0]).sort();
    assert.deepStrictEqual(families, ['create_task', 'send_email']);
});

test('claims: sent email backed by send_email passes', () => {
    assert.deepStrictEqual(
        claims('I sent the email to Anna.', [{ name: 'send_email', ok: true, error: null }]),
        []);
});

test('claims: plain prose without action verbs is untouched', () => {
    assert.deepStrictEqual(claims('The task list shows three entries; the watch concept is described in the README.'), []);
});

// --- Locally answered tool_search: chip events + repeat cache ---
// The observed symptom: tool_search chips sat on "waiting…" for the whole
// turn because the local interception path emitted no tool_progress events
// — reading exactly like a search that returned nothing.

const searchCall = (id, query) => ({
    id, function: { name: 'tool_search', arguments: JSON.stringify({ query }) },
});

test('local tool_search resolves its chip: start + done events with output size', async () => {
    const events = [];
    const results = await LLM._agentLoop.executeToolCallsGuarded(
        [searchCall('s1', 'archive')], (e) => events.push(e), new Map());
    assert.strictEqual(results.length, 1);
    assert.match(results[0].content, /archive_tool/, 'search itself works');
    const progress = events.filter(e => e.phase === 'tool_progress' && e.tool_call_id === 's1');
    assert.deepStrictEqual(progress.map(e => e.kind), ['start', 'done']);
    assert.ok(progress[1].outputBytes > 0, 'done event carries the result size');
});

test('an identical tool_search re-run is answered from cache with a stop notice', async () => {
    const cache = new Map();
    const events = [];
    await LLM._agentLoop.executeToolCallsGuarded(
        [searchCall('s2', 'archive')], (e) => events.push(e), cache);
    const second = await LLM._agentLoop.executeToolCallsGuarded(
        [searchCall('s3', 'archive')], (e) => events.push(e), cache);
    assert.match(second[0].content, /REPEAT CALL/, 'replayed, not re-executed');
    assert.match(second[0].content, /archive_tool/, 'cached result still included');
    const replayDone = events.find(e => e.tool_call_id === 's3' && e.kind === 'done');
    assert.ok(replayDone, 'replayed call resolves its chip too');
});
