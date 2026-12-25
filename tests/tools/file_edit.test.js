'use strict';
// file_edit places text literally and where it belongs (server/file-edit.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { applyEdit } = require('../../server/file-edit');
const FILE = 'class A:\n    def price(self):\n        return self.p\n\n    def total(self):\n        return sum(self.p)\n';

test('the new text is literal: $ has no meaning in it', () => {
    const src = "const label = 'x';\nconst rest = 1;\n";
    for (const now of ["const label = '$' + price;", 'const label = "$&$$";', 'const label = `$1 $` ${x}`;', "s.replace(/a/, '$<n>');"]) {
        assert.equal(applyEdit(src, "const label = 'x';", now).text, `${now}\nconst rest = 1;\n`, now);
        assert.equal(applyEdit('a b a', 'a', now, true).text, `${now} b ${now}`);
    }
});

test('an edit that only differs in its indentation lands at its one place, with the indentation of the file', () => {
    const r = applyEdit(FILE, 'def price(self):\n    return self.p\n', 'def price(self):\n    if not self.p:\n        return 0\n    return self.p\n');
    assert.equal(r.text, FILE.replace('        return self.p\n', '        if not self.p:\n            return 0\n        return self.p\n')); assert.match(r.note, /lines 2 to 3/);
    const deeper = applyEdit(FILE, '            return sum(self.p)', '            return sum(self.p) or 0'); assert.match(deeper.text, /\n {8}return sum\(self\.p\) or 0\n$/);
});

test('it never guesses between places, nor over a different text', () => {
    const twice = 'if a:\n    go()\nif b:\n        go()\n';
    assert.throws(() => applyEdit(twice, '  go()\n  x', 'y'), /not found/);
    assert.throws(() => applyEdit('  go();\n    go();\n', '\tgo();', 'x'), /not found[\s\S]*2 places/);
    assert.throws(() => applyEdit('a\na\n', 'a', 'b'), /appears 2 times/);
    assert.throws(() => applyEdit(FILE, '    def price(self):\n        return self.q', 'x'), e => /lines 2 to 4/.test(e.message) && /return self\.p/.test(e.message) && /Not in the file: return self\.q/.test(e.message));
    assert.throws(() => applyEdit(FILE, 'something else entirely', 'x'), /Read the file again/);
});

test('the tool uses it', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../server.js'), 'utf8');
    assert.match(source, /applyEdit\(original, args\.old_string, args\.new_string/);
    assert.doesNotMatch(source, /\.replace\(args\.old_string, args\.new_string\)/);
    assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '../../js/llm.js'), 'utf8'), /\.replace\(args\.old_string, args\.new_string\)/, 'the copy in the browser as well');
});
