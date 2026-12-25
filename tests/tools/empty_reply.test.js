'use strict';

// Guards the turn that completes successfully and says nothing —
// "No response received." (js/app.js) over an answer that exists.
//
// The message is not an error. sendStream resolves with the empty string and
// the caller prints its fallback; a dead backend would throw and surface an
// error status instead. Everything below is a way to reach that empty string
// deep into a session, which is exactly when operators see it:
//
//   - Reasoning and answer arrive on two channels (reasoning_content / <think>
//     vs content) out of ONE token budget. clampMaxTokens floors max_tokens at
//     OUTPUT_TOKEN_FLOOR once the context has eaten the window, so a thinking
//     model can spend every token it was given on the scratchpad and never emit
//     a content delta. finish_reason says "length", the reply is ''.
//   - The agent loop's forced-final rescue used to be gated on
//     `round >= roundCap || _budgetHit`, so a round that came back empty at
//     round 2 of 15 matched neither condition and skipped it — falling through
//     to the standard path, which rebuilt the SAME prompt with the SAME clamped
//     max_tokens and failed identically. Two generations, one blank bubble.
//   - The blank reply was then pushed into the history as an empty assistant
//     turn, where it costs prompt tokens forever and teaches the shape back.
//
// Four things have to hold now:
//   - an empty round triggers the forced final whatever ended the loop,
//   - that retry actually differs from the one that just failed: thinking off,
//     so the small budget it has left goes to the answer,
//   - when there is still no visible text, the reasoning is handed over rather
//     than dropped — on the agent path and the standard path alike,
//   - a blank assistant turn never enters the history.
//
// js/llm.js is loaded whole in a sandbox with browser stubs (same trick as
// truncated_write.test.js).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const JS_DIR = path.join(__dirname, '..', '..', 'js');

function loadTricorderLLM(fetchImpl) {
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
    const localStorageStub = { getItem: () => null, setItem() {}, removeItem() {} };
    const factory = new Function(
        'window', 'localStorage', 'fetch', 'navigator', 'document', 'module', bundle);
    return factory(windowStub, localStorageStub, fetchImpl, { userAgent: 'node-test' }, {}, undefined);
}

// Minimal SSE response: one chunk carrying every event, then [DONE].
function sseResponse(events) {
    const payload = events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n';
    const bytes = new TextEncoder().encode(payload);
    let sent = false;
    return {
        ok: true, status: 200,
        headers: { get: () => 'text/event-stream' },
        body: {
            getReader: () => ({
                read: async () => (sent ? { done: true } : (sent = true, { done: false, value: bytes })),
                cancel() {}, releaseLock() {},
            }),
        },
    };
}

const MISS = { ok: false, status: 503, headers: { get: () => '' }, json: async () => ({}), text: async () => '' };

// A round that ran its whole budget into the scratchpad: reasoning deltas, no
// content delta, cut at the output ceiling.
const reasoningOnly = (scratch) => sseResponse([
    { choices: [{ delta: { reasoning_content: scratch } }] },
    { choices: [{ delta: {}, finish_reason: 'length' }] },
]);
const answer = (text) => sseResponse([
    { choices: [{ delta: { content: text } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
]);

// Collect every chat request the turn makes; everything else 503s.
function chatStub(responders) {
    const bodies = [];
    let round = 0;
    const fetchStub = async (url, opts) => {
        if (!String(url).includes('/v1/chat/completions')) return MISS;
        bodies.push(JSON.parse(opts.body));
        const responder = responders[Math.min(round, responders.length - 1)];
        round++;
        return responder();
    };
    return { fetchStub, bodies };
}

// --- the forced final now covers an empty round, and pulls a real lever -----

test('a reasoning-only round forces a final answer instead of a blank bubble', async () => {
    const { fetchStub, bodies } = chatStub([
        () => reasoningOnly('The user wants the cause of the error. First I should…'),
        () => answer('The cause is the token budget.'),
    ]);

    const LLM = loadTricorderLLM(fetchStub);
    LLM.saveSettings({ model: 'qwen3.8-30b-a3b', effort: 'medium', internetAccess: true, confirmCodeChanges: false });
    const reply = await LLM.sendStream('why does this happen', null, () => {}, () => {});

    assert.strictEqual(reply.trim(), 'The cause is the token budget.');
    // Two, not three: the rescue replaces the standard-path fall-through that
    // used to re-send the same losing request after it.
    assert.strictEqual(bodies.length, 2, 'the empty round was retried exactly once');

    const nudges = bodies[1].messages
        .filter(m => typeof m.content === 'string' && m.content.startsWith('[System:'))
        .map(m => m.content);
    const notice = nudges.find(n => /NO answer text/i.test(n));
    assert.ok(notice, `the retry must name the empty round, got: ${nudges.join(' | ')}`);
    assert.match(notice, /do NOT think further/i, 'tells the model where its budget went');
});

test('the forced final after an empty round turns thinking off', async () => {
    const { fetchStub, bodies } = chatStub([
        () => reasoningOnly('…a long thought without a result…'),
        () => answer('Kurz: ja.'),
    ]);

    const LLM = loadTricorderLLM(fetchStub);
    LLM.saveSettings({ model: 'qwen3.8-30b-a3b', effort: 'medium', internetAccess: true, confirmCodeChanges: false });
    await LLM.sendStream('kurze frage', null, () => {}, () => {});

    // The request that failed asked for thinking; the retry must not, or it
    // spends the same budget the same way and fails the same way.
    assert.strictEqual(bodies[0].chat_template_kwargs.enable_thinking, true);
    assert.strictEqual(bodies[1].chat_template_kwargs.enable_thinking, false,
        'the retry still asked the model to think');
    assert.strictEqual(bodies[1].reasoning_effort, 'none');
    assert.strictEqual(bodies[1].chat_template_kwargs.reasoning_effort, 'low',
        'Qwen has no "none" — an unknown value there falls back to its DEEPEST tier');
    assert.strictEqual(typeof bodies[1].temperature, 'number',
        'a non-thinking request needs the instruct sampling set');
});

test('a round cap reached with an answer in hand is left alone', async () => {
    // The gate widened to "no final text"; a turn that produced text must not
    // pick up an extra request on the way out.
    const { fetchStub, bodies } = chatStub([() => answer('Done.')]);
    const LLM = loadTricorderLLM(fetchStub);
    LLM.saveSettings({ model: 'qwen3.8-30b-a3b', effort: 'medium', internetAccess: true, confirmCodeChanges: false });
    const reply = await LLM.sendStream('hallo', null, () => {}, () => {});
    assert.strictEqual(reply.trim(), 'Done.');
    assert.strictEqual(bodies.length, 1, 'a turn that answered must cost exactly one request');
});

// --- the answer is salvaged rather than dropped ----------------------------

test('when even the retry produces no text, the reasoning is handed over', async () => {
    const scratch = 'The file is loaded through js/llm.js, so the cache does not apply.';
    const { fetchStub, bodies } = chatStub([() => reasoningOnly(scratch)]);

    const LLM = loadTricorderLLM(fetchStub);
    LLM.saveSettings({ model: 'qwen3.8-30b-a3b', effort: 'medium', internetAccess: true, confirmCodeChanges: false });
    const reply = await LLM.sendStream('why', null, () => {}, () => {});

    assert.ok(reply.includes(scratch), 'the answer the model DID produce must reach the operator');
    assert.match(reply, /token budget/, 'and must say why it arrived this way');
    assert.strictEqual(bodies.length, 2, 'one retry, then salvage — no third attempt');
});

test('the standard path salvages the same way', async () => {
    // internetAccess off skips the agent loop entirely; this is the path a
    // session with tools disabled has always taken.
    const scratch = 'The context is full, no room is left for the answer.';
    const { fetchStub, bodies } = chatStub([() => reasoningOnly(scratch)]);

    const LLM = loadTricorderLLM(fetchStub);
    LLM.saveSettings({ model: 'qwen3.8-30b-a3b', effort: 'medium', internetAccess: false });
    const reply = await LLM.sendStream('why', null, () => {}, () => {});

    assert.strictEqual(bodies.length, 1, 'no agent loop on this path');
    assert.ok(reply.includes(scratch));
    assert.strictEqual(LLM.history[LLM.history.length - 1].content, reply,
        'what the operator sees is what the next turn carries');
});

// --- nothing at all still must not poison the history ----------------------

test('a genuinely empty turn leaves a marker, never a blank assistant message', async () => {
    // No content, no reasoning — there is nothing to salvage and the caller
    // will print its fallback. The history still must not gain an empty turn:
    // it holds a slot, costs prompt tokens on every following request, and
    // teaches the model that a blank reply is an acceptable shape.
    const { fetchStub } = chatStub([() => sseResponse([{ choices: [{ delta: {}, finish_reason: 'stop' }] }])]);

    const LLM = loadTricorderLLM(fetchStub);
    LLM.saveSettings({ model: 'qwen3.8-30b-a3b', effort: 'medium', internetAccess: false });
    const reply = await LLM.sendStream('why', null, () => {}, () => {});

    assert.strictEqual(reply, '', 'the caller still gets to print its own fallback');
    const last = LLM.history[LLM.history.length - 1];
    assert.strictEqual(last.role, 'assistant', 'history must not end on two user turns');
    assert.ok(last.content.trim(), `blank assistant turn persisted: ${JSON.stringify(last.content)}`);
    assert.ok(!LLM.history.some(m => m.role === 'assistant' && !String(m.content || '').trim()));
});

// --- the salvage pass itself ----------------------------------------------

test('salvage only fires on an empty reply, and keeps the tail when clipping', () => {
    const { salvageAnswerFromThinking, SALVAGE_THINK_MAX_CHARS } = loadTricorderLLM(async () => MISS)._output;

    assert.strictEqual(salvageAnswerFromThinking('The answer.', 'private notes'), 'The answer.',
        'a reply that has text must never be padded with the scratchpad');
    assert.strictEqual(salvageAnswerFromThinking('', ''), '', 'nothing to salvage stays nothing');
    assert.strictEqual(salvageAnswerFromThinking('   ', '<think></think>'), '   ',
        'a scratchpad of bare tags is not content');

    const short = salvageAnswerFromThinking('', '<think>Short thought.</think>');
    assert.match(short, /Short thought\./);
    assert.ok(!short.includes('<think>'), 'the tags are an artefact, not part of the answer');

    // Same gate salvageCodeFromThinking sits behind: a draft a tool already
    // wrote to disk must not come back as a chat message.
    const withCode = 'First the plan.\n```html\n<h1>hi</h1>\n```\nThen save.';
    assert.match(salvageAnswerFromThinking('', withCode), /<h1>hi<\/h1>/,
        'with no write in the turn the draft is all there is');
    const elided = salvageAnswerFromThinking('', withCode, true);
    assert.ok(!elided.includes('<h1>hi</h1>'), 'the file must not be pasted back');
    assert.match(elided, /First the plan\./, 'the reasoning around it survives');
    assert.match(elided, /Then save\./);
    // A block the token ceiling cut has no closing fence to match on.
    const cut = salvageAnswerFromThinking('', 'Plan.\n```html\n<h1>started', true);
    assert.ok(!cut.includes('<h1>started'), 'an unterminated draft goes too');
    assert.match(cut, /Plan\./);

    // The model reasons forward, so its LAST words are the closest thing to
    // the conclusion it never got to write.
    const long = 'START-MARKER\n' + 'A'.repeat(SALVAGE_THINK_MAX_CHARS)
        + '\nSo the tile stays empty.';
    const clipped = salvageAnswerFromThinking('', long);
    assert.match(clipped, /So the tile stays empty\./, 'the tail survives');
    assert.ok(!clipped.includes('START-MARKER'), 'the head is dropped');
    assert.ok(clipped.includes('…'), 'the cut is marked where it happened');
    assert.match(clipped, /beginning cut/, 'and the operator is told it was cut');
});
