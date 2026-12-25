'use strict';

// Guards the operator-decision path (Claude-style ask-with-buttons):
//   model calls ask_user_question → js/llm.js intercepts it in the BROWSER,
//   the UI card collects the taps, and the operator's picks come back as the
//   tool RESULT so the same turn continues with the decision made.
// Loads the REAL js/llm.js in the same sandbox tiered_loading.test.js uses,
// then drives the exported _tiering hooks with a stub question handler.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const toolIndex = require('../../js/llm-tools/tool-index.js');

const JS_DIR = path.join(__dirname, '..', '..', 'js');

function loadTricorderLLM() {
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
    const localStorageStub = { getItem: () => null, setItem() {}, removeItem() {} };
    const factory = new Function(
        'window', 'localStorage', 'fetch', 'navigator', 'document', 'module', bundle
    );
    return factory(windowStub, localStorageStub, noFetch, { userAgent: 'node-test' }, {}, undefined);
}

const LLM = loadTricorderLLM();
const T = LLM._tiering;

const call = (args, name = 'ask_user_question') => ({
    id: 'call_ask', function: { name, arguments: JSON.stringify(args) },
});
const parse = (r) => JSON.parse(r.content);

// A stub for the card app.js renders: answers every question with its Nth
// option, and records what it was handed.
function autoAnswer(pick = 0) {
    const seen = [];
    return {
        seen,
        handler: async ({ questions }) => {
            seen.push(questions);
            return { answers: questions.map(q => ({ selected: [q.options[pick].label] })) };
        },
    };
}

// --- Schema ---------------------------------------------------------------

test('the tool is advertised on every turn (core) and categorised for search', () => {
    assert.ok(T.CORE_TOOL_NAMES.includes('ask_user_question'));
    T.newPromptTurn();
    T.beginTurnActiveTools();
    const names = T.getActiveTools().map(t => t.function.name);
    assert.ok(names.includes('ask_user_question'), 'a fresh turn can already ask');
    assert.strictEqual(toolIndex.categoryOf('ask_user_question').id, 'planning');
});

test('tool_search finds it by intent words, not just by name', () => {
    for (const q of ['ask question', 'clarify', 'decision', 'unsure']) {
        const names = (toolIndex.search([
            { name: 'ask_user_question', description: 'ask the operator to decide' },
            { name: 'web_search', description: 'search the web' },
        ], q, { top: 3 }).matches || []).map(m => m.name);
        assert.ok(names.includes('ask_user_question'), `"${q}" surfaces the ask tool`);
    }
});

// --- Normalisation --------------------------------------------------------

test('caps at 3 questions and 4 options, and reports what it dropped', () => {
    const q = (i) => ({
        header: `H${i}`, question: `Q${i}?`,
        options: [1, 2, 3, 4, 5, 6].map(n => ({ label: `o${n}`, description: `d${n}` })),
    });
    const { questions, dropped } = T.normalizeAskQuestions({ questions: [1, 2, 3, 4, 5].map(q) });
    assert.strictEqual(questions.length, T.MAX_ASK_QUESTIONS);
    assert.strictEqual(dropped, 2);
    for (const parsed of questions) assert.strictEqual(parsed.options.length, T.MAX_ASK_OPTIONS);
});

test('accepts the shapes models actually emit, not just the documented one', () => {
    // Plain-string options.
    const strs = T.normalizeAskQuestions({ questions: [{ header: 'Fmt', question: 'Which?', options: ['PDF', 'DOCX'] }] });
    assert.deepStrictEqual(strs.questions[0].options.map(o => o.label), ['PDF', 'DOCX']);

    // Legacy ask_user args: a bare question + choices.
    const legacy = T.normalizeAskQuestions({ question: 'Welcher Ordner?', choices: ['A', 'B'] });
    assert.strictEqual(legacy.questions.length, 1);
    assert.strictEqual(legacy.questions[0].question, 'Welcher Ordner?');
    assert.deepStrictEqual(legacy.questions[0].options.map(o => o.label), ['A', 'B']);
    assert.ok(legacy.questions[0].header, 'a header is derived when none is given');

    // A raw JSON string (some backends hand arguments through unparsed).
    const raw = T.normalizeAskQuestions('{"questions":[{"header":"X","question":"Y?","options":[{"label":"L"}]}]}');
    assert.strictEqual(raw.questions[0].options[0].label, 'L');

    // Duplicate and empty labels are not four buttons that say the same thing.
    const dupes = T.normalizeAskQuestions({ questions: [{ question: 'Q?', options: ['A', 'A', '', 'B'] }] });
    assert.deepStrictEqual(dupes.questions[0].options.map(o => o.label), ['A', 'B']);
});

test('a question with no text is dropped rather than rendered empty', () => {
    const { questions, dropped } = T.normalizeAskQuestions({ questions: [{ header: 'H', options: ['A'] }] });
    assert.deepStrictEqual(questions, []);
    assert.strictEqual(dropped, 1);
});

// --- The blocking round trip ---------------------------------------------

test('the operator answer comes back as the tool result', async () => {
    const stub = autoAnswer(1);
    LLM.setAskQuestionsHandler(stub.handler);
    T.newPromptTurn();
    const res = await T.handleAskUserLocal(call({
        questions: [{
            header: 'Scope', question: 'Ganzes Repo oder nur src/?',
            options: [{ label: 'Ganzes Repo' }, { label: 'Nur src/', description: 'schneller' }],
        }],
    }));
    assert.strictEqual(res.role, 'tool');
    assert.strictEqual(res.tool_call_id, 'call_ask');
    const out = parse(res);
    assert.strictEqual(out.answered, true);
    assert.strictEqual(out.answers[0].answer, 'Nur src/');
    assert.strictEqual(out.answers[0].header, 'Scope');
    assert.match(out.note, /do not re-ask/i);
    assert.strictEqual(stub.seen[0][0].options.length, 2);
});

test('a multi-select answer keeps every pick', async () => {
    LLM.setAskQuestionsHandler(async () => ({ answers: [{ selected: ['A', 'C'] }] }));
    T.newPromptTurn();
    const out = parse(await T.handleAskUserLocal(call({
        questions: [{ header: 'Which', question: 'Pick all', multiSelect: true, options: ['A', 'B', 'C'] }],
    })));
    assert.deepStrictEqual(out.answers[0].selected, ['A', 'C']);
    assert.strictEqual(out.answers[0].answer, 'A, C');
});

test('a typed-in answer is marked as the operator\'s own', async () => {
    LLM.setAskQuestionsHandler(async () => ({ answers: [{ selected: ['~/archive'], custom: true }] }));
    T.newPromptTurn();
    const out = parse(await T.handleAskUserLocal(call({
        questions: [{ header: 'Dir', question: 'Wohin?', options: ['~/tmp', '~/docs'] }],
    })));
    assert.strictEqual(out.answers[0].custom, true);
    assert.strictEqual(out.answers[0].answer, '~/archive');
});

test('the legacy ask_user name gets the same card', async () => {
    LLM.setAskQuestionsHandler(autoAnswer(0).handler);
    T.newPromptTurn();
    const out = parse(await T.handleAskUserLocal(call({ question: 'A oder B?', choices: ['A', 'B'] }, 'ask_user')));
    assert.strictEqual(out.answered, true);
    assert.strictEqual(out.answers[0].answer, 'A');
});

// --- Every way it can fail ends in "decide yourself, say so" --------------

test('skipping hands the decision back with an instruction to continue', async () => {
    LLM.setAskQuestionsHandler(async () => ({ skipped: true }));
    T.newPromptTurn();
    const out = parse(await T.handleAskUserLocal(call({
        questions: [{ header: 'H', question: 'Q?', options: ['A', 'B'] }],
    })));
    assert.strictEqual(out.answered, false);
    assert.strictEqual(out.skipped, true);
    assert.match(out.note, /pick the option you think best/i);
});

test('no UI attached (headless) is answered, never hung', async () => {
    LLM.setAskQuestionsHandler(null);
    T.newPromptTurn();
    const out = parse(await T.handleAskUserLocal(call({
        questions: [{ header: 'H', question: 'Q?', options: ['A'] }],
    })));
    assert.strictEqual(out.answered, false);
    assert.strictEqual(out.headless, true);
    assert.match(out.note, /default/i);
});

test('a handler that throws does not take the turn down with it', async () => {
    LLM.setAskQuestionsHandler(async () => { throw new Error('card exploded'); });
    T.newPromptTurn();
    const out = parse(await T.handleAskUserLocal(call({
        questions: [{ header: 'H', question: 'Q?', options: ['A'] }],
    })));
    assert.strictEqual(out.answered, false);
    assert.match(out.error, /card exploded/);
});

test('an empty ask is refused with the shape it should have used', async () => {
    LLM.setAskQuestionsHandler(autoAnswer(0).handler);
    T.newPromptTurn();
    const out = parse(await T.handleAskUserLocal(call({ questions: [] })));
    assert.strictEqual(out.answered, false);
    assert.match(out.error, /No usable question/i);
});

test('a model that keeps asking is cut off at the per-turn limit', async () => {
    LLM.setAskQuestionsHandler(autoAnswer(0).handler);
    T.newPromptTurn();
    const one = () => T.handleAskUserLocal(call({
        questions: [{ header: 'H', question: 'Q?', options: ['A', 'B'] }],
    }));
    for (let i = 0; i < T.MAX_ASK_CALLS_PER_TURN; i++) {
        assert.strictEqual(parse(await one()).answered, true, `ask ${i + 1} goes through`);
    }
    const over = parse(await one());
    assert.strictEqual(over.answered, false);
    assert.match(over.note, /limit/i);

    // The budget is per TURN, so the next turn may ask again.
    T.newPromptTurn();
    assert.strictEqual(parse(await one()).answered, true);
});
