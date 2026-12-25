'use strict';
/* Which command lines run_command, agent_spawn and scheduled tasks accept.

   This is a guard rail, not the security boundary: `bash -c '…'` and `python -c
   '…'` are on the list and can already do anything the account can do. What it
   is for is telling a model clearly that it typed something that is not a
   command, before a shell turns it into a confusing error.

     isCommandAllowed(line)         one command line, pipes and chains included
     shellWrapPlan(text)            how to run what is really shell script
     commandNotAllowedMessage(line) why it was turned down, and what to do

   Operators can add names: TRICORDER_ALLOWED_COMMANDS=pypy,my-tool */

const IS_WINDOWS = process.platform === 'win32';

const ALLOWED_COMMANDS = new Set([
    // ── System / host info ──────────────────────────────────────────────
    'whoami', 'hostname', 'hostnamectl', 'uptime', 'date', 'cal', 'uname', 'arch',
    'lsb_release', 'lscpu', 'lsblk', 'blkid', 'lsusb', 'lspci', 'lsmem', 'free', 'top',
    'htop', 'vmstat', 'iostat', 'mpstat', 'sar', 'dmesg', 'sensors', 'nvidia-smi',
    'rocm-smi', 'getconf', 'locale', 'printenv', 'env', 'id', 'groups', 'who', 'w',
    'last', 'tty', 'timedatectl', 'systeminfo', 'ver', 'set', 'wmic', 'reg', 'sc',
    // ── Processes / services ────────────────────────────────────────────
    'ps', 'pgrep', 'pidof', 'lsof', 'pmap', 'tasklist', 'taskkill', 'kill', 'killall',
    'docker', 'docker-compose', 'podman', 'kubectl', 'systemctl', 'service',
    'journalctl', 'launchctl',
    // ── Networking ──────────────────────────────────────────────────────
    'ip', 'ifconfig', 'ipconfig', 'netstat', 'ss', 'ping', 'traceroute', 'tracert',
    'nslookup', 'dig', 'host', 'whois', 'arp', 'route', 'getent', 'mtr', 'nc', 'ncat',
    'ssh', 'scp', 'sftp', 'rsync', 'ssh-keygen', 'ssh-keyscan', 'nmap',
    // ── Filesystem (read) ───────────────────────────────────────────────
    'ls', 'dir', 'tree', 'pwd', 'realpath', 'readlink', 'dirname', 'basename', 'stat',
    'file', 'du', 'df', 'find', 'locate', 'which', 'where', 'whereis', 'type',
    'cat', 'tac', 'head', 'tail', 'wc', 'nl', 'mountpoint',
    // ── Filesystem (write / mutate) ─────────────────────────────────────
    'mkdir', 'rmdir', 'rm', 'cp', 'mv', 'ln', 'touch', 'chmod', 'chown', 'chgrp',
    'truncate', 'install', 'mktemp', 'sync', 'shred', 'rename', 'patch',
    // Windows file builtins (run through the cmd.exe wrapper exec() provides)
    'copy', 'move', 'del', 'erase', 'ren', 'md', 'rd', 'xcopy', 'robocopy', 'attrib',
    'fc', 'comp', 'mklink',
    // ── Text processing ─────────────────────────────────────────────────
    'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'awk', 'gawk', 'sed', 'sort', 'uniq',
    'cut', 'tr', 'diff', 'cmp', 'comm', 'join', 'paste', 'rev', 'column', 'fold', 'fmt',
    'expand', 'unexpand', 'tee', 'xargs', 'echo', 'printf', 'seq', 'findstr',
    'jq', 'yq', 'xxd', 'od', 'hexdump', 'strings', 'base64', 'base32',
    'md5sum', 'sha1sum', 'sha256sum', 'sha512sum', 'cksum', 'b2sum', 'certutil',
    // ── Archive / compression ───────────────────────────────────────────
    'tar', 'zip', 'unzip', 'gzip', 'gunzip', 'zcat', 'bzip2', 'bunzip2', 'xz', 'unxz',
    'zstd', 'lz4', '7z', '7za', 'cpio', 'compress',
    // ── Fetch / transfer ────────────────────────────────────────────────
    'curl', 'wget', 'http', 'https', 'aria2c', 'hf', 'huggingface-cli', 'ollama',
    // ── Job control and shell no-ops ────────────────────────────────────
    // The wrappers are judged by the command they run (WRAPPER_COMMANDS below).
    // `true`, `test` and friends run nothing themselves, but without them a
    // line as ordinary as `ls dir 2>/dev/null || true` was turned down.
    'sudo', 'doas', 'nohup', 'setsid', 'nice', 'ionice', 'stdbuf', 'timeout',
    'time', 'flock', 'sleep', 'crontab', 'pkill', 'logger', 'renice',
    'true', 'false', ':', 'test',
    // ── Version control ─────────────────────────────────────────────────
    'git', 'git-lfs', 'gh', 'svn', 'hg',
    // ── Languages / runtimes / build ────────────────────────────────────
    'node', 'npm', 'npx', 'yarn', 'pnpm', 'bun', 'deno', 'tsc', 'ts-node',
    'python', 'python3', 'py', 'pyw', 'pip', 'pip3', 'pipx', 'poetry', 'pytest', 'conda', 'uv',
    'ruby', 'gem', 'bundle', 'rake', 'perl', 'php', 'composer', 'lua',
    'go', 'gofmt', 'rustc', 'cargo', 'rustup', 'java', 'javac', 'kotlin', 'mvn', 'gradle',
    'dotnet', 'make', 'cmake', 'ninja', 'gcc', 'g++', 'cc', 'clang', 'clang++', 'ld',
    'pkg-config', 'rscript', 'julia', 'swift', 'swiftc',
    // ── Linters / formatters / test runners ─────────────────────────────
    'eslint', 'prettier', 'jest', 'mocha', 'vitest', 'ruff', 'black', 'flake8', 'mypy',
    'pylint', 'isort', 'shellcheck',
    // ── Cloud / devops CLIs ─────────────────────────────────────────────
    'helm', 'terraform', 'ansible', 'vagrant', 'aws', 'gcloud', 'az', 'heroku',
    'flyctl', 'fly', 'wrangler', 'vercel', 'netlify', 'supabase', 'doctl',
    // ── Media / documents ───────────────────────────────────────────────
    'ffmpeg', 'ffprobe', 'convert', 'magick', 'identify', 'mogrify', 'gs', 'pandoc',
    'wkhtmltopdf', 'pdfinfo', 'pdftotext', 'pdftoppm', 'exiftool', 'sox', 'qpdf',
    // ── Databases ───────────────────────────────────────────────────────
    'sqlite3', 'psql', 'mysql', 'mariadb', 'mongosh', 'redis-cli',
    // ── Package managers (system) ───────────────────────────────────────
    'brew', 'apt', 'apt-get', 'apt-cache', 'dpkg', 'yum', 'dnf', 'pacman', 'snap',
    'flatpak', 'winget', 'choco', 'scoop', 'pkg', 'port',
    // ── Shell interpreters & code-exec entrypoints — handled specially in
    //    isCommandAllowed() (the whole line is trusted once the leading
    //    interpreter is allowlisted, since e.g. PowerShell/cmd one-liners are
    //    full of $, |, > that the per-segment metacharacter check would reject).
    'powershell', 'pwsh', 'cmd', 'bash', 'sh', 'zsh', 'fish', 'dash', 'ksh',
]);

// Walk a command line character by character, tracking quote state, and split
// it into pipeline/chain segments at UNQUOTED |, ||, &&, ;, &. A quoted
// operator character is argument data, not command structure — `grep
// "error|warn" app.log` is one grep, not a grep piped into a command called
// `warn"` — which is exactly what a flat regex split cannot tell apart, and
// why everyday quoted commands kept bouncing off the allowlist. Along the way,
// note whether the line uses command/process substitution ($(…), `…`, <(…),
// >(…)) anywhere it would actually execute: unquoted, or inside double quotes
// (both still expand there). Inside single quotes nothing expands, so a
// single-quoted `$(…)` is just text — awk scripts and jq filters are full of
// it. `>&`/`&>`/`2>&1` file-descriptor forms are redirections, not the `&`
// control operator, and must not split the segment.
function parseCommandLine(line) {
    const segments = [];
    let cur = '';
    let inSingle = false;
    let inDouble = false;
    let hasSubstitution = false;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        const next = line[i + 1];
        if (inSingle) {
            if (ch === "'") inSingle = false;
            cur += ch;
            continue;
        }
        if (inDouble) {
            // On Windows `\` is a path separator, not an escape — treating
            // `"C:\Temp\"` as escaping the closing quote left the quote open and
            // the whole line was wrongly rejected as unterminated.
            if (ch === '\\' && next !== undefined && !IS_WINDOWS) { cur += ch + next; i++; continue; }
            if (ch === '"') inDouble = false;
            else if (ch === '`' || (ch === '$' && next === '(')) hasSubstitution = true;
            cur += ch;
            continue;
        }
        if (ch === '\\' && next !== undefined && !IS_WINDOWS) { cur += ch + next; i++; continue; }
        if (ch === "'") { inSingle = true; cur += ch; continue; }
        if (ch === '"') { inDouble = true; cur += ch; continue; }
        if (ch === '`' || (ch === '$' && next === '(')) { hasSubstitution = true; cur += ch; continue; }
        if ((ch === '<' || ch === '>') && next === '(') { hasSubstitution = true; cur += ch; continue; }
        if (ch === '&' && (line[i - 1] === '>' || line[i - 1] === '<' || next === '>')) {
            // >&2, 2>&1, &> — redirection forms, not the background/chain operator.
            cur += ch;
            continue;
        }
        if (ch === '|' || ch === '&' || ch === ';') {
            if (cur.trim()) segments.push(cur.trim());
            cur = '';
            if (next === ch && ch !== ';') i++; // consume the second half of || / &&
            continue;
        }
        cur += ch;
    }
    if (cur.trim()) segments.push(cur.trim());
    return { segments, hasSubstitution, unterminatedQuote: inSingle || inDouble };
}

// Quote-aware tokenizer for one segment, so a quoted Windows path with a
// space in it (`"C:\Program Files\nodejs\node.exe"`) stays ONE token instead
// of splitting at the space and yielding a bogus base like `program`.
function segmentTokens(segment) {
    const tokens = [];
    let cur = '', q = '';
    for (const ch of String(segment)) {
        if (q) { cur += ch; if (ch === q) q = ''; continue; }
        if (ch === '"' || ch === "'") { q = ch; cur += ch; continue; }
        if (/\s/.test(ch)) { if (cur) { tokens.push(cur); cur = ''; } continue; }
        cur += ch;
    }
    if (cur) tokens.push(cur);
    return tokens;
}

// The command under test in a segment is its first word that is not a leading
// VAR=value environment assignment — `FOO=1 node script.js` runs node.
function segmentCommandToken(segment) {
    for (const word of segmentTokens(segment)) {
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) continue; // skip VAR=val prefix
        return word;
    }
    return '';
}

// Prefix commands: they run the command that follows them, so that is the one
// to judge. `sudo systemctl restart x` is a systemctl call.
const WRAPPER_COMMANDS = new Set([
    'sudo', 'doas', 'nohup', 'setsid', 'nice', 'ionice', 'stdbuf', 'timeout',
    'time', 'env', 'flock',
]);

// First token a segment actually EXECUTES: skip VAR=val prefixes and any
// chain of wrappers together with each wrapper's own options — `sudo -u www
// nice -n 10 nohup python …` resolves to python. Options that take a separate
// value argument are consumed with it, and timeout/flock swallow one
// positional (the duration / the lock file), so a flag value can never be
// mistaken for the wrapped command. Returns '' when no command remains (a
// bare `sudo -i` login shell — nothing here to vet, so the caller denies).
function effectiveCommandToken(segment) {
    const tokens = segmentTokens(segment);
    let i = 0;
    while (i < tokens.length) {
        const tok = tokens[i];
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) { i++; continue; }
        const base = commandBaseName(tok);
        if (!WRAPPER_COMMANDS.has(base)) return tok;
        i++;
        const valueOpts = {
            sudo: ['-u', '-g', '-p', '-h', '-C', '-D', '-R', '-T', '-U'],
            doas: ['-u'],
            nice: ['-n', '--adjustment'],
            ionice: ['-c', '-n', '-p', '-P', '-u'],
            stdbuf: ['-i', '-o', '-e'],
            timeout: ['-k', '-s', '--kill-after', '--signal'],
            env: ['-u', '-C', '-S', '--unset', '--chdir'],
            flock: ['-w', '-E', '--wait', '--conflict-exit-code'],
        }[base] || [];
        while (i < tokens.length) {
            const arg = tokens[i];
            if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) { i++; continue; } // env VAR=val
            if (arg.startsWith('-')) { i += valueOpts.includes(arg) ? 2 : 1; continue; }
            break;
        }
        if ((base === 'timeout' || base === 'flock') && i < tokens.length) i++;
    }
    return '';
}

// Interpreters take whole programs as arguments. A Python or PowerShell
// one-liner is full of `;`, `|`, `$` and `>`, so a line that starts with one of
// these is accepted as it stands; checking it piece by piece would add no
// safety and would break ordinary one-liners.
const INTERPRETER_COMMANDS = new Set([
    'powershell', 'pwsh', 'cmd', 'bash', 'sh', 'zsh', 'fish', 'dash', 'ksh', // shells
    'python', 'python3', 'py', 'pyw', 'node', 'deno', 'bun',                 // JS / Python (py = Windows launcher)
    'ruby', 'perl', 'php', 'lua', 'julia', 'rscript',                        // other -e/-r runners
]);

// Reduce a command token to its bare program name: strip a leading/trailing
// quote (a quoted Windows path), drop any directory prefix (both / and \
// separators), drop a Windows launcher/shim suffix, and lower-case it — so
// `"C:\Program Files\nodejs\node.exe"`, `npm.cmd`, `py.bat` and
// `C:\…\powershell.exe` all match the allowlist just as their bare names do.
function commandBaseName(token) {
    return String(token || '')
        .replace(/^["']+/, '')                      // leading quote (quoted path/exe)
        .replace(/^.*[\\/]/, '')                     // directory prefix (/ and \)
        .replace(/["']+$/, '')                       // trailing quote
        .replace(/\.(exe|cmd|bat|com|ps1)$/i, '')    // Windows launcher/shim suffixes
        .toLowerCase();
}

const interpreterName = (base) => (/^python\d+\.\d+$/.test(base) ? 'python3' : base);
const leadingInterpreter = (segments) => interpreterName(commandBaseName(effectiveCommandToken(segments[0] || '')));

for (const raw of String(process.env.TRICORDER_ALLOWED_COMMANDS || '').split(',')) {
    const name = commandBaseName(raw.trim());
    if (name) { ALLOWED_COMMANDS.add(name); INTERPRETER_COMMANDS.add(name); }
}

// `env` or `time` alone are everyday commands. `sudo` alone is a login shell,
// and there is nothing in it to judge.
const PRIVILEGE_WRAPPERS = new Set(['sudo', 'doas']);
function segmentAllowed(segment) {
    const eff = effectiveCommandToken(segment);
    if (eff) return ALLOWED_COMMANDS.has(interpreterName(commandBaseName(eff)));
    const base = commandBaseName(segmentCommandToken(segment));
    return !!base && !PRIVILEGE_WRAPPERS.has(base) && ALLOWED_COMMANDS.has(base);
}

function isCommandAllowed(cmd) {
    const c = String(cmd || '').trim();
    // One line at a time; a script goes through shellWrapPlan().
    if (!c || /[\r\n]/.test(c)) return false;
    const { segments, hasSubstitution, unterminatedQuote } = parseCommandLine(c);
    if (!segments.length || unterminatedQuote) return false;
    const interp = leadingInterpreter(segments);
    if (INTERPRETER_COMMANDS.has(interp)) return ALLOWED_COMMANDS.has(interp);
    // $(…) runs a command the check below cannot see. Plain $VAR and redirects
    // are fine: with cp, tee and rm on the list they add no new power, and
    // refusing them broke `awk '{print $1}'` and `wc -l < file`.
    if (hasSubstitution) return false;
    return segments.every(segmentAllowed);
}

const SHELL_SYNTAX_WORDS = new Set([
    'for', 'if', 'while', 'until', 'case', 'select', 'do', 'then', 'else',
    'elif', 'fi', 'done', 'esac', 'cd', 'pushd', 'popd', 'source', '.',
    'export', 'declare', 'local', 'function', '[', '[[', '{', '(', '!',
    'command', 'builtin',
]);
/* Models often write shell rather than a command: several lines, `for f in …`,
   `cd x && make`, `X=$(…)`. The check above cannot judge those, yet the same text
   inside `bash -c '…'` passes it, so refusing the bare form only costs a round
   that small models tend to repeat word for word. It is wrapped here instead: the
   script travels as one argument into the allowed shell. → { shell, argv, reason }
   or null for an ordinary command line. */
function shellWrapPlan(cmd) {
    const c = String(cmd || '').trim();
    const shell = IS_WINDOWS ? 'powershell' : 'bash';
    if (!c || !ALLOWED_COMMANDS.has(shell)) return null;
    const syntaxIn = (text) => {
        const word = (text.split(/\s+/, 1)[0] || '').toLowerCase();
        return SHELL_SYNTAX_WORDS.has(word) ? word : SHELL_SYNTAX_WORDS.has(text[0]) && !text.startsWith('./') && !text.startsWith('../') ? text[0] : '';
    };
    let reason = '';
    if (/[\r\n]/.test(c)) reason = 'multi-line script';
    else if (syntaxIn(c)) reason = `shell syntax "${syntaxIn(c)}"`;
    else {
        const parsed = parseCommandLine(c);
        // An interpreter line is accepted whole, and an open quote gets its own
        // clearer message.
        if (parsed.unterminatedQuote || INTERPRETER_COMMANDS.has(leadingInterpreter(parsed.segments))) return null;
        const word = parsed.segments.map(syntaxIn).find(Boolean);
        if (word) reason = `shell syntax "${word}"`;
        else if (parsed.hasSubstitution) reason = 'command substitution';
    }
    if (!reason) return null;
    return { shell, reason, argv: IS_WINDOWS ? ['powershell', '-NoProfile', '-NonInteractive', '-Command', c] : ['bash', '-c', c] };
}

/** Why a line was turned down. Names the part that failed, not the first word:
    `which x && y --version` reported "which is not allowed" while `which` was on
    the list it printed. `isTool(name)` recognises tool names typed as commands. */
function commandNotAllowedMessage(cmd, isTool = () => false) {
    const line = String(cmd || '');
    if (/[\r\n]/.test(line)) return 'Command rejected: it has more than one line. Write the script to a file first (write_file) and run that file, or join the statements on one line.';
    const parsed = parseCommandLine(line);
    if (parsed.unterminatedQuote) return 'Command rejected: a quote is not closed. Balance the quotes, or write the script to a file (write_file) and run the file.';
    if (parsed.hasSubstitution && !INTERPRETER_COMMANDS.has(leadingInterpreter(parsed.segments))) {
        return "Command rejected: $(…), `…` and <(…) run a command that cannot be checked here. Leave it out, or run the line through a shell: bash -c '…'";
    }
    const bad = parsed.segments.find(seg => !segmentAllowed(seg)) ?? (parsed.segments[0] || '');
    const base = commandBaseName(effectiveCommandToken(bad)) || commandBaseName(segmentCommandToken(bad)) || line.trim().split(/\s+/)[0];
    if (isTool(base)) return `"${base}" is not a shell command, it is one of your tools. Call ${base} as its own tool call instead of through run_command.`;
    return `Command "${base}" is not allowed. Run it through an allowed interpreter (bash, python, node, powershell), or add it with TRICORDER_ALLOWED_COMMANDS in .env and restart the server. `
        + `Allowed: ${[...ALLOWED_COMMANDS].sort().join(', ')}`;
}

module.exports = { ALLOWED_COMMANDS, isCommandAllowed, shellWrapPlan, commandNotAllowedMessage, parseCommandLine, commandBaseName };
