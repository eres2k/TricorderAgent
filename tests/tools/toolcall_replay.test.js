'use strict';

// Guards sanitizeToolCallsForReplay (js/llm.js): the arguments string of a
// replayed tool call must always parse as JSON.
//
// The report this file exists for: against SGLang, the round AFTER a tool
// call failed with 400 "arguments must be valid JSON". The executor parses a
// model's sloppy arguments best-effort and the turn carries on — but the
// agent loop then replays the RAW streamed string in the next round's
// assistant message, and SGLang validates replayed tool_calls strictly
// where llama.cpp accepted anything. What has to hold:
//   - a valid arguments string passes through UNTOUCHED (same object),
//   - structured (non-string) arguments are serialized,
//   - an unparseable string is wrapped as {"_raw": …} — valid JSON that
//     still shows the model what it actually wrote.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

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

    const windowStub = {
        location: { origin: 'http://127.0.0.1:5173' },
        dispatchEvent() {}, addEventListener() {}, TricorderToolIndex: null,
    };
    const noFetch = async () => ({
        ok: false, status: 503, headers: { get: () => '' },
        json: async () => ({}), text: async () => '',
    });
    const localStorageStub = {
        getItem: (key) => (key === 'tricorder_llm_settings' && savedSettings)
            ? JSON.stringify(savedSettings) : null,
        setItem() {}, removeItem() {},
    };
    const factory = new Function(
        'window', 'localStorage', 'fetch', 'navigator', 'document', 'module', bundle);
    return factory(windowStub, localStorageStub, noFetch, { userAgent: 'node-test' }, {}, undefined);
}

const call = (args) => ({ id: 'c1', type: 'function', function: { name: 'read_file', arguments: args } });

test('valid arguments pass through untouched — same object, not a copy', () => {
    const llm = loadTricorderLLM(null);
    const tc = call('{"path":"a.txt"}');
    const [out] = llm._tiering.sanitizeToolCallsForReplay([tc]);
    assert.strictEqual(out, tc);
});

test('an unparseable arguments string is wrapped as valid JSON, raw text preserved', () => {
    const llm = loadTricorderLLM(null);
    const sloppy = "{'path': 'a.txt', trailing,,}";
    const [out] = llm._tiering.sanitizeToolCallsForReplay([call(sloppy)]);
    const parsed = JSON.parse(out.function.arguments); // must not throw
    assert.strictEqual(parsed._raw, sloppy);
    assert.strictEqual(out.function.name, 'read_file');
});

test('structured (non-string) arguments are serialized to a JSON string', () => {
    const llm = loadTricorderLLM(null);
    const [out] = llm._tiering.sanitizeToolCallsForReplay([call({ path: 'a.txt' })]);
    assert.strictEqual(out.function.arguments, '{"path":"a.txt"}');
    const [empty] = llm._tiering.sanitizeToolCallsForReplay([call(undefined)]);
    assert.strictEqual(empty.function.arguments, '{}');
});
