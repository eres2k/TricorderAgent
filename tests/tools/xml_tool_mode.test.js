'use strict';

// Guards the grammar-free XML tool mode (js/llm.js, settings.xmlToolCalls).
//
// body.tools makes llama.cpp compile the schemas into a grammar, and a tool
// call then decodes at a fraction of the normal speed. In XML mode the schemas
// ride the prompt as text and the calls are parsed client-side. Must hold:
//   - default: body.tools + tool_choice attached, no preamble,
//   - xmlToolCalls on: preamble in the system prompt, body.tools ABSENT,
//   - llama family without the setting: preamble AND body.tools.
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

const XML_PREAMBLE_MARK = '## FUNCTION CALLING (XML format)';

function freshBody(LLM) {
    LLM._tiering.newPromptTurn();
    return LLM._tiering.buildRequestBody(false, []);
}

test('default native mode: structured tools attached, no XML preamble', () => {
    const LLM = loadTricorderLLM({ internetAccess: true, model: 'qwen3.8-30b' });
    assert.strictEqual(LLM.settings.xmlToolCalls, false, 'fresh install defaults to native tool calls');
    const body = freshBody(LLM);
    assert.ok(Array.isArray(body.tools), 'body.tools must be attached in native mode');
    assert.strictEqual(body.tool_choice, 'auto');
    assert.ok(!body.messages[0].content.includes(XML_PREAMBLE_MARK),
        'non-llama families get no XML preamble in native mode');
});

test('xmlToolCalls: schemas ride the prompt and body.tools is omitted', () => {
    const LLM = loadTricorderLLM({ internetAccess: true, model: 'qwen3.8-30b', xmlToolCalls: true });
    const body = freshBody(LLM);
    assert.strictEqual(body.tools, undefined,
        'body.tools is what arms llama.cpp\'s tool grammar — XML mode must not send it');
    assert.strictEqual(body.tool_choice, undefined);
    const sys = body.messages[0].content;
    assert.ok(sys.includes(XML_PREAMBLE_MARK), 'the XML preamble must replace the structured array');
    assert.ok(sys.includes('<tools>'), 'the preamble must carry the schemas');
});

test('llama family without the setting keeps preamble AND structured tools', () => {
    const LLM = loadTricorderLLM({ internetAccess: true, model: 'llama-3.3-70b-instruct' });
    const body = freshBody(LLM);
    assert.ok(Array.isArray(body.tools),
        'llama belt-and-braces (preamble + array for backends that honour it) must not change');
    assert.ok(body.messages[0].content.includes(XML_PREAMBLE_MARK));
});

test('the toggle takes effect at the next turn boundary', () => {
    const LLM = loadTricorderLLM({ internetAccess: true, model: 'qwen3.8-30b' });
    assert.ok(Array.isArray(freshBody(LLM).tools));
    LLM.saveSettings({ xmlToolCalls: true });
    const body = freshBody(LLM);
    assert.strictEqual(body.tools, undefined);
    assert.ok(body.messages[0].content.includes(XML_PREAMBLE_MARK));
    LLM.saveSettings({ xmlToolCalls: false });
    assert.ok(Array.isArray(freshBody(LLM).tools), 'switching back restores the structured array');
});
