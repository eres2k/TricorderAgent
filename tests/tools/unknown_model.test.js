'use strict';

// Guards the unknown-model recovery (js/llm.js parseUnknownModel /
// pickReplacementModel / recoverUnknownModel): settings.model is an id the
// operator picked out of the backend's catalog once and it then rides every
// request forever. Single-model backends name what they serve after whatever
// was launched (SGLang's served id is the --model-path), so relaunching the
// box on a different model invalidates the saved id and the backend answers
// EVERY request with a hard 404 — "The model `X` does not exist". 4xx is
// never re-sent, so chat was bricked until Settings was opened by hand, and
// the settings sync pushed the dead id to the other devices meanwhile.
// Covers:
//   - parsing the vLLM/SGLang 404 wording and the id it names,
//   - load failures and unrelated 4xx not matching,
//   - basename matching across the org/ prefix, single-model adoption, and
//     a multi-model backend refusing to guess,
//   - the end-to-end recovery: catalog probed, settings healed, body.model
//     rewritten for the re-send,
//   - createApiError naming what IS served instead of dumping raw 404 JSON.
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
    const stored = {};
    const localStorageStub = {
        getItem: (key) => (key === 'tricorder_llm_settings' && savedSettings)
            ? JSON.stringify(savedSettings)
            : (stored[key] ?? null),
        setItem(key, value) { stored[key] = String(value); },
        removeItem(key) { delete stored[key]; },
    };
    const factory = new Function(
        'window', 'localStorage', 'fetch', 'navigator', 'document', 'module',
        bundle
    );
    return factory(windowStub, localStorageStub, fetchImpl || noFetch, { userAgent: 'node-test' }, {}, undefined);
}

// Serves GET /v1/models with the given ids; everything else fails with 503,
// like a backend that knows no other endpoint.
function catalogFetch(ids, seen = []) {
    return async (url, options) => {
        const p = String(url).replace(/^https?:\/\/[^/]+/, '');
        seen.push(p);
        if (p.endsWith('/v1/models') && (!options || !options.method || options.method === 'GET')) {
            const body = { data: ids.map(id => ({ id })) };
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

const DEAD = 'AEON-7-Gemma-4-12B-it-AEON-Abliterated-K4-NVFP4';
const LIVE = 'RadixArk/Qwen3.8-27B-NVFP4';
// The exact body the operator saw: vLLM/SGLang's OpenAI-compatible 404.
const NOT_FOUND = JSON.stringify({
    error: { message: `The model \`${DEAD}\` does not exist.`, type: 'NotFoundError', param: 'model', code: 404 },
});

test('the 404 wording is recognized and the rejected id extracted', () => {
    const LLM = loadTricorderLLM({ model: DEAD });
    assert.strictEqual(LLM._tiering.parseUnknownModel(404, NOT_FOUND), DEAD);
    // LM Studio's phrasing, quoted rather than backticked.
    assert.strictEqual(
        LLM._tiering.parseUnknownModel(404, '{"error":"Model \'llama-3\' not found"}'),
        'llama-3');
    // Recognized even when the wording names no id.
    assert.strictEqual(LLM._tiering.parseUnknownModel(404, 'unknown model'), '');
    // Model ids carry dots, so the gap between "model" and the verdict must
    // not stop at one — this is the id shape the backends here actually serve.
    assert.strictEqual(
        LLM._tiering.parseUnknownModel(404, JSON.stringify({
            error: { message: 'The model `RadixArk/Qwen3.8-27B-NVFP4` does not exist.', code: 404 },
        })),
        'RadixArk/Qwen3.8-27B-NVFP4');
});

test('load failures and unrelated rejections are left alone', () => {
    const LLM = loadTricorderLLM({ model: DEAD });
    // The id IS in the catalog — the load itself broke. Swapping models here
    // would hide a real format/VRAM problem.
    assert.strictEqual(
        LLM._tiering.parseUnknownModel(404, '{"error":{"message":"Failed to load model \\"x\\""}}'),
        null);
    // A refused reasoning_effort (the other 400 the transport rewrites).
    assert.strictEqual(
        LLM._tiering.parseUnknownModel(400, '{"error":{"message":"reasoning_effort: none is not supported"}}'),
        null);
    // Names a model but is not ABOUT the model — switching under the
    // operator for a rejected parameter would be a mis-attribution.
    assert.strictEqual(
        LLM._tiering.parseUnknownModel(400, "{\"error\":{\"message\":\"'temperature' is not a valid parameter for this model\"}}"),
        null);
    // Nothing about a model at all.
    assert.strictEqual(LLM._tiering.parseUnknownModel(404, 'Not Found'), null);
    // Right wording, wrong status.
    assert.strictEqual(LLM._tiering.parseUnknownModel(500, NOT_FOUND), null);
});

test('the replacement pick prefers a basename match over the org/ prefix', () => {
    const LLM = loadTricorderLLM({ model: DEAD });
    const pick = LLM._tiering.pickReplacementModel;
    // Same model, catalog now reports the full HF path.
    assert.strictEqual(
        pick('Qwen3.8-27B-NVFP4', ['org/Other-12B', 'RadixArk/Qwen3.8-27B-NVFP4']),
        'RadixArk/Qwen3.8-27B-NVFP4');
    // A single-model backend has exactly one possible answer.
    assert.strictEqual(pick(DEAD, [LIVE]), LIVE);
    // Several unrelated models: the pick is the operator's, not a coin flip.
    assert.strictEqual(pick(DEAD, ['a/one', 'b/two']), '');
    // The catalog still lists the rejected id — the 404 was about something
    // else, so never "fix" an id the backend admits to serving.
    assert.strictEqual(pick(LIVE, [LIVE, 'b/two']), '');
    assert.strictEqual(pick(DEAD, []), '');
});

test('recovery adopts what the backend serves, heals settings and rewrites the body', async () => {
    const seen = [];
    const LLM = loadTricorderLLM({ model: DEAD }, catalogFetch([LIVE], seen));
    assert.strictEqual(LLM.settings.model, DEAD);

    const body = { model: DEAD, messages: [], max_tokens: 4096 };
    const adopted = await LLM._tiering.recoverUnknownModel(body, 404, NOT_FOUND);

    assert.strictEqual(adopted, LIVE);
    assert.strictEqual(body.model, LIVE, 're-send must carry the live id');
    assert.strictEqual(LLM.settings.model, LIVE, 'the dead id must not survive the turn');
    assert.ok(seen.some(p => p.endsWith('/v1/models')), 'the live catalog is probed');
});

test('recovery declines when the backend serves several models', async () => {
    const LLM = loadTricorderLLM({ model: DEAD }, catalogFetch(['a/one', 'b/two']));
    const body = { model: DEAD };
    assert.strictEqual(await LLM._tiering.recoverUnknownModel(body, 404, NOT_FOUND), '');
    assert.strictEqual(body.model, DEAD, 'the body is untouched when nothing was adopted');
    assert.strictEqual(LLM.settings.model, DEAD, 'settings are untouched when nothing was adopted');
});

test('a non-model rejection is not treated as a model problem', async () => {
    const LLM = loadTricorderLLM({ model: DEAD }, catalogFetch([LIVE]));
    const body = { model: DEAD };
    assert.strictEqual(await LLM._tiering.recoverUnknownModel(body, 500, 'upstream exploded'), '');
    assert.strictEqual(LLM.settings.model, DEAD);
});

test('an unhealable rejection names the dead id and what IS served', async () => {
    const LLM = loadTricorderLLM({ model: DEAD }, catalogFetch(['a/one', 'b/two']));
    // The probe during the failed recovery is what fills the catalog the
    // message quotes.
    await LLM._tiering.recoverUnknownModel({ model: DEAD }, 404, NOT_FOUND);

    const err = LLM._tiering.createApiError(404, NOT_FOUND);
    assert.strictEqual(err.status, 404);
    assert.ok(err.message.includes(DEAD), 'names the model that is gone');
    assert.ok(err.message.includes('a/one') && err.message.includes('b/two'), 'names what is served');
    assert.ok(/Settings/.test(err.message), 'says where to fix it');
    assert.ok(!err.message.includes('NotFoundError'), 'no raw 404 JSON dumped at the operator');

    // A backend that answers in plain text gets the same treatment — the
    // message is read out of the envelope, not out of a JSON shape.
    const plain = LLM._tiering.createApiError(404, `The model \`${DEAD}\` does not exist.`);
    assert.ok(plain.message.includes(DEAD));
    assert.ok(plain.message.includes('a/one'));
});
