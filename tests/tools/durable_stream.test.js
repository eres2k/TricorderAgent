'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { createDurableManager } = require('../../server/durable-stream');

// In-memory persistence so tests never touch disk.
function memStore() {
    const m = new Map();
    return {
        save: (id, o) => m.set(id, JSON.parse(JSON.stringify(o))),
        load: (id) => (m.has(id) ? JSON.parse(JSON.stringify(m.get(id))) : null),
        remove: (id) => m.delete(id),
        list: () => [...m.keys()],
        _m: m,
    };
}

// A backend whose onData/onDone/onError the test drives by hand. Resolves
// `ready` once start() has invoked it (start() calls the backend on a microtask).
function manualBackend() {
    let calls = 0;
    let resolveReady;
    let ready = new Promise((r) => { resolveReady = r; });
    const api = {};
    const backend = (routing, body, cbs) => {
        calls++;
        api.routing = routing; api.body = body; api.cbs = cbs; api.signal = cbs.signal;
        resolveReady();
    };
    return { backend, get ready() { return ready; }, api, get calls() { return calls; }, reset() { ready = new Promise((r) => { resolveReady = r; }); } };
}

const delta = (s, finish) => JSON.stringify({ choices: [{ delta: { content: s }, finish_reason: finish || null }] });
const mgrOpts = (extra) => Object.assign({ store: memStore(), idleMs: 1e9, evictTtlMs: 1e9, checkpointEvery: 1 }, extra);

test('streams, accumulates text, and finalizes completed', async () => {
    const mb = manualBackend();
    const mgr = createDurableManager(mgrOpts({ backend: mb.backend }));
    const s = mgr.start({ generationId: 'g1', chatId: 'c1', routing: {}, body: { messages: [] } });
    await mb.ready;

    const frames = [];
    s.subscribe(-1, (f) => frames.push(f));
    mb.api.cbs.onData(delta('Hel'));
    mb.api.cbs.onData(delta('lo'));
    mb.api.cbs.onDone();

    assert.strictEqual(s.text, 'Hello');
    assert.strictEqual(s.status, 'completed');
    assert.strictEqual(frames.filter((f) => f.type === 'data').length, 2);
    const end = frames.find((f) => f.type === 'end');
    assert.ok(end && end.data.status === 'completed');
    // seq is monotonic & contiguous: 0,1 for data, 2 for end.
    assert.deepStrictEqual(frames.map((f) => f.seq), [0, 1, 2]);
});

test('late subscriber replays the full buffer (cursor = -1)', async () => {
    const mb = manualBackend();
    const mgr = createDurableManager(mgrOpts({ backend: mb.backend }));
    const s = mgr.start({ generationId: 'g2', routing: {}, body: { messages: [] } });
    await mb.ready;
    mb.api.cbs.onData(delta('a'));
    mb.api.cbs.onData(delta('b'));

    const got = [];
    s.subscribe(-1, (f) => got.push(f));
    assert.deepStrictEqual(got.map((f) => f.data), [delta('a'), delta('b')]);
});

test('cursor resume delivers only frames after the cursor — no dup, no drop', async () => {
    const mb = manualBackend();
    const mgr = createDurableManager(mgrOpts({ backend: mb.backend }));
    const s = mgr.start({ generationId: 'g3', routing: {}, body: { messages: [] } });
    await mb.ready;
    mb.api.cbs.onData(delta('x')); // seq 0
    mb.api.cbs.onData(delta('y')); // seq 1
    mb.api.cbs.onData(delta('z')); // seq 2

    const got = [];
    s.subscribe(1, (f) => got.push(f));   // client already applied up to seq 1
    assert.deepStrictEqual(got.map((f) => f.seq), [2]);
});

test('finish/attach race: subscribing AFTER completion still replays the end frame', async () => {
    const mb = manualBackend();
    const mgr = createDurableManager(mgrOpts({ backend: mb.backend }));
    const s = mgr.start({ generationId: 'g4', routing: {}, body: { messages: [] } });
    await mb.ready;
    mb.api.cbs.onData(delta('done'));
    mb.api.cbs.onDone();                   // terminal happened first

    const late = [];
    s.subscribe(-1, (f) => late.push(f));  // ...client attaches a millisecond later
    assert.strictEqual(late.filter((f) => f.type === 'data').length, 1);
    assert.ok(late.some((f) => f.type === 'end' && f.data.status === 'completed'));
});

test('a live subscriber receives the terminal end frame', async () => {
    const mb = manualBackend();
    const mgr = createDurableManager(mgrOpts({ backend: mb.backend }));
    const s = mgr.start({ generationId: 'g5', routing: {}, body: { messages: [] } });
    await mb.ready;
    const seen = [];
    s.subscribe(-1, (f) => seen.push(f.type));
    mb.api.cbs.onData(delta('hi'));
    mb.api.cbs.onDone();
    assert.deepStrictEqual(seen, ['data', 'end']);
});

test('start is idempotent by generationId (no second upstream call)', async () => {
    const mb = manualBackend();
    const mgr = createDurableManager(mgrOpts({ backend: mb.backend }));
    const a = mgr.start({ generationId: 'dup', routing: {}, body: { messages: [] } });
    const b = mgr.start({ generationId: 'dup', routing: {}, body: { messages: [] } });
    await mb.ready;
    assert.strictEqual(a, b);
    assert.strictEqual(mb.calls, 1);
});

test('cancel aborts upstream and finalizes cancelled', async () => {
    const mb = manualBackend();
    const mgr = createDurableManager(mgrOpts({ backend: mb.backend }));
    const s = mgr.start({ generationId: 'gc', routing: {}, body: { messages: [] } });
    await mb.ready;
    const seen = [];
    s.subscribe(-1, (f) => seen.push(f));
    mb.api.cbs.onData(delta('partial'));

    const ok = mgr.cancel('gc');
    assert.strictEqual(ok, true);
    assert.strictEqual(s.status, 'cancelled');
    assert.strictEqual(mb.api.signal.aborted, true);
    assert.ok(seen.some((f) => f.type === 'end' && f.data.status === 'cancelled'));
});

test('error after terminal is ignored (compare-and-set finalize)', async () => {
    const mb = manualBackend();
    const mgr = createDurableManager(mgrOpts({ backend: mb.backend }));
    const s = mgr.start({ generationId: 'ge', routing: {}, body: { messages: [] } });
    await mb.ready;
    mb.api.cbs.onDone();                 // completed
    mb.api.cbs.onError(new Error('upstream closed late'));   // must NOT flip to error
    assert.strictEqual(s.status, 'completed');
});

test('getState reflects the persisted floor after completion', async () => {
    const mb = manualBackend();
    const store = memStore();
    const mgr = createDurableManager(mgrOpts({ backend: mb.backend, store }));
    const s = mgr.start({ generationId: 'gs', chatId: 'cs', routing: {}, body: { messages: [] } });
    await mb.ready;
    mb.api.cbs.onData(delta('saved text'));
    mb.api.cbs.onDone();

    const state = mgr.getState('gs');
    assert.strictEqual(state.status, 'completed');
    assert.strictEqual(state.text, 'saved text');
    assert.ok(store.load('gs'), 'floor persisted to store');
});

test('recoverInterrupted flips crashed mid-stream sessions to interrupted', () => {
    const store = memStore();
    store.save('crashed', { generationId: 'crashed', status: 'streaming', seq: 5, text: 'half a thought' });
    store.save('finished', { generationId: 'finished', status: 'completed', seq: 9, text: 'all done' });
    const mgr = createDurableManager(mgrOpts({ backend: manualBackend().backend, store }));

    const n = mgr.recoverInterrupted();
    assert.strictEqual(n, 1);
    assert.strictEqual(store.load('crashed').status, 'interrupted');
    assert.strictEqual(store.load('finished').status, 'completed');   // untouched
});

test('idle watchdog finalizes a stalled stream as error', async () => {
    const mb = manualBackend();
    const mgr = createDurableManager(mgrOpts({ backend: mb.backend, idleMs: 30 }));
    const s = mgr.start({ generationId: 'gi', routing: {}, body: { messages: [] } });
    await mb.ready;
    mb.api.cbs.onData(delta('tok'));     // arms the watchdog
    await new Promise((r) => setTimeout(r, 80));
    assert.strictEqual(s.status, 'error');
    assert.strictEqual(s.abort.signal.aborted, true);
});

// --- The thinking channel -------------------------------------------------
// A reasoning model streams its scratchpad on `reasoning_content` (or
// `reasoning` / `thinking`) and its answer on `content`. Only `content` used to
// be accumulated, so a generation that dropped while still reasoning persisted
// an EMPTY floor: the resume path (js/chat-stream.js — `if (state.text)`) then
// restored nothing and the operator got a blank message back. The floor now
// keeps both, apart, because the visible answer must not gain the scratchpad.
const think = (s, field = 'reasoning_content') =>
    JSON.stringify({ choices: [{ delta: { [field]: s }, finish_reason: null }] });

test('the floor keeps reasoning, separately from the answer', async () => {
    const mb = manualBackend();
    const store = memStore();
    const mgr = createDurableManager(mgrOpts({ backend: mb.backend, store }));
    mgr.start({ generationId: 'gr1', chatId: 'cr1', routing: {}, body: { messages: [] } });
    await mb.ready;

    mb.api.cbs.onData(think('weighing the options'));
    mb.api.cbs.onData(think(' and a bit more', 'reasoning'));
    mb.api.cbs.onData(think(' and more still', 'thinking'));
    mb.api.cbs.onData(delta('The answer.', 'stop'));
    mb.api.cbs.onDone();

    const st = mgr.getState('gr1');
    assert.strictEqual(st.text, 'The answer.', 'the answer channel is untouched');
    assert.strictEqual(st.reasoning, 'weighing the options and a bit more and more still',
        'all three spellings of the thinking channel are kept');
});

test('a generation that only ever reasoned still persists something', async () => {
    const mb = manualBackend();
    const store = memStore();
    const mgr = createDurableManager(mgrOpts({ backend: mb.backend, store }));
    mgr.start({ generationId: 'gr2', chatId: 'cr2', routing: {}, body: { messages: [] } });
    await mb.ready;

    // 8000 tokens of thinking and no answer — exactly the shape that came back
    // with text:"" from a real run finishing on finish_reason:length.
    mb.api.cbs.onData(think('still thinking…'));
    mb.api.cbs.onDone({ finishReason: 'length' });

    const live = mgr.getState('gr2');
    assert.strictEqual(live.text, '', 'no answer was produced, so the answer floor is empty');
    assert.strictEqual(live.reasoning, 'still thinking…', 'but the work is not thrown away');

    // And it survives the round trip to disk, which is the whole point of a floor.
    mgr._sessions.delete('gr2');
    const fromDisk = mgr.getState('gr2');
    assert.strictEqual(fromDisk.reasoning, 'still thinking…', 'persisted, not just in RAM');
});
