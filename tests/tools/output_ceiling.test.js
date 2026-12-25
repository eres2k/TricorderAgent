'use strict';

// Guards the "the answer just stopped" path: a reply that ran into max_tokens
// (finish_reason "length") instead of finishing.
//
// The report this file exists for: a turn spent ~600s and ~53k tokens on
// reasoning and then the answer simply ended. No error, no marker, nothing in
// the UI — indistinguishable from a model that had said all it wanted to. The
// 53k was not a timer but the ceiling itself: clampMaxTokens hands the model
// whatever the window has left after the prompt (65.5k window, ~12k prompt,
// 512 headroom → ~53k), the MEDIUM/MAX tiers ask for more than that, so on a
// thinking model a single turn can spend the entire remainder of the context
// on reasoning and stop before writing the answer.
//
// The client already knew — streamSingleRequest has reported `truncated` for a
// while and the agent loop uses it to explain a tool call cut mid-argument —
// it just never told anyone. What has to hold now:
//   - buildStats carries the flag and the ceiling that was actually sent,
//   - the ceiling is the CLAMPED number, not the tier's ambition,
//   - a completed reply is not labelled truncated,
//   - the notice renders outside the bubble, because the final render
//     replaces the bubble's innerHTML after the notice is added.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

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

test('a reply stopped at the ceiling is reported as truncated, with the ceiling', () => {
    const LLM = loadTricorderLLM(null);
    LLM.clearHistory();
    LLM.saveSettings({ contextWindow: 65536, effort: 'medium' });
    LLM.appendMessage('user', 'Explain speculative decoding to me.');

    // Building the request is what fixes the ceiling for the turn.
    const body = LLM._tiering.buildRequestBody(true);
    const stats = LLM._context.buildStats(Date.now() - 600000, Date.now() - 599000, 53000,
        { prompt_tokens: 12000, completion_tokens: 53000 }, null, { truncated: true });

    assert.strictEqual(stats.truncated, true);
    assert.strictEqual(stats.maxTokens, body.max_tokens,
        'the notice must name the ceiling that was actually sent');
    assert.ok(stats.maxTokens > 0);
});

test('the ceiling is what the window had left, not what the tier asked for', () => {
    // The heart of the report. MEDIUM's ambition is 81920 and MAX's is 131072,
    // both larger than the whole 65.5k window — so the effective cap is always
    // "everything the prompt did not use", and a thinking model will use it.
    const LLM = loadTricorderLLM(null);
    LLM.clearHistory();
    LLM.saveSettings({ contextWindow: 65536, effort: 'medium' });
    LLM.appendMessage('user', 'x'.repeat(40000)); // ~10k tokens of prompt

    const body = LLM._tiering.buildRequestBody(true);
    const asked = LLM._agentLoop.EFFORT_PROFILES.medium.max_tokens;
    assert.ok(body.max_tokens < asked,
        `the tier's ${asked} must be clamped to the window (got ${body.max_tokens})`);
    assert.ok(body.max_tokens < 65536,
        'the cap can never exceed the window it is carved out of');
});

test('a reply that finished normally is not labelled truncated', () => {
    const LLM = loadTricorderLLM(null);
    LLM.clearHistory();
    LLM.saveSettings({ contextWindow: 65536 });
    LLM.appendMessage('user', 'Kurze Frage.');

    for (const turn of [undefined, null, {}, { truncated: false }]) {
        const stats = LLM._context.buildStats(Date.now() - 1000, Date.now() - 900, 40,
            { prompt_tokens: 100, completion_tokens: 40 }, null, turn);
        assert.strictEqual(stats.truncated, false,
            `a normal finish must not warn (turn=${JSON.stringify(turn)})`);
    }
});
