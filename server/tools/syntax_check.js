/* syntax_check — does this file even parse?
   The agent loop runs it on every file the model wrote or edited, before the
   reply is delivered, so code that cannot start is fixed while the model is
   still at it. Not a linter (see code_linter): only the checks that ship with
   the interpreters already on the machine, so a missing package cannot fail it.

     .js .mjs .cjs   node --check
     .py             python ast.parse (leaves no __pycache__ behind)
     .json           JSON.parse
     .sh .bash       bash -n
     .html .htm      every inline <script> block through node --check, with
                     the reported line mapped back to the HTML line

   Anything else is reported as skipped, never as an error. */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const lib = require('./_lib');

const name = 'syntax_check';

const schema = {
    type: 'function',
    function: {
        name,
        description: 'Parse-check source files without running them: JavaScript (node --check), Python (ast.parse), JSON, shell (bash -n) and the inline <script> blocks of HTML files. Returns per-file ok/error with the line number. Fast. It runs by itself on files you write with write_file and file_edit; call it for files that came about another way (a command, an archive). Not a linter: use code_linter for style and semantic issues.',
        parameters: {
            type: 'object',
            properties: {
                paths: { type: 'array', items: { type: 'string' }, description: 'Files to check (max 20). Unknown types are skipped, not failed.' },
            },
            required: ['paths'],
        },
    },
};

const MAX_FILES = 20;
const MAX_ERROR_CHARS = 600;
const CHECK_TIMEOUT_MS = 15000;

function langOf(file) {
    const ext = path.extname(file).toLowerCase();
    if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return 'javascript';
    if (ext === '.py') return 'python';
    if (ext === '.json') return 'json';
    if (ext === '.sh' || ext === '.bash') return 'shell';
    if (ext === '.html' || ext === '.htm') return 'html';
    return null;
}

// node --check prints "<file>:<line>\n<source>\n   ^\n\nSyntaxError: <msg>".
// Keep the message and the line; drop the caret art.
function parseNodeCheck(stderr, file) {
    const text = String(stderr || '');
    const lineMatch = text.match(new RegExp(`${file.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')}:(\\d+)`))
        || text.match(/:(\d+)\n/);
    const msg = (text.match(/^(SyntaxError|ReferenceError|TypeError|Error):\s*(.*)$/m) || [])[0] || text.trim().split('\n').pop() || 'syntax error';
    return { line: lineMatch ? Number(lineMatch[1]) : undefined, error: msg.slice(0, MAX_ERROR_CHARS) };
}

// Without a package.json next to it, older Node versions read a .js file as
// CommonJS and reject every import. That is not a mistake in the file.
const LOOKS_LIKE_MODULE = /import statement outside a module|Unexpected token 'export'|import\.meta|await is only valid/;

async function checkJavascriptSource(source, label, ext = '.js') {
    // node --check wants a file; a temp copy keeps the caller's path untouched
    // (and lets HTML script blocks reuse the same path).
    const tmp = path.join(os.tmpdir(), `tricorder-syntax-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`);
    fs.writeFileSync(tmp, source, 'utf8');
    try {
        const res = await lib.execFileP(process.execPath, ['--check', tmp], { timeout: CHECK_TIMEOUT_MS });
        if (res.code === 0) return { ok: true };
        if (ext === '.js' && LOOKS_LIKE_MODULE.test(res.stderr)) return await checkJavascriptSource(source, label, '.mjs');
        return { ok: false, ...parseNodeCheck(res.stderr.split(tmp).join(label), label) };
    } finally {
        try { fs.unlinkSync(tmp); } catch { /* best effort */ }
    }
}

async function checkJavascript(file) {
    const res = await lib.execFileP(process.execPath, ['--check', file], { timeout: CHECK_TIMEOUT_MS });
    if (res.code === 0) return { ok: true };
    if (LOOKS_LIKE_MODULE.test(res.stderr)) return checkJavascriptSource(fs.readFileSync(file, 'utf8'), file, '.mjs');
    return { ok: false, ...parseNodeCheck(res.stderr, file) };
}

const PY_PARSE = 'import ast,sys\np=sys.argv[1]\n'
    + 'try:\n    ast.parse(open(p,encoding="utf-8").read(),p)\n'
    + 'except SyntaxError as e:\n    print("%s:%s: %s"%(e.lineno,e.offset,e.msg)); sys.exit(1)\n';

async function checkPython(file, ctx) {
    const res = await lib.execFileP(lib.pythonBin(ctx), ['-c', PY_PARSE, file], { timeout: CHECK_TIMEOUT_MS });
    if (res.code === 0) return { ok: true };
    const out = (res.stdout || res.stderr || '').trim();
    const m = out.match(/^(\d+):(\d*):\s*(.*)$/m);
    return { ok: false, line: m ? Number(m[1]) : undefined, error: (m ? `SyntaxError: ${m[3]}` : out || 'syntax error').slice(0, MAX_ERROR_CHARS) };
}

function checkJson(file) {
    const text = fs.readFileSync(file, 'utf8');
    try { JSON.parse(text); return { ok: true }; } catch (e) {
        const msg = String(e.message);
        let line;
        // Older V8: "Unexpected token } in JSON at position 42" /
        // "... at line 3 column 8". Node 22: no position, but a context
        // snippet — `Unexpected token '}', ..."1,\n  "b": }\n" is not valid
        // JSON` — locate the snippet in the file and the token inside it.
        const lineCol = msg.match(/at line (\d+)/);
        const pos = Number((msg.match(/position (\d+)/) || [])[1]);
        if (lineCol) line = Number(lineCol[1]);
        else if (Number.isFinite(pos)) line = text.slice(0, pos).split('\n').length;
        else {
            const m = msg.match(/^Unexpected (?:token '(.)'|(end of JSON input)|non-whitespace character[^,]*|[^,]*),\s*(?:\.\.\.)?"([\s\S]*?)"(?:\.\.\.)? is not valid JSON/);
            if (m && m[2]) line = text.split('\n').length;
            else if (m && m[3]) {
                const snippet = m[3];
                const at = text.indexOf(snippet);
                if (at >= 0) {
                    const inSnip = m[1] ? snippet.indexOf(m[1]) : -1;
                    line = text.slice(0, at + (inSnip >= 0 ? inSnip : 0)).split('\n').length;
                }
            } else if (/end of JSON input/.test(msg)) line = text.split('\n').length;
        }
        return { ok: false, line, error: msg.slice(0, MAX_ERROR_CHARS) };
    }
}

async function checkShell(file) {
    const res = await lib.execFileP('bash', ['-n', file], { timeout: CHECK_TIMEOUT_MS });
    if (res.code === 0) return { ok: true };
    const text = (res.stderr || '').trim();
    const m = text.match(/line (\d+):\s*(.*)/);
    return { ok: false, line: m ? Number(m[1]) : undefined, error: (m ? m[2] : text || 'syntax error').slice(0, MAX_ERROR_CHARS) };
}

// Inline scripts only: <script> with no src and a JavaScript (or absent)
// type. JSON/importmap/template blocks are not JavaScript and are skipped.
const SCRIPT_RE = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
function inlineScripts(html) {
    const out = [];
    let m;
    while ((m = SCRIPT_RE.exec(html)) !== null) {
        const attrs = m[1] || '';
        if (/\bsrc\s*=/i.test(attrs)) continue;
        const type = (attrs.match(/\btype\s*=\s*["']?([^"'\s>]+)/i) || [])[1];
        if (type && !/^(text\/javascript|application\/javascript|module|text\/ecmascript)$/i.test(type)) continue;
        const startLine = html.slice(0, m.index + m[0].indexOf(m[2])).split('\n').length;
        out.push({ source: m[2], startLine, module: /^module$/i.test(type || '') });
    }
    return out;
}

async function checkHtml(file) {
    const html = fs.readFileSync(file, 'utf8');
    const opens = (html.match(/<script\b[^>]*>/gi) || []).length;
    const closes = (html.match(/<\/script\s*>/gi) || []).length;
    if (opens !== closes) {
        return { ok: false, error: `unbalanced <script> tags: ${opens} opening, ${closes} closing (a truncated or unterminated script block)` };
    }
    const scripts = inlineScripts(html);
    for (let i = 0; i < scripts.length; i++) {
        const s = scripts[i];
        const r = await checkJavascriptSource(s.source, `${file} <script #${i + 1}>`, s.module ? '.mjs' : '.js');
        if (!r.ok) {
            const line = r.line ? r.line + s.startLine - 1 : undefined;
            return { ok: false, line, error: `inline <script> #${i + 1}: ${r.error}` };
        }
    }
    return { ok: true, scripts: scripts.length };
}

async function checkOne(file, ctx) {
    const lang = langOf(file);
    // These are JSON with comments by convention.
    if (/^([jt]sconfig.*|settings|launch|tasks|extensions)\.json$/i.test(path.basename(file))) return { path: file, lang, ok: true, skipped: 'may contain comments' };
    if (!lang) return { path: file, lang: null, ok: true, skipped: 'no checker for this file type' };
    let r;
    try {
        if (lang === 'javascript') r = await checkJavascript(file);
        else if (lang === 'python') r = await checkPython(file, ctx);
        else if (lang === 'json') r = checkJson(file);
        else if (lang === 'shell') r = await checkShell(file);
        else r = await checkHtml(file);
    } catch (e) {
        // A missing interpreter is a "could not check", never a syntax error
        // pinned on the model's code.
        return { path: file, lang, ok: true, skipped: `checker unavailable: ${e.message}` };
    }
    return { path: file, lang, ...r };
}

async function execute(args = {}, ctx = {}) {
    const raw = Array.isArray(args.paths) ? args.paths : (args.path ? [args.path] : []);
    if (!raw.length) throw new lib.ToolError('paths is required (array of files)', 'MISSING_PARAM');
    const files = raw.slice(0, MAX_FILES).map((p) => lib.resolvePath(ctx, p, { required: true, mustExist: true, label: 'path' }));
    const results = [];
    for (const f of files) results.push(await checkOne(f, ctx));
    const failed = results.filter((r) => !r.ok);
    return {
        ok: failed.length === 0,
        checked: results.filter((r) => !r.skipped).length,
        failed: failed.length,
        truncated: raw.length > MAX_FILES ? raw.length - MAX_FILES : 0,
        results,
    };
}

module.exports = { name, schema, execute, _inlineScripts: inlineScripts };
