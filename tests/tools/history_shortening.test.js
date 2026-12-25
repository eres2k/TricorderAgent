'use strict';

// Guards the history-compression pass in js/llm.js (buildMessages) and the
// echo guard that stops its marker from coming back as model output.
//
// The bug this file exists for was self-reproducing. Older assistant replies
// were cut at exactly 1500 chars and marked with a bare "…[truncated]" — a
// string indistinguishable from something a model would type. The model read
// several of its own past turns ending mid-word with that marker, concluded
// that its replies get cut off, and then (a) asserted as much when asked
// ("I did not end that answer voluntarily, it was physically cut off" — a
// claim it cannot check, since it never sees its own finish_reason) and
// (b) imitated the pattern, ending fresh replies mid-word with "…[truncated]"
// after only a few hundred characters. The imitation was persisted as real
// content, so the marker seeded itself into turns that had never been
// shortened.
//
// Four things have to hold now:
//   - shortening only runs when the window is actually under pressure,
//   - the cut lands on a boundary, not mid-word, and never leaves an
//     unterminated code fence,
//   - the marker names itself as a system edit and denies the interruption,
//   - a marker the model emits at the END of a reply is stripped before it
//     reaches the UI and the history — while one it merely QUOTES survives,
//     because answering a question about this behaviour requires quoting it.
//
// js/llm.js is loaded whole in a sandbox with browser stubs (same trick as
// context_usage.test.js).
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

// A long assistant reply built out of whole sentences, so a boundary-aware cut
// has something to land on.
function longReply(chars) {
    const sentence = 'Der MTP-Head zieht den naechsten Token aus dem Hidden State. ';
    return sentence.repeat(Math.ceil(chars / sentence.length)).slice(0, chars);
}

// Drive a conversation into history: [user, assistant] pairs, oldest first,
// then a trailing user turn so the assistant replies are "older history".
function seed(LLM, assistantReplies) {
    LLM.clearHistory();
    assistantReplies.forEach((reply, i) => {
        LLM.appendMessage('user', `Frage ${i}`);
        LLM.appendMessage('assistant', reply);
    });
    LLM.appendMessage('user', 'Wieso steht bei deiner letzten Meldung truncated');
}

function assistantTurns(LLM) {
    return LLM._history.buildMessages().filter(m => m.role === 'assistant');
}

test('a comfortable window leaves older assistant replies intact', () => {
    // The regression from the report: the meter read 32% of a 65.5k window and
    // the history was shortened anyway, because the old rule looked only at
    // the reply's own length.
    const LLM = loadTricorderLLM(null);
    LLM.saveSettings({ contextWindow: 65536 });
    seed(LLM, [longReply(4000), longReply(4000), longReply(4000)]);

    const turns = assistantTurns(LLM);
    assert.strictEqual(turns.length, 3);
    for (const t of turns) {
        assert.strictEqual(t.content.length, 4000,
            'nothing may be shortened while the window is nowhere near full');
        assert.ok(!/truncated|shortened/i.test(t.content));
    }
});

test('real pressure still shortens older replies', () => {
    const LLM = loadTricorderLLM(null);
    LLM.saveSettings({ contextWindow: 4096 });
    seed(LLM, [longReply(20000), longReply(20000), longReply(4000)]);

    const turns = assistantTurns(LLM);
    const shortened = turns.filter(t => t.content.includes('[System:'));
    assert.ok(shortened.length >= 1,
        'a history several times the window over must still be compressed');
    for (const t of shortened) {
        assert.ok(t.content.length < 20000, 'a shortened reply is actually shorter');
    }
});

test('the last exchange is never shortened, however tight the window', () => {
    const LLM = loadTricorderLLM(null);
    LLM.saveSettings({ contextWindow: 2048 });
    seed(LLM, [longReply(20000), longReply(20000)]);

    const turns = assistantTurns(LLM);
    const last = turns[turns.length - 1];
    assert.strictEqual(last.content.length, 20000,
        'the reply the follow-up question is about stays verbatim');
});

test('the marker denies the interruption instead of implying it', () => {
    const LLM = loadTricorderLLM(null);
    LLM.saveSettings({ contextWindow: 2048 });
    seed(LLM, [longReply(20000), longReply(20000), longReply(2000)]);

    const shortened = assistantTurns(LLM).find(t => t.content.includes('[System:'));
    assert.ok(shortened, 'expected at least one shortened reply');
    // The exact failure mode: a marker the model cannot tell apart from its
    // own writing, that says nothing about who did the cutting.
    assert.ok(!/…\[truncated\]\s*$/.test(shortened.content),
        'the bare imitable marker must be gone');
    assert.match(shortened.content, /\[System:/,
        'the marker must name itself as a system edit');
    assert.match(shortened.content, /NOT cut off mid-generation/,
        'the marker must deny the interruption the model would otherwise infer');
});

test('the cut lands on a boundary, not mid-word', () => {
    const { cutAtBoundary } = loadTricorderLLM(null)._history;

    const prose = 'Erster Satz hier. Zweiter Satz hier. Dritter Satz hier. ' + 'x'.repeat(50);
    const cut = cutAtBoundary(prose, 40);
    assert.ok(cut.length <= 40);
    assert.match(cut, /\.$/, 'prose with sentence ends should stop on one');

    // A wall of text with no break in the last quarter still keeps most of its
    // budget rather than collapsing to nothing.
    const wall = 'a'.repeat(500);
    assert.strictEqual(cutAtBoundary(wall, 100).length, 100);

    // Nothing to do below the budget.
    assert.strictEqual(cutAtBoundary('kurz', 100), 'kurz');
});

test('a cut inside a code fence is closed again', () => {
    const { closeOpenFence } = loadTricorderLLM(null)._history;

    const open = 'Here is the code:\n```js\nconst x = 1;';
    assert.match(closeOpenFence(open), /```\s*$/,
        'an unterminated fence would swallow the system marker after it');

    const balanced = 'Here:\n```js\nconst x = 1;\n```\nDone.';
    assert.strictEqual(closeOpenFence(balanced), balanced);
});

test('a marker the model echoes at the end of its reply is stripped', () => {
    const { stripTruncationEcho, TOOL_DIGEST_NOTE } = loadTricorderLLM(null)._history;

    // Exactly what the screenshot showed: a few hundred characters, then the
    // marker, mid-sentence.
    const echoed = 'That is not a point where a reader would sto …[truncated]';
    const out = stripTruncationEcho(echoed);
    assert.ok(!/truncated/i.test(out), `marker survived: ${out}`);
    assert.match(out, /^That is not a point where a reader would sto…$/,
        'the reply itself is kept, trailing off with a plain ellipsis');

    // Variants seen from the same imitation: bracketed forms with and without
    // the leading ellipsis, and the tool-result phrasing.
    for (const tail of ['[truncated]', '...[truncated]', '…[truncated]',
                        '[...truncated]', '(truncated)',
                        '\n…[tool result truncated after turn completion]']) {
        const s = stripTruncationEcho('Antwort' + tail);
        assert.ok(!/truncated/i.test(s), `variant survived: ${tail} → ${s}`);
    }

    // And the new marker, should the model copy that instead.
    const copied = 'Antwort\n\n[System: this earlier reply is shown shortened here to save prompt space.]';
    assert.ok(!/shortened/i.test(stripTruncationEcho(copied)));

    // The tool-digest note is a system marker of the same family — an echoed
    // copy must be stripped too, so use the real string, not a fixture.
    assert.ok(!/shortened/i.test(stripTruncationEcho('Antwort' + TOOL_DIGEST_NOTE)));
});

test('an old tool result is digested with a note that blames no tool', () => {
    // The previous marker — "…[tool result truncated after turn completion]"
    // — read like a TOOL failure: models re-ran healthy tools to "fix" the
    // truncation and told the operator their results had come up short.
    const LLM = loadTricorderLLM(null);
    LLM.clearHistory();
    LLM.appendMessage('user', 'Read the folder');
    LLM.appendMessage('tool', 'eintrag.txt\n'.repeat(200));
    LLM.appendMessage('assistant', 'Erledigt.');
    LLM.appendMessage('user', 'Und weiter?');

    const tool = LLM._history.buildMessages().find(m => m.role === 'tool');
    assert.ok(tool.content.length < 1000, 'the concluded turn\'s tool result is digested');
    assert.match(tool.content, /\[System: older tool result shortened/,
        'the note names the edit as the system\'s');
    assert.match(tool.content, /re-run it if you need the full output/,
        'and states the one step that recovers');
    assert.ok(!/truncated/i.test(tool.content),
        'the word that taught models "my tools truncate" is gone');
});

test('a reply that discusses truncation keeps its quotes', () => {
    const { stripTruncationEcho } = loadTricorderLLM(null)._history;

    // Answering "why does your last message say truncated" requires naming the
    // marker. Only a marker that TERMINATES the reply is an echo.
    const explanation = 'The sentence breaks off inside a word, followed by '
        + '`…[truncated]`. That comes from the history compression, not from the stop.';
    assert.strictEqual(stripTruncationEcho(explanation), explanation);

    const inCode = 'Die Zeile lautet:\n```js\ncontent.substring(0, 1500) + "…[truncated]"\n```';
    assert.strictEqual(stripTruncationEcho(inCode), inCode);

    // Nothing to strip is a no-op, including on empty input.
    assert.strictEqual(stripTruncationEcho('Alles gut.'), 'Alles gut.');
    assert.strictEqual(stripTruncationEcho(''), '');
});
