'use strict';

// Guards the SGLang context-window probe (js/llm.js detectContextLength):
// SGLang answers none of the existing probes (a gateway's /context, LM Studio
// /api/v0/models, llama.cpp /props), so before this probe its window stayed
// unknown and clampMaxTokens capped every reply at UNKNOWN_WINDOW_CAP (8192)
// — which a thinking model spends inside its reasoning channel before the
// visible answer starts. SGLang's native GET /get_server_info reports the
// resolved per-request window as context_length (the --context-length launch
// flag when given, else the model config's maximum). Covers:
//   - context_length from /get_server_info adopted, source 'sglang',
//   - max_req_input_len as the fallback when context_length is absent,
//   - the earlier probes keeping precedence when one of them answers,
//   - a backend answering nothing leaving the window unknown (0),
//   - the detected window widening clampMaxTokens beyond the unknown cap.
// Loads the REAL js/llm.js in a sandbox with browser-global stubs.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const JS_DIR = path.join(__dirname, '..', '..', 'js');

function loadTricorderLLM(savedSettings, fetchImpl) {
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
    return factory(windowStub, localStorageStub, fetchImpl || noFetch, { userAgent: 'node-test' }, {}, undefined);
}

// Serves the probe endpoints from a { [path]: body } map; every path not in
// the map fails with 503, like a backend that does not know the endpoint.
function probeFetch(endpoints) {
    return async (url) => {
        const p = String(url).replace(/^https?:\/\/[^/]+/, '');
        if (Object.prototype.hasOwnProperty.call(endpoints, p)) {
            const body = endpoints[p];
            return {
                ok: true, status: 200,
                headers: { get: () => 'application/json' },
                json: async () => body,
                text: async () => JSON.stringify(body),
            };
        }
        return {
            ok: false, status: 503,
            headers: { get: () => '' },
            json: async () => ({}),
            text: async () => '',
        };
    };
}

const SETTINGS = { effort: 'medium', effortScheme: 2 };

// A realistic /get_server_info shape: the resolved ServerArgs dump plus
// runtime figures — only the two window fields matter to the probe.
const SERVER_INFO = {
    model_path: 'RadixArk/Qwen3.8-27B-NVFP4',
    context_length: 65536,
    max_req_input_len: 65528,
    max_total_num_tokens: 65536,
    attention_backend: 'flashinfer',
};

test('SGLang /get_server_info context_length is adopted when the other probes fail', async () => {
    const LLM = loadTricorderLLM(SETTINGS, probeFetch({
        '/llm/get_server_info': SERVER_INFO,
    }));
    assert.strictEqual(await LLM._prompts.detectContextLength(), 65536);
    assert.strictEqual(LLM.getContextUsage().limitSource, 'sglang');
});

test('max_req_input_len is the fallback when context_length is missing', async () => {
    const LLM = loadTricorderLLM(SETTINGS, probeFetch({
        '/llm/get_server_info': { ...SERVER_INFO, context_length: null },
    }));
    assert.strictEqual(await LLM._prompts.detectContextLength(), 65528);
});

test('the earlier probes keep precedence over /get_server_info', async () => {
    // A llama.cpp-style backend that also (hypothetically) answered
    // /get_server_info: the /props per-slot n_ctx must win.
    const LLM = loadTricorderLLM(SETTINGS, probeFetch({
        '/llm/props': { default_generation_settings: { n_ctx: 32768 } },
        '/llm/get_server_info': SERVER_INFO,
    }));
    assert.strictEqual(await LLM._prompts.detectContextLength(), 32768);
    assert.strictEqual(LLM.getContextUsage().limitSource, 'props');
});

test('a backend answering none of the probes leaves the window unknown', async () => {
    const LLM = loadTricorderLLM(SETTINGS, probeFetch({}));
    assert.strictEqual(await LLM._prompts.detectContextLength(), 0);
});

test('the detected SGLang window lifts the unknown-window output cap', async () => {
    const LLM = loadTricorderLLM(SETTINGS, probeFetch({
        '/llm/get_server_info': SERVER_INFO,
    }));
    const messages = [{ role: 'user', content: 'hi' }];
    // Unknown window: the tier's 32k ask is capped at UNKNOWN_WINDOW_CAP.
    assert.strictEqual(LLM._tiering.clampMaxTokens(32768, messages), 8192);
    await LLM._prompts.detectContextLength();
    // Known 64k window: the ask passes (nothing near the window's room).
    assert.strictEqual(LLM._tiering.clampMaxTokens(32768, messages), 32768);
});
