'use strict';

// Guards the clamp that fits max_tokens into the backend's real window
// (clampMaxTokens in js/llm.js).
//
// The report this file exists for: the SECOND message of a session against a
// 32768-token backend got a hard 400 — "Requested token count exceeds the
// model's maximum context length of 32768 tokens. You requested a total of
// 32938 tokens: 6688 tokens from the input messages and 26250 tokens for the
// completion." The clamp had estimated the prompt at chars/4 (~6000 tokens)
// and left 512 headroom; the backend's real tokenizer counted 6688. An
// over-committed request is a rejection, not a trim, so the clamp must
// estimate HIGH. What has to hold now:
//   - uncalibrated, the prompt estimate reads chars/3.5, not chars/4,
//   - once usage has taught the real-over-estimate ratio, the estimate is
//     scaled by it — but never by less than 1 (a shrinking ratio must not
//     widen the room),
//   - the output floor still wins over a window with no room left.
//
// The asserts are DELTAS between two clamp calls that differ by a known char
// count, so per-message framing overhead and the tool-schema estimate cancel
// out instead of being baked into brittle absolute numbers.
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

const WINDOW = 32768;
const msg = (chars) => [{ role: 'user', content: 'x'.repeat(chars) }];

test('uncalibrated, the clamp estimates the prompt at chars/3.5, not chars/4', () => {
    const llm = loadTricorderLLM({ contextWindow: WINDOW });
    const a = llm._tiering.clampMaxTokens(WINDOW, msg(14000));
    const b = llm._tiering.clampMaxTokens(WINDOW, msg(14000 + 7000));
    // 7000 more chars must cost 7000/3.5 = 2000 more prompt tokens. The old
    // /4 divisor would have cost only 1750 — the 250-token gap is the class
    // of underestimate that produced the 400.
    assert.ok(Math.abs((a - b) - 2000) <= 1, `delta ${a - b}, want ~2000`);
});

test('a learned ratio above 1 tightens the clamp', () => {
    const llm = loadTricorderLLM({ contextWindow: WINDOW });
    llm._tiering.setTokenEstimateRatio(1.5);
    const a = llm._tiering.clampMaxTokens(WINDOW, msg(14000));
    const b = llm._tiering.clampMaxTokens(WINDOW, msg(14000 + 8000));
    // raw delta 8000/4 = 2000, scaled by 1.5 → 3000.
    assert.ok(Math.abs((a - b) - 3000) <= 2, `delta ${a - b}, want ~3000`);
});

test('a learned ratio below 1 never widens the room past the raw estimate', () => {
    const llm = loadTricorderLLM({ contextWindow: WINDOW });
    llm._tiering.setTokenEstimateRatio(0.5);
    const a = llm._tiering.clampMaxTokens(WINDOW, msg(14000));
    const b = llm._tiering.clampMaxTokens(WINDOW, msg(14000 + 8000));
    // ratio clamps to 1 → raw delta 8000/4 = 2000, NOT 1000.
    assert.ok(Math.abs((a - b) - 2000) <= 1, `delta ${a - b}, want ~2000`);
});

test('an unknown window caps the ask instead of passing it through', () => {
    // No saved window and detection stubbed dead: the pre-fix behavior sent
    // the tier's full 32768 ask, which a 32k backend rejects the moment any
    // prompt exists ("Hi" + 32768 completion = 37748 > 32768).
    const llm = loadTricorderLLM(null);
    const clamped = llm._tiering.clampMaxTokens(32768, msg(1000));
    assert.strictEqual(clamped, 8192);
});

test('the output floor still wins when the window has no room left', () => {
    const llm = loadTricorderLLM({ contextWindow: 8192 });
    const clamped = llm._tiering.clampMaxTokens(WINDOW, msg(8192 * 4));
    assert.strictEqual(clamped, 1024);
});
