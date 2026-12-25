'use strict';

// Guards the context-overflow recovery (js/llm.js parseContextOverflow /
// noteContextOverflow): SGLang validates prompt + max_tokens against the
// window BEFORE generating and answers an over-committed request with a hard
// 400. The transport (correctly) never re-sends a 4xx, so one overflow used
// to kill the turn — and because the history was unchanged, every following
// turn died on the same 400: the conversation was bricked until a manual
// compress. The rejection names the REAL window and prompt token count
// (OpenAI's wording, which SGLang mimics), so recovery fits the ask to those
// numbers and retries, or signals the caller to compress when the prompt
// itself fills the window. Covers:
//   - parsing the SGLang/OpenAI wording (window + prompt tokens),
//   - non-overflow 400s (reasoning_effort) not matching,
//   - the in-place max_tokens fix ('retry') and the learned real window,
//   - 'compress' when shrinking the ask cannot help,
//   - the numberless (llama.cpp-style) wording halving down to the floor.
// Loads the REAL js/llm.js in a sandbox with browser-global stubs.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const JS_DIR = path.join(__dirname, '..', '..', 'js');

function loadTricorderLLM(savedSettings) {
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
    const localStorageStub = {
        getItem: (key) => (key === 'tricorder_llm_settings' && savedSettings)
            ? JSON.stringify(savedSettings)
            : null,
        setItem() {},
        removeItem() {},
    };
    const factory = new Function(
        'window', 'localStorage', 'fetch', 'navigator', 'document', 'module',
        bundle
    );
    return factory(windowStub, localStorageStub, noFetch, { userAgent: 'node-test' }, {}, undefined);
}

const SETTINGS = { effort: 'medium', effortScheme: 2 };

// SGLang mimics OpenAI's overflow wording — both shapes must parse.
const SGLANG_MSG = 'Requested token count exceeds the model\'s maximum context'
    + ' length of 32768 tokens. You requested a total of 37748 tokens: 4980'
    + ' tokens from the input messages and 32768 tokens for the completion.'
    + ' Please reduce the number of tokens in the input messages or the'
    + ' completion to fit within the limit.';
const OPENAI_MSG = 'This model\'s maximum context length is 8192 tokens.'
    + ' However, you requested 10000 tokens (9000 in the messages, 1000 in'
    + ' the completion). Please reduce the length of the messages or completion.';
const LLAMACPP_MSG = 'the request exceeds the available context size. try'
    + ' increasing the context size or enable context shift';

test('the SGLang/OpenAI overflow wording parses into window + prompt tokens', () => {
    const LLM = loadTricorderLLM(SETTINGS);
    const { parseContextOverflow } = LLM._tiering;
    assert.deepStrictEqual(parseContextOverflow(400, SGLANG_MSG),
        { window: 32768, promptTokens: 4980 });
    assert.deepStrictEqual(parseContextOverflow(400, OPENAI_MSG),
        { window: 8192, promptTokens: 9000 });
    // llama.cpp names no numbers but is still recognizably an overflow.
    assert.deepStrictEqual(parseContextOverflow(400, LLAMACPP_MSG),
        { window: 0, promptTokens: 0 });
});

test('non-overflow 400s do not match', () => {
    const LLM = loadTricorderLLM(SETTINGS);
    const { parseContextOverflow } = LLM._tiering;
    assert.strictEqual(parseContextOverflow(400,
        '"reasoning_effort" must be one of low, medium, xhigh'), null);
    assert.strictEqual(parseContextOverflow(500, SGLANG_MSG), null);
    assert.strictEqual(parseContextOverflow(400, ''), null);
});

test("a fixable overflow shrinks max_tokens to the real room and says 'retry'", () => {
    const LLM = loadTricorderLLM(SETTINGS);
    const { noteContextOverflow } = LLM._tiering;
    const body = { model: 'qwen3.8-27b', max_tokens: 32768 };
    assert.strictEqual(noteContextOverflow(body, 400, SGLANG_MSG), 'retry');
    // window 32768 − prompt 4980 − headroom 512 = 27276
    assert.strictEqual(body.max_tokens, 27276);
});

test('the overflow rejection teaches the client the real window', () => {
    const LLM = loadTricorderLLM(SETTINGS);
    const { noteContextOverflow } = LLM._tiering;
    noteContextOverflow({ max_tokens: 32768 }, 400, SGLANG_MSG);
    const usage = LLM.getContextUsage();
    assert.strictEqual(usage.limit, 32768);
    assert.strictEqual(usage.limitSource, 'overflow');
});

test("a prompt that fills the window on its own says 'compress'", () => {
    const LLM = loadTricorderLLM(SETTINGS);
    const { noteContextOverflow } = LLM._tiering;
    // 9000 prompt tokens in an 8192 window — no max_tokens can fix that.
    const body = { model: 'qwen3.8-27b', max_tokens: 1000 };
    assert.strictEqual(noteContextOverflow(body, 400, OPENAI_MSG), 'compress');
    assert.strictEqual(body.max_tokens, 1000);
});

test('the numberless wording halves the ask down to the floor, then compresses', () => {
    const LLM = loadTricorderLLM(SETTINGS);
    const { noteContextOverflow } = LLM._tiering;
    const body = { model: 'qwen3-30b', max_tokens: 8192 };
    assert.strictEqual(noteContextOverflow(body, 400, LLAMACPP_MSG), 'retry');
    assert.strictEqual(body.max_tokens, 4096);
    assert.strictEqual(noteContextOverflow(body, 400, LLAMACPP_MSG), 'retry');
    assert.strictEqual(body.max_tokens, 2048);
    assert.strictEqual(noteContextOverflow(body, 400, LLAMACPP_MSG), 'retry');
    assert.strictEqual(body.max_tokens, 1024);
    // At the floor there is nothing left to shrink — fold history instead.
    assert.strictEqual(noteContextOverflow(body, 400, LLAMACPP_MSG), 'compress');
});
