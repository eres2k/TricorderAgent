'use strict';

// Exercises the persistent Python worker in _lib.runPython: process reuse,
// error mapping, truncation reporting and recovery after a failed snippet.
// Skips cleanly when no Python interpreter is available.
const { test, after } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const lib = require('../../server/tools/_lib');

const PY = process.env.TRICORDER_PYTHON || (process.platform === 'win32' ? 'py' : 'python3');
const hasPython = (() => {
    try { return spawnSync(PY, ['--version'], { stdio: 'ignore' }).status === 0; } catch { return false; }
})();
const skip = hasPython ? false : 'python interpreter not available';
// Tests that assert worker reuse/restart are meaningless with the worker off.
const workerSkip = skip || (process.env.TRICORDER_PY_WORKER === '0' ? 'python worker disabled' : false);

after(() => lib._killPyWorker());

const PID_SNIPPET = [
    'import sys, json, os',
    'd = json.load(sys.stdin)',
    'print(json.dumps({"ok": True, "echo": d["v"], "pid": os.getpid()}))',
].join('\n');

test('worker is reused across calls (imports stay cached)', { skip: workerSkip }, async () => {
    const a = await lib.runPython(PID_SNIPPET, { input: { v: 1 } });
    const b = await lib.runPython(PID_SNIPPET, { input: { v: 2 } });
    assert.strictEqual(a.echo, 1);
    assert.strictEqual(b.echo, 2);
    assert.strictEqual(a.pid, b.pid, 'both calls ran in the same worker process');
    assert.ok(lib._pyWorkerAlive());
});

test('ModuleNotFoundError maps to MODULE_NOT_FOUND with an install hint', { skip }, async () => {
    await assert.rejects(
        () => lib.runPython('import definitely_not_a_module_xyz', { requires: { definitely_not_a_module_xyz: 'some-pkg' } }),
        (e) => e.code === 'MODULE_NOT_FOUND' && /pip install some-pkg/.test(e.message),
    );
});

test('a failing snippet does not poison the worker for the next call', { skip }, async () => {
    await assert.rejects(
        () => lib.runPython('raise RuntimeError("boom")'),
        (e) => e.code === 'PYTHON_ERROR' && /boom/.test(e.message),
    );
    const ok = await lib.runPython(PID_SNIPPET, { input: { v: 3 } });
    assert.strictEqual(ok.echo, 3);
});

test('oversized stdout raises OUTPUT_TRUNCATED instead of BAD_OUTPUT', { skip }, async () => {
    await assert.rejects(
        () => lib.runPython('print("x" * 10000)', { maxBuffer: 1000 }),
        (e) => e.code === 'OUTPUT_TRUNCATED',
    );
});

test('a slow snippet times out and the worker restarts afterwards', { skip: workerSkip }, async () => {
    await assert.rejects(
        () => lib.runPython('import time\ntime.sleep(5)', { timeout: 300 }),
        (e) => e.code === 'TIMEOUT',
    );
    assert.ok(!lib._pyWorkerAlive(), 'worker was killed on timeout');
    const ok = await lib.runPython(PID_SNIPPET, { input: { v: 4 }, timeout: 10000 });
    assert.strictEqual(ok.echo, 4, 'a fresh worker serves the next call');
});
