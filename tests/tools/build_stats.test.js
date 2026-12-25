'use strict';

// Guards the per-turn inference stats (js/llm.js buildStats).
//
// A turn is not one request. The native agent loop runs a round per tool
// batch — model → tool calls → results → model again — and each round is its
// own HTTP stream with its own usage report. Two things were counted as if
// the turn were a single request:
//
//   tokens — only the LAST round's usage was kept, so a turn that reasoned,
//     searched the web and then wrote the answer reported the answer's tokens
//     as the whole turn's output.
//   time  — the rate divided by the turn's WALL CLOCK, which includes every
//     tool execution and every prompt re-processing gap between rounds, and
//     (for a reasoning model) opened its window at the first VISIBLE token
//     while the token count included all the reasoning that came before it.
//
// Both errors are unbounded: the more tools a turn uses and the longer it
// thinks, the further the reported t/s drifts from what the backend prints.
//
// buildStats is lifted out of the llm.js IIFE and evaluated against stubbed
// module state — llm.js touches the DOM and network on load.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function loadBuildStats() {
    const lines = fs.readFileSync(path.join(__dirname, '..', '..', 'js', 'llm.js'), 'utf8').split('\n');
    const start = lines.findIndex(l => l.startsWith('    function buildStats('));
    assert.ok(start !== -1, 'buildStats found in js/llm.js');
    const end = lines.findIndex((l, i) => i > start && l === '    }');
    assert.ok(end !== -1, 'buildStats closing brace found');

    const sandbox = {
        console,
        Date,
        Math,
        // Module state buildStats reads and writes.
        _sessionPromptTokens: 0,
        _sessionCompletionTokens: 0,
        _tokenEstimateRatio: 1,
        _contextLength: 32768,
        // The clamped max_tokens of the last request, reported alongside a
        // truncated reply so the notice can name the ceiling it hit.
        _lastMaxTokens: 0,
        // ...and whether the per-turn thinking budget set that ceiling
        // (the notice recommends a different fix then).
        _lastMaxTokensBudgeted: false,
        _lastPromptBreakdown: null,
        settings: { debugPromptTokens: false },
        estimateHistoryTokens: () => 0,
    };
    vm.createContext(sandbox);
    vm.runInContext(`${lines.slice(start, end + 1).join('\n')}\nthis.buildStats = buildStats;`, sandbox);
    return sandbox;
}

// A turn: starts at t0, first token 2s in, ends now. Of the elapsed time only
// `genMs` was spent generating — the rest was tools and re-prefill.
function turnStats(sb, { elapsedMs, ttftMs, tokenCount, usage, turn }) {
    const now = Date.now();
    return sb.buildStats(now - elapsedMs, now - elapsedMs + ttftMs, tokenCount, usage, null, turn);
}

test('a multi-round turn reports every round of tokens, not just the last', () => {
    const sb = loadBuildStats();
    // Four rounds: 1200 + 800 + 300 + 700 reasoning/answer tokens = 3000.
    const s = turnStats(sb, {
        elapsedMs: 60000, ttftMs: 2000, tokenCount: 400,
        usage: { completion_tokens: 700, prompt_tokens: 9000 },
        turn: { completionTokens: 3000, genMs: 30000, complete: true },
    });
    assert.strictEqual(s.tokens, 3000, 'the turn total, not the final round');
    assert.strictEqual(s.turnCompletionTokens, 3000);
    assert.strictEqual(s.completionTokens, 700, 'the last round stays available separately');
});

test('the rate divides by generating time, not by the turn wall clock', () => {
    const sb = loadBuildStats();
    // 3000 tokens generated across 30s of actual generation, inside a 60s turn
    // whose other 30s went to tool calls. 100 t/s, not 50.
    const s = turnStats(sb, {
        elapsedMs: 60000, ttftMs: 2000, tokenCount: 400,
        usage: { completion_tokens: 700, prompt_tokens: 9000 },
        turn: { completionTokens: 3000, genMs: 30000, complete: true },
    });
    assert.strictEqual(s.genMs, 30000);
    assert.strictEqual(s.tokPerSec, 100);
});

test('a tool-heavy turn no longer under-reports the model as an order slower', () => {
    const sb = loadBuildStats();
    // The shape that made this visible: 79s of turn, most of it tool calls and
    // re-prefill, 5s of generation producing 425 tokens. 85 t/s is the model's
    // real speed; the old accounting divided the LAST round's tokens by the
    // whole 79s and printed single digits.
    const s = turnStats(sb, {
        elapsedMs: 79000, ttftMs: 1500, tokenCount: 120,
        usage: { completion_tokens: 200, prompt_tokens: 12000 },
        turn: { completionTokens: 425, genMs: 5000, complete: true },
    });
    assert.strictEqual(s.tokPerSec, 85);
    const oldWay = 200 / 79;   // last round's tokens over the wall clock
    assert.ok(s.tokPerSec > oldWay * 10, `still under-reporting: ${s.tokPerSec} vs ${oldWay}`);
});

test('an incomplete usage report is not trusted as a turn total', () => {
    const sb = loadBuildStats();
    // A proxy answered only some rounds with usage. Summing those would be a
    // confident undercount, so the whole-turn char estimate is used instead —
    // partial truth about some rounds is worse than a calibrated guess about
    // all of them.
    const s = turnStats(sb, {
        elapsedMs: 60000, ttftMs: 2000, tokenCount: 400,
        usage: { completion_tokens: 700, prompt_tokens: 9000 },
        turn: { completionTokens: 1400, genMs: 20000, estimatedTokens: 2900, complete: false },
    });
    assert.strictEqual(s.tokens, 2900);
    assert.strictEqual(s.turnCompletionTokens, 0, 'nothing authoritative to report');
    // The timing is still per-round and still correct — it does not depend on
    // the backend reporting usage at all.
    assert.strictEqual(s.genMs, 20000);
});

// The gateway shape: stream_options.include_usage is requested, but the
// proxy forwards no usage block. tokenCount counts SSE deltas of visible text
// only, so on a turn that reasoned for most of its output it reads a small
// fraction of the truth. The calibrated char estimate covers both channels.
test('a proxy that never reports usage falls back to the calibrated estimate', () => {
    const sb = loadBuildStats();
    const s = turnStats(sb, {
        elapsedMs: 60000, ttftMs: 2000, tokenCount: 400,
        usage: null,
        turn: { completionTokens: 0, genMs: 20000, estimatedTokens: 2900, complete: false },
    });
    assert.strictEqual(s.tokens, 2900, 'not the 400 visible-text deltas');
    assert.strictEqual(s.tokPerSec, 145);
    assert.strictEqual(s.promptTokens, 0);
});

test('with neither usage nor an estimate the delta count is the last resort', () => {
    const sb = loadBuildStats();
    const s = turnStats(sb, {
        elapsedMs: 60000, ttftMs: 2000, tokenCount: 400,
        usage: null,
        turn: { completionTokens: 0, genMs: 20000, estimatedTokens: 0, complete: false },
    });
    assert.strictEqual(s.tokens, 400);
    assert.strictEqual(s.tokPerSec, 20);
});

test('the single-request path keeps working without turn totals', () => {
    const sb = loadBuildStats();
    const now = Date.now();
    const s = sb.buildStats(now - 10000, now - 8000, 250, { completion_tokens: 800, prompt_tokens: 500 });
    assert.strictEqual(s.tokens, 800);
    assert.strictEqual(s.turnCompletionTokens, 0);
    assert.ok(s.tokPerSec > 90 && s.tokPerSec < 110, `~800 tokens over ~8s, got ${s.tokPerSec}`);
});

test('the session completion counter accumulates the turn, not the last round', () => {
    const sb = loadBuildStats();
    turnStats(sb, {
        elapsedMs: 60000, ttftMs: 2000, tokenCount: 400,
        usage: { completion_tokens: 700, prompt_tokens: 9000 },
        turn: { completionTokens: 3000, genMs: 30000, complete: true },
    });
    assert.strictEqual(sb._sessionCompletionTokens, 3000,
        'every intermediate round used to be dropped from the session total');
});

test('ttft is measured from the turn start to the first token', () => {
    const sb = loadBuildStats();
    const s = turnStats(sb, {
        elapsedMs: 60000, ttftMs: 2000, tokenCount: 400,
        usage: { completion_tokens: 700, prompt_tokens: 9000 },
        turn: { completionTokens: 3000, genMs: 30000, complete: true },
    });
    assert.ok(Math.abs(s.ttftMs - 2000) < 50, `ttft ${s.ttftMs}`);
    assert.ok(Math.abs(s.totalMs - 60000) < 50, `totalMs ${s.totalMs}`);
});

// llama.cpp prints the ground truth per request:
//   prompt processing, n_tokens = 11000, t = 3.67 s / 2998.78 tokens per second
//   n_gen = 236, tg = 78.20 t/s
// Prefill is 11,000 tokens in 3.67s — 38x the generation rate. Any of it
// leaking into either side of the division wrecks the figure, so this pins
// that the reported rate tracks `tg` and not the prompt-processing pass.
test('prefill is outside the rate on both sides of the division', () => {
    const sb = loadBuildStats();
    const now = Date.now();
    // One request: 3.67s of prefill, then 236 tokens generated over ~3.02s.
    // The window opens at the first GENERATED token, so it spans generation
    // only; usage.completion_tokens is generation only by definition.
    const s = sb.buildStats(now - 6690, now - 3020, 100,
        { completion_tokens: 236, prompt_tokens: 11000, total_tokens: 11236 }, null,
        { completionTokens: 236, rateTokens: 236, genMs: 3018, estimatedTokens: 900, complete: true });
    assert.strictEqual(s.tokens, 236, 'the 11k prompt tokens are not output');
    assert.ok(Math.abs(s.tokPerSec - 78.2) < 1.5, `expected ~78.2 t/s (llama.cpp tg), got ${s.tokPerSec}`);
    // What it would read if prefill were folded in either way.
    assert.ok(s.tokPerSec < 200, 'prompt tokens must not inflate the rate');
    assert.ok(s.tokPerSec > 40, 'prefill time must not deflate it');
});

// A coding round: the model writes a file through a native tool call, so the
// bulk of the round's output is tool-call arguments. Those tokens are in
// usage; if the turn's timing misses the round entirely (a backend that
// buffers the arguments whole) they must not divide by the other rounds'
// time — that reported speeds the model never ran at.
test('a buffered tool-call round adds to the total but not to the rate', () => {
    const sb = loadBuildStats();
    const now = Date.now();
    // Round 1: 400 tokens of reasoning over 5s (timed).
    // Round 2: 2,000 tokens of write_file arguments, arrived buffered (untimed).
    const s = sb.buildStats(now - 30000, now - 28000, 150,
        { completion_tokens: 2000, prompt_tokens: 9000 }, null,
        { completionTokens: 2400, rateTokens: 400, genMs: 5000, estimatedTokens: 2300, complete: true });
    assert.strictEqual(s.tokens, 2400, 'the whole turn is still counted');
    assert.strictEqual(s.tokPerSec, 80, '400 timed tokens over 5s, not 2400 over 5s');
});

// ── The engine's own measurement ────────────────────────────
//
// Everything above computes the turn from what the client could observe. But
// llama.cpp measures the same turn itself and reports it as a `timings` object
// per round — cache_n, prompt_n/prompt_ms, predicted_n/predicted_ms,
// draft_n/draft_n_accepted — and the numbers are not equivalent:
//
//   predicted_ms is the decode loop alone. The client's window is first-token
//   to last-token as seen through an SSE stream, a Node/browser event loop, a
//   Tricorder proxy and a model gateway. Every one of those adds time the
//   model was not generating, and all of it lands in the denominator.
//
//   predicted_n is the exact token count. tokenCount counts SSE deltas of
//   visible text; the char estimate divides by a chars-per-token learned from
//   the last turn. Neither is the number the engine has sitting in a counter.
//
// So when the timings are there they win, and when they cover only some of the
// turn's rounds they are discarded whole rather than summed into a confident
// undercount — the same rule the usage totals follow.

// A turn's worth of measured rounds, as noteTimings() accumulates them.
function measured({ tokens, ms, promptTokens = 0, promptMs = 0, cachedTokens = 0,
                    draftTokens = 0, draftAccepted = 0, complete = true }) {
    return { tokens, ms, promptTokens, promptMs, cachedTokens, draftTokens, draftAccepted, complete };
}

test('the engine-measured rate wins over the client stopwatch', () => {
    const sb = loadBuildStats();
    // The client saw 3000 tokens across a 30s window. The engine says it spent
    // 24s decoding them — the other 6s were SSE, proxy and event-loop latency
    // that the client cannot subtract but the engine never counted.
    const s = turnStats(sb, {
        elapsedMs: 60000, ttftMs: 2000, tokenCount: 400,
        usage: { completion_tokens: 700, prompt_tokens: 9000 },
        turn: {
            completionTokens: 3000, genMs: 30000, rateTokens: 3000, complete: true,
            timings: measured({ tokens: 3000, ms: 24000 }),
        },
    });
    assert.strictEqual(s.measured, true);
    assert.strictEqual(s.tokPerSec, 125, 'the engine measured 3000 / 24s');
    assert.strictEqual(s.tokens, 3000);
    // The client's own window is still reported — it is what the elapsed
    // clock on screen is built from — it just no longer sets the rate.
    assert.strictEqual(s.genMs, 30000);
});

test('measured timings cover rounds whose usage a proxy dropped', () => {
    const sb = loadBuildStats();
    // Usage came back for only some rounds, so completionTokens is not
    // trustworthy as a turn total — but every round reported timings, and
    // those are complete.
    const s = turnStats(sb, {
        elapsedMs: 60000, ttftMs: 2000, tokenCount: 400,
        usage: { completion_tokens: 700, prompt_tokens: 9000 },
        turn: {
            completionTokens: 1400, genMs: 20000, estimatedTokens: 2900, complete: false,
            timings: measured({ tokens: 3110, ms: 20500 }),
        },
    });
    assert.strictEqual(s.tokens, 3110, 'not the 2900 char estimate');
    assert.strictEqual(s.turnCompletionTokens, 3110, 'measured coverage is authoritative coverage');
    assert.ok(Math.abs(s.tokPerSec - 151.7) < 0.2, `got ${s.tokPerSec}`);
});

test('timings covering only part of a turn are discarded, not summed', () => {
    const sb = loadBuildStats();
    // Half the rounds reported. Adding them up would report a turn that
    // generated 1200 tokens as if that were all of it — the same confident
    // undercount the usage rule exists to prevent.
    const s = turnStats(sb, {
        elapsedMs: 60000, ttftMs: 2000, tokenCount: 400,
        usage: { completion_tokens: 700, prompt_tokens: 9000 },
        turn: {
            completionTokens: 3000, genMs: 30000, rateTokens: 3000, complete: true,
            timings: measured({ tokens: 1200, ms: 9000, complete: false }),
        },
    });
    assert.strictEqual(s.measured, false);
    assert.strictEqual(s.tokens, 3000, 'falls back to the complete usage total');
    assert.strictEqual(s.tokPerSec, 100, 'and to the client window');
});

test('a zeroed timings object never replaces a working measurement', () => {
    const sb = loadBuildStats();
    // A backend that emits the object but never fills it (or a proxy that
    // merges streams and resets it) must not pin the rate at zero.
    const s = turnStats(sb, {
        elapsedMs: 60000, ttftMs: 2000, tokenCount: 400,
        usage: { completion_tokens: 700, prompt_tokens: 9000 },
        turn: {
            completionTokens: 3000, genMs: 30000, rateTokens: 3000, complete: true,
            timings: measured({ tokens: 0, ms: 0 }),
        },
    });
    assert.strictEqual(s.measured, false);
    assert.strictEqual(s.tokPerSec, 100);
});

test('prompt processing and cache reuse are reported separately from decode', () => {
    const sb = loadBuildStats();
    // An agent turn re-prefills between rounds. 11,000 of the prompt came out
    // of the KV cache and 1,400 had to be processed — which is the whole
    // explanation for a TTFT that looks like a slow model from outside.
    const s = turnStats(sb, {
        elapsedMs: 60000, ttftMs: 2000, tokenCount: 400,
        usage: { completion_tokens: 700, prompt_tokens: 12400 },
        turn: {
            completionTokens: 3000, genMs: 30000, rateTokens: 3000, complete: true,
            timings: measured({
                tokens: 3000, ms: 24000,
                promptTokens: 1400, promptMs: 500, cachedTokens: 11000,
            }),
        },
    });
    assert.strictEqual(s.promptProcessedTokens, 1400);
    assert.strictEqual(s.cachedTokens, 11000);
    assert.strictEqual(s.promptPerSec, 2800, '1400 tokens in 0.5s');
    // Prompt processing must stay out of the decode rate on both sides.
    assert.strictEqual(s.tokPerSec, 125);
});

test('speculative decoding reports its real acceptance rate', () => {
    const sb = loadBuildStats();
    // The draft/MTP acceptance rate decides whether the assistant model is
    // buying speed or burning VRAM. It is measured per turn here rather than
    // assumed from a number someone once observed.
    const s = turnStats(sb, {
        elapsedMs: 30000, ttftMs: 1000, tokenCount: 200,
        usage: { completion_tokens: 1000, prompt_tokens: 4000 },
        turn: {
            completionTokens: 1000, genMs: 10000, rateTokens: 1000, complete: true,
            timings: measured({ tokens: 1000, ms: 8000, draftTokens: 800, draftAccepted: 600 }),
        },
    });
    assert.strictEqual(s.draftTokens, 800);
    assert.strictEqual(s.draftAccepted, 600);
    assert.strictEqual(s.draftAcceptRate, 0.75);
});

test('a backend that reports no timings is unaffected', () => {
    const sb = loadBuildStats();
    const s = turnStats(sb, {
        elapsedMs: 60000, ttftMs: 2000, tokenCount: 400,
        usage: { completion_tokens: 700, prompt_tokens: 9000 },
        turn: { completionTokens: 3000, genMs: 30000, rateTokens: 3000, complete: true },
    });
    assert.strictEqual(s.measured, false);
    assert.strictEqual(s.tokPerSec, 100);
    assert.strictEqual(s.promptPerSec, 0);
    assert.strictEqual(s.draftAcceptRate, null);
});

// ── TTFT breakdown ─────────────────────────────────────────────────────────
// Round 1's engine timings are what the operator actually waited for before
// the first token; the turn-summed timings mix in every later round's
// re-prefill. cache_n is the per-turn verdict on the prefix cache.

test('TTFT breakdown comes from round-1 timings alone', () => {
    const sb = loadBuildStats();
    const s = turnStats(sb, {
        elapsedMs: 60000, ttftMs: 9000, tokenCount: 400,
        usage: { prompt_tokens: 20000, completion_tokens: 400 },
        turn: {
            completionTokens: 400, genMs: 10000, complete: true,
            firstRound: { prompt_ms: 8200, prompt_n: 18900, cache_n: 210, predicted_n: 50, predicted_ms: 500 },
        },
    });
    assert.strictEqual(s.ttftPromptMs, 8200);
    assert.strictEqual(s.ttftPromptTokens, 18900);
    assert.strictEqual(s.ttftCachedTokens, 210);
});

test('TTFT breakdown defaults to 0 when round 1 reported no timings', () => {
    const sb = loadBuildStats();
    const s = turnStats(sb, {
        elapsedMs: 60000, ttftMs: 2000, tokenCount: 400,
        usage: { prompt_tokens: 900, completion_tokens: 400 },
        turn: { completionTokens: 400, genMs: 10000, complete: true },
    });
    assert.strictEqual(s.ttftPromptMs, 0);
    assert.strictEqual(s.ttftPromptTokens, 0);
    assert.strictEqual(s.ttftCachedTokens, 0);
});
