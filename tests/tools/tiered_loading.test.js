'use strict';

// End-to-end guard for tiered tool loading (js/llm.js):
//   model calls tool_search → handler activates the matches → the schemas
//   appear in body.tools of the NEXT request → the model can call them.
// Loads the REAL js/llm.js (plus registry + every tool category file) in a
// sandbox with browser-global stubs, then drives the exported _tiering hooks.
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
    // `module` must be shadowed to undefined so tool-index.js takes its
    // browser branch instead of trying to module.exports inside the bundle.
    const factory = new Function(
        'window', 'localStorage', 'fetch', 'navigator', 'document', 'module',
        bundle
    );
    return factory(windowStub, localStorageStub, noFetch, { userAgent: 'node-test' }, {}, undefined);
}

const LLM = loadTricorderLLM();
const T = LLM._tiering;

test('llm.js loads under the sandbox and exposes the tiering hooks', () => {
    assert.ok(T, '_tiering export present');
    assert.ok(Array.isArray(T.CORE_TOOL_NAMES));
});

test('core set is small and contains the discovery tool', () => {
    assert.ok(T.CORE_TOOL_NAMES.length >= 5 && T.CORE_TOOL_NAMES.length <= 8,
        `core set should be 5-8 tools, got ${T.CORE_TOOL_NAMES.length}: ${T.CORE_TOOL_NAMES.join(', ')}`);
    assert.ok(T.CORE_TOOL_NAMES.includes('tool_search'), 'tool_search must be core');
});

test('a fresh turn advertises exactly the core set', () => {
    T.beginTurnActiveTools();
    const names = T.getActiveTools().map(t => t.function.name).sort();
    assert.deepStrictEqual(names, [...T.CORE_TOOL_NAMES].sort());
    assert.ok(!names.includes('code_linter'), 'non-core tool must not be advertised');
});

test('request body carries only active schemas when tools are enabled', () => {
    LLM.saveSettings({ internetAccess: true });
    T.beginTurnActiveTools();
    const body = T.buildRequestBody(false, []);
    const names = (body.tools || []).map(t => t.function.name).sort();
    assert.deepStrictEqual(names, [...T.CORE_TOOL_NAMES].sort());
});

test('a non-core tool loaded mid-turn: frozen body.tools + late-schema message, promoted next turn', () => {
    T.newPromptTurn();
    T.beginTurnActiveTools();
    // First request of the turn freezes the advertised set — the chat
    // template renders body.tools into the prompt PREFIX, so any mid-turn
    // change would void the KV cache for the whole context.
    const before = T.buildRequestBody(false, []);
    assert.ok(!(before.tools || []).some(t => t.function.name === 'code_linter'),
        'precondition: code_linter absent from the turn snapshot');

    // The model calls tool_search with an INTENT word (not the tool name).
    const result = T.handleToolSearchLocal({
        id: 'call_1',
        function: { name: 'tool_search', arguments: JSON.stringify({ query: 'lint' }) },
    });
    assert.strictEqual(result.role, 'tool');
    assert.strictEqual(result.tool_call_id, 'call_1');
    assert.match(result.content, /code_linter/, 'search result lists the matched tool');

    // The NEXT request keeps body.tools byte-identical (prefix stability) —
    // the schema rides the trailing late-tools message instead, callable via
    // the XML fallback the ENVIRONMENT block teaches.
    const body = T.buildRequestBody(false, []);
    assert.ok(!(body.tools || []).some(t => t.function.name === 'code_linter'),
        'body.tools stays frozen at the turn-start snapshot');
    const late = (body.messages || []).find(m => typeof m.content === 'string'
        && m.content.includes('Additional tools loaded this turn'));
    assert.ok(late, 'late-tools trailing message present');
    assert.match(late.content, /code_linter/, 'late message carries the full schema');

    // A tool the model actually USED is promoted into the structured list at
    // the next turn boundary via the sticky carry. (A different tool than the
    // one above on purpose: carry is session-sticky and the decay test below
    // asserts that a merely-LOADED code_linter drops out again.)
    T.activateTools(['rss_reader']);
    T.noteToolsUsed(['rss_reader']);
    T.newPromptTurn();
    T.beginTurnActiveTools();
    const next = T.buildRequestBody(false, []);
    const def = (next.tools || []).find(t => t.function.name === 'rss_reader');
    assert.ok(def, 'promoted into the next turn snapshot');
    assert.strictEqual(def.type, 'function');
    assert.ok(def.function.parameters?.properties, 'schema is complete (parameters present)');
    assert.ok(Array.isArray(def.function.parameters.required), 'required metadata intact');
});

test('tools merely loaded (not called) decay at the next turn', () => {
    T.beginTurnActiveTools();
    T.handleToolSearchLocal({ id: 'c', function: { name: 'tool_search', arguments: '{"query":"lint"}' } });
    assert.ok(T.getActiveTools().some(t => t.function.name === 'code_linter'));
    T.beginTurnActiveTools(); // new turn, code_linter never actually invoked
    assert.ok(!T.getActiveTools().some(t => t.function.name === 'code_linter'),
        'loaded-but-unused tool must drop back out of the prompt');
});

test('tools the model actually CALLED stay advertised for the session (sticky carry)', () => {
    T.beginTurnActiveTools();
    T.activateTools(['code_linter']);
    T.noteToolsUsed(['code_linter']); // an actual invocation this turn

    // Sticky: evicting a carried schema changes the front-of-prompt tools
    // block and voids the whole KV prefix — far more expensive than the
    // ~200-900 prompt tokens holding it costs — so idle turns alone never
    // drop a used tool. Only the char budget does (oldest-used first).
    for (let turn = 0; turn < 6; turn++) {
        T.beginTurnActiveTools();
        assert.ok(T.getActiveTools().some(t => t.function.name === 'code_linter'),
            `still carried after ${turn + 1} idle turns`);
    }
});

test('no-query tool_search returns the grouped catalogue without activating anything', () => {
    T.beginTurnActiveTools();
    const before = T.getActiveTools().length;
    const result = T.handleToolSearchLocal({ id: 'c2', function: { name: 'tool_search', arguments: '{}' } });
    assert.match(result.content, /CODE LINTER/i, 'catalogue lists tool families');
    assert.strictEqual(T.getActiveTools().length, before, 'catalogue view must not expand the active set');
});

test('unknown-intent query tells the model how to recover', () => {
    const result = T.handleToolSearchLocal({ id: 'c3', function: { name: 'tool_search', arguments: '{"query":"zzqqxx"}' } });
    assert.match(result.content, /No tools matched/);
    assert.match(result.content, /no query/i, 'points at the catalogue fallback');
});

// Late-tool promotion: the frozen snapshot plus XML fallback is the cheap
// path, but a model that ignores the loaded tools for a whole round (the
// observed failure: run_command "echo ok" ×12 while create_task sat in the
// late-tools message) gets the snapshot rebuilt so the tools become
// ordinary structured functions on the next request. Uses sqlite_manager — the
// tools of the tests above are session-sticky by now.
test('late tools ignored by the following round are promoted into body.tools mid-turn', () => {
    LLM.saveSettings({ internetAccess: true });
    T.newPromptTurn();
    T.beginTurnActiveTools();
    T.buildRequestBody(false, []); // freeze the turn-start snapshot
    T.handleToolSearchLocal({ id: 'p1', function: { name: 'tool_search', arguments: '{"query":"sqlite database"}' } });

    // The round carrying the tool_search itself is grace — the model has
    // not seen the search result yet.
    assert.deepStrictEqual(
        T.promoteLateToolsIfUnused([{ function: { name: 'tool_search' } }]), []);
    let body = T.buildRequestBody(false, []);
    assert.ok(!(body.tools || []).some(t => t.function.name === 'sqlite_manager'),
        'snapshot still frozen after the grace round');

    // The next round ignores the loaded tools (the echo loop) → promote.
    const promoted = T.promoteLateToolsIfUnused([{ function: { name: 'run_command' } }]);
    assert.ok(promoted.includes('sqlite_manager'), `promoted: ${promoted.join(', ')}`);
    body = T.buildRequestBody(false, []);
    assert.ok((body.tools || []).some(t => t.function.name === 'sqlite_manager'),
        'late tool now in the structured function list');
    assert.ok(!(body.messages || []).some(m => typeof m.content === 'string'
        && m.content.includes('Additional tools loaded this turn')),
        'late-tools trailing message gone once promoted');

    // Fires at most once per turn — a later no-op round must not re-void
    // the prefix cache.
    assert.deepStrictEqual(
        T.promoteLateToolsIfUnused([{ function: { name: 'run_command' } }]), []);
});

test('a round that USES the late tool leaves the snapshot frozen', () => {
    T.newPromptTurn();
    T.beginTurnActiveTools();
    T.buildRequestBody(false, []);
    T.handleToolSearchLocal({ id: 'p2', function: { name: 'tool_search', arguments: '{"query":"sqlite database"}' } });
    assert.deepStrictEqual(
        T.promoteLateToolsIfUnused([{ function: { name: 'sqlite_manager' } }]), [],
        'an XML-fallback call to the late tool counts as usage');
    const body = T.buildRequestBody(false, []);
    assert.ok(!(body.tools || []).some(t => t.function.name === 'sqlite_manager'),
        'body.tools stays frozen when the fallback works');
});
