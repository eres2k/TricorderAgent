'use strict';

// End-to-end sqlite_manager roundtrip through the Python stdlib sqlite3
// implementation. Skips cleanly when no Python interpreter is available.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const registry = require('../../server/tools');
const lib = require('../../server/tools/_lib');

const PY = process.env.TRICORDER_PYTHON || (process.platform === 'win32' ? 'py' : 'python3');
const hasPython = (() => {
    try { return spawnSync(PY, ['--version'], { stdio: 'ignore' }).status === 0; } catch { return false; }
})();
const skip = hasPython ? false : 'python interpreter not available';

let dir;
let db;

before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tricorder-sqlite-'));
    db = path.join(dir, 'test.db');
});
after(() => {
    lib._killPyWorker();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('create_table + insert + query roundtrip', { skip }, async () => {
    const ct = await registry.execute('sqlite_manager', { db_path: db, action: 'create_table', table: 'users', data: { id: 'INTEGER PRIMARY KEY', name: 'TEXT' } });
    assert.strictEqual(ct.ok, true, JSON.stringify(ct));
    const ins = await registry.execute('sqlite_manager', { db_path: db, action: 'insert', table: 'users', data: { name: 'Ada' } });
    assert.strictEqual(ins.ok, true, JSON.stringify(ins));
    assert.ok(ins.lastRowId >= 1);
    const q = await registry.execute('sqlite_manager', { db_path: db, action: 'execute_query', query: 'SELECT name FROM users WHERE name = ?', params: ['Ada'] });
    assert.strictEqual(q.ok, true, JSON.stringify(q));
    assert.deepStrictEqual(q.rows, [{ name: 'Ada' }]);
});

test('export_csv writes a header + data row', { skip }, async () => {
    const csv = path.join(dir, 'users.csv');
    const r = await registry.execute('sqlite_manager', { db_path: db, action: 'export_csv', table: 'users', csv_path: csv });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    const text = fs.readFileSync(csv, 'utf8').trim().split(/\r?\n/);
    assert.strictEqual(text[0], 'id,name');
    assert.match(text[1], /Ada/);
});

test('backup via target_path produces an identical queryable db', { skip }, async () => {
    const bak = path.join(dir, 'copy.db');
    const r = await registry.execute('sqlite_manager', { db_path: db, action: 'backup', target_path: bak });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.backup, bak);
    assert.ok(fs.existsSync(bak));
    const q = await registry.execute('sqlite_manager', { db_path: bak, action: 'execute_query', query: 'SELECT COUNT(*) AS n FROM users' });
    assert.strictEqual(q.rows[0].n, 1);
});

test('backup still honours the legacy csv_path alias', { skip }, async () => {
    const bak = path.join(dir, 'legacy.db');
    const r = await registry.execute('sqlite_manager', { db_path: db, action: 'backup', csv_path: bak });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.backup, bak);
    assert.ok(fs.existsSync(bak));
});

test('import_csv without csv_path is a structured MISSING_PARAM', async () => {
    const r = await registry.execute('sqlite_manager', { db_path: db, action: 'import_csv', table: 'users' });
    assert.strictEqual(r.code, 'MISSING_PARAM');
});
