'use strict';
/* Which tool calls delete, kill or format something, and therefore wait for a yes.

   "Allow all this session" is what people click while a model is writing code.
   It should not also cover `rm -rf`. A sentence in the prompt does not hold a
   model back reliably, this check does:

     destructive(name, args)  → null, or { what, command }, `what` in plain words
     withhold(toolCalls)      → { run, held } for loops nobody is watching

   It reads a command line the way a shell would (words, quotes, pipes, $(…),
   here-documents, sudo/xargs/ssh/bash -c), so `grep "rm -rf" log` is a grep and
   `echo x | sudo xargs rm` is not an echo. It cannot see into a script file that
   is run by name: it guards against a model that acts too fast, not against an
   adversary.

   Scratch places (/tmp/<name>, the workspace's scratch/ folder) do not count.
   The model makes and clears its own files there all day. code_exec does not
   either: it runs in a throwaway container. */
const fs = require('fs');
const path = require('path');
const { WORKSPACE_DIR } = require('./tools/_lib');

/** The real place of a path, links resolved, also when its last parts do not exist yet. */
function canonicalPath(value) {
    let cursor = path.resolve(value);
    const tail = [];
    while (!fs.existsSync(cursor)) {
        const parent = path.dirname(cursor);
        if (parent === cursor) break;
        tail.unshift(path.basename(cursor));
        cursor = parent;
    }
    return path.join(fs.realpathSync(cursor), ...tail);
}

// ── Reading a command line ───────────────────────────────────────────────
const closing = (s, i) => { // index of the ')' that closes the '(' at i
    let depth = 0, quote = '';
    for (; i < s.length; i++) {
        const c = s[i];
        if (quote) { if (c === '\\' && quote === '"') i++; else if (c === quote) quote = ''; continue; }
        if (c === '\\') { i++; continue; }
        if (c === '"' || c === "'") quote = c;
        else if (c === '(') depth++;
        else if (c === ')' && --depth === 0) return i;
    }
    return s.length;
};
/** → { commands: [{ words, redirects: [{ op, target }], heredoc, piped }], nested: [script] } */
function readShell(script) {
    const s = String(script), commands = [], nested = [], waiting = [];
    let words = [], redirects = [], cur = '', has = false, piped = false, redirect = null, cmd = null;
    const current = () => (cmd ||= { words: [], redirects: [], heredoc: '', piped });
    const word = () => {
        if (!has) return;
        if (redirect) { redirects.push({ op: redirect, target: cur }); redirect = null; } else words.push(cur);
        cur = ''; has = false;
    };
    const end = (pipe = false) => {
        word(); redirect = null;
        if (words.length || redirects.length) { Object.assign(current(), { words, redirects, piped }); commands.push(cmd); }
        words = []; redirects = []; cmd = null; piped = pipe;
    };
    for (let i = 0; i < s.length; i++) {
        const c = s[i], next = s[i + 1];
        if (c === '\\') { if (next === '\n') { i++; continue; } if (next !== undefined) { cur += next; has = true; i++; } continue; }
        if (c === "'") { const j = s.indexOf("'", i + 1), to = j < 0 ? s.length : j; cur += s.slice(i + 1, to); has = true; i = to; continue; }
        if (c === '"') {
            has = true;
            for (i++; i < s.length && s[i] !== '"'; i++) {
                if (s[i] === '\\' && /["\\$`\n]/.test(s[i + 1] || '')) { if (s[i + 1] !== '\n') cur += s[i + 1]; i++; }
                else if (s[i] === '$' && s[i + 1] === '(' && s[i + 2] !== '(') { const j = closing(s, i + 1); nested.push(s.slice(i + 2, j)); cur += '$()'; i = j; }
                else if (s[i] === '`') { const j = s.indexOf('`', i + 1), to = j < 0 ? s.length : j; nested.push(s.slice(i + 1, to)); cur += '$()'; i = to; }
                else cur += s[i];
            }
            continue;
        }
        if (c === '`') { const j = s.indexOf('`', i + 1), to = j < 0 ? s.length : j; nested.push(s.slice(i + 1, to)); cur += '$()'; has = true; i = to; continue; }
        if (c === '$' && next === '(' && s[i + 2] !== '(' || (c === '<' || c === '>') && next === '(') {
            const j = closing(s, i + 1); nested.push(s.slice(i + 2, j)); cur += '$()'; has = true; i = j; continue;
        }
        if (c === '#' && !has) { while (i + 1 < s.length && s[i + 1] !== '\n') i++; continue; }
        if (c === '<' && next === '<' && s[i + 2] !== '<') {
            word();
            const m = /^<<-?\s*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([\w.-]+))/.exec(s.slice(i));
            if (m) { waiting.push({ cmd: current(), mark: m[1] ?? m[2] ?? m[3] }); i += m[0].length - 1; continue; }
        }
        if (c === '>' || c === '<') {
            if (/^\d+$/.test(cur)) { const fd = cur; cur = ''; has = false; redirect = fd === '1' || c === '<' ? c : `${fd}${c}`; }
            else { word(); redirect = c; }
            while (s[i + 1] === c || s[i + 1] === '|' || s[i + 1] === '<') { redirect += s[i + 1]; i++; }
            if (s[i + 1] === '&') { i++; redirect += '&'; }
            continue;
        }
        if (c === '&' && next === '>') continue; // &> file
        if (c === '\n') {
            end();
            for (const h of waiting.splice(0)) { // the bodies of the here-documents begun on this line
                const lines = [];
                let at = i + 1;
                while (at < s.length) {
                    const to = s.indexOf('\n', at), stop = to < 0 ? s.length : to, line = s.slice(at, stop);
                    at = stop + 1;
                    if (line.replace(/^\t+/, '') === h.mark) break;
                    lines.push(line);
                }
                h.cmd.heredoc += lines.join('\n'); i = at - 1;
            }
            continue;
        }
        if (c === ';' || c === '(' || c === ')') { end(); continue; }
        if (c === '|') { if (next === '|') { i++; end(); } else end(true); continue; }
        if (c === '&') { if (next === '&') i++; end(); continue; }
        if (/\s/.test(c)) { word(); continue; }
        cur += c; has = true;
    }
    end();
    return { commands, nested };
}

// ── What a single command does ───────────────────────────────────────────
const KEYWORDS = new Set(['then', 'do', 'else', 'elif', 'if', 'while', 'until', '!', '{', '}', 'time']);
// Commands that run the command behind them: the options that take a value, and how many words come first.
const WRAPPERS = {
    sudo: ['-u', '-g', '-h', '-p', '-C', '-T', '-U', '-r', '-t'], doas: ['-u', '-C'], pkexec: ['--user'], env: ['-u', '-C', '-S', '--unset', '--chdir'],
    nohup: [], setsid: [], command: [], builtin: [], exec: ['-a'], nice: ['-n'], ionice: ['-c', '-n'], stdbuf: ['-i', '-o', '-e'], busybox: [], unbuffer: [],
    xargs: ['-I', '-n', '-P', '-d', '-a', '-L', '-s', '-E', '--max-args', '--max-procs', '--delimiter', '--replace', '--arg-file'], parallel: ['-j', '-a'],
    timeout: ['-s', '-k', '--signal', '--kill-after', 1], flock: ['-w', '-E', 1], chroot: [1], strace: ['-o', '-e', '-p'], watch: ['-n'],
    'systemd-run': ['-p', '--property', '-u', '--unit', '--slice', '--on-active', '--on-calendar', '-E'], 'flatpak-spawn': [], unshare: [], nsenter: ['-t'],
};
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'ash']);
const INTERPRETER = /^(python[\d.]*|node|nodejs|deno|bun|perl|ruby|php)$/;
const base = word => String(word || '').replace(/^.*[\\/]/, '').replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();

const FILES = 'deletes files', PROCESS = 'ends running programs', DISK = 'formats or overwrites a disk', GIT = 'throws away work in a Git repository',
    PACKAGE = 'removes installed software', DATA = 'deletes data', POWER = 'shuts the computer down', SERVICE = 'stops a service';

// Code handed to an interpreter (python -c, a here-document, code_exec).
const CODE = [
    [/\bshutil\.rmtree\b|\brmtree\(|\bos\.(remove|unlink|rmdir|removedirs)\b|\.unlink\(|\bsend2trash\b|\bfs(?:\.promises)?\.(rm|unlink|rmdir)(Sync)?\b|\b(rm|unlink|rmdir)Sync\(|FileUtils\.rm|\b(File|Dir)\.(delete|unlink|rmdir)\b/, FILES],
    [/\bos\.(kill|killpg)\b|\bprocess\.kill\(|\bpsutil\b[\s\S]*\.(kill|terminate)\(/, PROCESS],
    [/\b(DROP\s+(TABLE|DATABASE|SCHEMA)|DELETE\s+FROM|TRUNCATE\s+TABLE)\b/i, DATA],
];
function inCode(code, cwd) {
    const text = String(code || '');
    for (const [pattern, what] of CODE) {
        // A script that clears the temporary file it made itself.
        if (pattern.test(text) && !(what === FILES && /\btempfile\b/.test(text) && !/rmtree/.test(text))) return what;
    }
    // Shell inside the code: os.system("rm -rf x"), subprocess.run(["pkill", "-f", "x"]).
    for (const m of text.matchAll(/\b(?:system|popen|run|call|check_call|check_output|Popen|exec|execSync|execFile|execFileSync|spawn|spawnSync|getoutput)\s*\(\s*(\[[^\]]*\]|f?(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`[^`]*`)(?:\s*,\s*\[[^\]]*\])?)/g)) {
        const strings = [...m[1].matchAll(/"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|`([^`]*)`/g)].map(x => x[1] ?? x[2] ?? x[3]);
        const found = /^\[/.test(m[1]) || strings.length > 1 ? inWords(strings, { cwd }) : inScript(strings[0] || '', cwd);
        if (found) return found;
    }
    return null;
}

// The places a model clears without asking: its own scratch folders. Never the folder itself, never a pattern right
// below /tmp (other programs keep their files there), never through a link that leads elsewhere.
function scratchRoots() {
    return ['/tmp', '/var/tmp', path.join(WORKSPACE_DIR, 'scratch')];
}
function isScratch(target, cwd) {
    if (!target || /[$`~]/.test(target)) return false;
    if (!path.isAbsolute(target) && !cwd) return false;
    const full = path.resolve(cwd || '/', target);
    const fixed = full.split('/').findIndex(p => /[*?[{]/.test(p));
    const solid = fixed < 0 ? full : full.split('/').slice(0, fixed).join('/');
    let real;
    // What a pattern matches lies behind the last link; a name by itself is the link, not what it points at.
    try { real = fixed < 0 ? path.join(canonicalPath(path.dirname(solid)), path.basename(solid)) : canonicalPath(solid); } catch { return false; }
    return scratchRoots().some(root => {
        let home = root;
        try { home = canonicalPath(root); } catch { /* as written */ }
        return real.startsWith(home + '/');
    });
}
const operands = words => { const out = []; let only = false; for (const w of words) { if (only) out.push(w); else if (w === '--') only = true; else if (!w.startsWith('-') || w === '-') out.push(w); } return out; };
const anyOutside = (targets, cwd) => !targets.length || targets.some(t => !isScratch(t, cwd));

/** words of one command → what it destroys, or null. `cwd` null: unknown. */
function inWords(words, { cwd = null, heredoc = '', depth = 0 } = {}) {
    let w = words.slice();
    if (depth > 6) return null;
    while (w.length && (KEYWORDS.has(w[0]) || /^[A-Za-z_]\w*\+?=/.test(w[0]))) w.shift();
    if (!w.length) return null;
    const name = base(w[0]), rest = w.slice(1), again = (next, opts = {}) => inWords(next, { cwd, heredoc, depth: depth + 1, ...opts });
    const has = (...flags) => rest.some(x => flags.includes(x));
    const short = letter => rest.some(x => /^-[A-Za-z]+$/.test(x) && x.includes(letter));
    const sub = () => operands(rest);
    if (Object.hasOwn(WRAPPERS, name)) {
        const spec = WRAPPERS[name], valued = spec.filter(x => typeof x === 'string'), skip = spec.find(x => typeof x === 'number') || 0;
        let i = 0;
        while (i < rest.length && (rest[i].startsWith('-') || /^[A-Za-z_]\w*=/.test(rest[i]))) i += valued.includes(rest[i]) ? 2 : 1;
        // The command behind xargs takes its targets from the pipe: nothing here says that they lie in a scratch place.
        return name === 'xargs' || name === 'parallel' ? again([...rest.slice(i + skip), '$()'], { cwd: null }) : again(rest.slice(i + skip));
    }
    if (SHELLS.has(name)) {
        const c = rest.findIndex(x => /^-[a-z]*c$/.test(x));
        if (c >= 0) return inScript(rest[c + 1] || '', cwd, depth + 1);
        return heredoc ? inScript(heredoc, cwd, depth + 1) : null;
    }
    if (name === 'eval') return inScript(rest.join(' '), cwd, depth + 1);
    if (name === 'su') { const c = rest.findIndex(x => x === '-c' || x === '--command'); return c >= 0 ? inScript(rest[c + 1] || '', cwd, depth + 1) : null; }
    if (name === 'ssh') {
        let i = 0;
        while (i < rest.length && rest[i].startsWith('-')) i += /^-[bcDEeFIiJLlmOopQRSWw]$/.test(rest[i]) ? 2 : 1;
        return inScript(rest.slice(i + 1).join(' ') || heredoc, null, depth + 1);
    }
    if (INTERPRETER.test(name)) return inCode([...rest.filter((x, i) => /^(-c|-e|-p|-r|--eval|--print)$/.test(rest[i - 1] || '')), heredoc].join('\n'), cwd);
    switch (name) {
        case 'rm': case 'unlink': case 'trash': case 'trash-put': return has('--help', '--version') ? null : anyOutside(operands(rest), cwd) ? FILES : null;
        case 'trash-empty': return FILES;
        case 'shred': case 'srm': case 'wipe': return anyOutside(operands(rest), cwd) ? FILES : null;
        case 'gio': return rest[0] === 'trash' && !has('--list', '--restore') ? (has('--empty') || anyOutside(operands(rest.slice(1)), cwd) ? FILES : null) : null;
        case 'truncate': return anyOutside(operands(rest.filter((x, i) => !/^(-s|--size|-r|--reference)$/.test(rest[i - 1] || ''))), cwd) ? 'empties files' : null;
        case 'find': case 'fd': case 'fdfind': {
            const first = rest.findIndex(x => /^[-(!]/.test(x)), starts = name === 'find' ? rest.slice(0, first < 0 ? rest.length : first) : [];
            const scratch = starts.length && !anyOutside(starts.map(x => `${x.replace(/\/+$/, '')}/*`), cwd);
            if (rest.includes('-delete') && !scratch) return FILES;
            for (let i = 0; i < rest.length; i++) if (/^(-exec|-execdir|-ok|-okdir|-x|-X|--exec|--exec-batch)$/.test(rest[i])) {
                const stop = rest.findIndex((x, k) => k > i && (x === ';' || x === '+')), run = rest.slice(i + 1, stop < 0 ? rest.length : stop);
                const found = again(run, { cwd: null });
                if (found && !(scratch && found === FILES)) return found;
            }
            return null;
        }
        case 'rsync': return rest.some(x => /^--(del|delete|delete-\w+|remove-source-files)$/.test(x)) && !has('-n', '--dry-run') && !short('n') ? FILES : null;
        case 'rclone': return /^(delete|deletefile|purge|rmdirs|cleanup|sync)$/.test(sub()[0] || '') && !has('--dry-run', '-n') ? FILES : null;
        case 'kill': return has('-l', '-L', '-0', '--list') || rest[0] === '-s' && rest[1] === '0' ? null : rest.length ? PROCESS : null;
        case 'pkill': case 'killall': case 'skill': return has('-0', '-l', '--list', '--help') ? null : PROCESS;
        case 'xkill': return PROCESS;
        case 'fuser': return has('--kill') || short('k') ? PROCESS : null;
        case 'tmux': return /^kill-/.test(sub()[0] || '') ? PROCESS : null;
        case 'loginctl': return /^(terminate|kill)-/.test(sub()[0] || '') ? PROCESS : null;
        case 'reboot': case 'shutdown': case 'poweroff': case 'halt': return has('--help', '-c', '--show') ? null : POWER;
        case 'init': case 'telinit': return /^[06]$/.test(rest[0] || '') ? POWER : null;
        case 'systemctl': {
            const verb = sub().find(x => /^[a-z-]+$/.test(x)) || '';
            return /^(poweroff|reboot|halt|kexec|soft-reboot)$/.test(verb) ? POWER : /^(stop|kill|disable|mask)$/.test(verb) ? SERVICE : /^(clean|revert)$/.test(verb) ? DATA : null;
        }
        case 'journalctl': return rest.some(x => /^--vacuum/.test(x)) ? 'deletes logs' : null;
        case 'crontab': return has('-r') || short('r') ? 'deletes the scheduled jobs' : null;
        case 'dd': {
            const of = rest.find(x => x.startsWith('of='))?.slice(3);
            return !of || /^\/dev\/(null|stdout|fd\/)/.test(of) ? null : /^\/dev\//.test(of) ? DISK : null;
        }
        case 'wipefs': return has('-a', '--all', '-o', '--offset') || short('a') ? DISK : null;
        case 'fdisk': case 'sfdisk': case 'gdisk': case 'sgdisk': case 'cfdisk': return rest.some(x => /^(-l|-p|-i|--list|--print|--info|-d|--dump|-s|-V|--version|--help)$/.test(x)) && !has('--zap-all', '-Z', '--delete') ? null : DISK;
        case 'parted': return has('-l', '--list') || rest.includes('print') && !rest.some(x => /^(rm|mklabel|mkpart|resizepart)$/.test(x)) ? null : DISK;
        case 'blkdiscard': case 'mkswap': case 'mke2fs': return DISK;
        case 'cryptsetup': return rest.some(x => /^(luksFormat|luksErase|erase|reencrypt)$/i.test(x)) ? DISK : null;
        case 'nvme': return /^(format|sanitize)$/.test(sub()[0] || '') ? DISK : null;
        case 'mdadm': return has('--zero-superblock', '--remove', '--stop') ? DISK : null;
        case 'lvremove': case 'vgremove': case 'pvremove': return DISK;
        case 'zfs': case 'zpool': return /^(destroy|rollback)$/.test(sub()[0] || '') ? DISK : null;
        case 'btrfs': return sub()[0]?.startsWith('sub') && /^del/.test(sub()[1] || '') ? FILES : null;
        case 'git': {
            let i = 0;
            while (i < rest.length && rest[i].startsWith('-')) i += /^(-C|-c|--git-dir|--work-tree)$/.test(rest[i]) ? 2 : 1;
            const verb = rest[i], a = rest.slice(i + 1), on = (...f) => a.some(x => f.includes(x)), flag = l => a.some(x => /^-[A-Za-z]+$/.test(x) && x.includes(l));
            if (verb === 'reset') return on('--hard', '--merge') ? GIT : null;
            if (verb === 'clean') return (on('--force') || flag('f')) && !on('--dry-run') && !flag('n') ? GIT : null;
            if (verb === 'checkout') return on('--', '.', '--force') || flag('f') ? GIT : null;
            if (verb === 'restore') return on('--staged') && !on('--worktree') || flag('S') && !flag('W') ? null : GIT;
            if (verb === 'switch') return on('--discard-changes', '--force') || flag('f') ? GIT : null;
            if (verb === 'branch') return flag('D') || on('--delete') && on('--force') ? GIT : null;
            if (verb === 'push') return on('--force', '--delete', '--mirror', '--prune') || flag('f') || flag('d') || a.some(x => /^--force-with-lease/.test(x) || /^[+:]\S/.test(x)) ? GIT : null;
            if (verb === 'stash') return /^(drop|clear)$/.test(a[0] || '') ? GIT : null;
            if (verb === 'worktree') return a[0] === 'remove' ? GIT : null;
            if (verb === 'rm') return on('--cached', '--dry-run', '-n') ? null : FILES;
            return /^(filter-branch|filter-repo)$/.test(verb || '') || verb === 'reflog' && /^(expire|delete)$/.test(a[0] || '') ? GIT : null;
        }
        case 'gh': return /^(delete|delete-asset)$/.test(sub()[1] || '') || sub()[0] === 'api' && /(^| )(-X|--method)[ =]?DELETE\b/i.test(rest.join(' ')) ? DATA : null;
        case 'curl': case 'wget': case 'http': case 'https': return /(^| )(-X|--request|--method)[ =]?DELETE( |$)/i.test(rest.join(' ')) || /^https?$/.test(name) && rest[0] === 'DELETE' ? DATA : null;
        case 'docker': case 'podman': case 'nerdctl': {
            const a = sub(), verb = a[0] || '', second = a[1] || '';
            if (verb === 'exec' || verb === 'run') { // the words behind the options: container (image) and its command
                let i = rest.indexOf(verb) + 1;
                while (i < rest.length && rest[i].startsWith('-')) i += /^(-e|-u|-w|-v|-p|--env|--user|--workdir|--volume|--publish|--name|--network|--gpus|--entrypoint|--mount)$/.test(rest[i]) ? 2 : 1;
                const inside = again(rest.slice(i + 1), { cwd: null });
                return verb === 'exec' || inside !== FILES ? inside : null;
            }
            if (/^(rm|rmi)$/.test(verb) || /^(container|image|volume|network|system|builder|buildx)$/.test(verb) && /^(rm|remove|prune)$/.test(second)) return 'deletes containers, images or volumes';
            if (/^(kill|stop)$/.test(verb) || verb === 'container' && /^(kill|stop)$/.test(second) || verb === 'compose' && rest.some(x => /^(down|stop|kill|rm)$/.test(x))) return PROCESS;
            return null;
        }
        case 'docker-compose': return rest.some(x => /^(down|stop|kill|rm)$/.test(x)) ? PROCESS : null;
        case 'kubectl': return sub()[0] === 'delete' ? DATA : null;
        case 'virsh': return /^(destroy|undefine|vol-delete|pool-delete)$/.test(sub()[0] || '') ? DATA : null;
        case 'apt': case 'apt-get': case 'aptitude': case 'nala': case 'dnf': case 'yum': case 'zypper':
            return has('-s', '--simulate', '--dry-run') ? null : /^(remove|purge|autoremove|autopurge|erase|rm)$/.test(sub()[0] || '') || has('--purge', '--autoremove') ? PACKAGE : null;
        case 'dpkg': return has('-r', '-P', '--remove', '--purge') ? PACKAGE : null;
        case 'pacman': return rest.some(x => /^-R/.test(x)) ? PACKAGE : null;
        case 'snap': case 'flatpak': case 'brew': return /^(remove|uninstall|rm)$/.test(sub()[0] || '') ? PACKAGE : null;
        case 'pip': case 'pip3': case 'pipx': case 'uv': return sub().slice(0, 2).includes('uninstall') || name === 'uv' && sub()[0] === 'cache' && /^(clean|prune)$/.test(sub()[1] || '') ? PACKAGE : null;
        case 'ollama': return sub()[0] === 'rm' ? 'deletes a model' : null;
        case 'hf': case 'huggingface-cli': return rest.some(x => /^(delete-cache|delete)$/.test(x)) || sub()[0] === 'cache' && /^(rm|prune|delete)$/.test(sub()[1] || '') ? 'deletes models' : null;
        case 'sqlite3': case 'psql': case 'mysql': case 'mariadb': case 'mongosh': case 'duckdb': return /\b(drop\s+(table|database|schema|index)|delete\s+from|truncate)\b|\.drop(Database)?\(|\.delete(One|Many)\(/i.test(`${rest.join(' ')}\n${heredoc}`) ? DATA : null;
        case 'redis-cli': return rest.some(x => /^(flushall|flushdb|del|unlink)$/i.test(x)) ? DATA : null;
        case 'userdel': case 'deluser': case 'groupdel': return 'deletes a user account';
        case 'adb': {
            let i = 0;
            while (i < rest.length && rest[i].startsWith('-')) i += /^-[stHPL]$/.test(rest[i]) ? 2 : 1;
            return rest[i] === 'shell' ? inScript(rest.slice(i + 1).join(' '), null, depth + 1) : rest[i] === 'uninstall' ? PACKAGE : null;
        }
        case 'pm': return rest.includes('uninstall') ? PACKAGE : rest.includes('clear') ? DATA : null;
        // Windows
        case 'cmd': { const c = rest.findIndex(x => /^\/[ck]$/i.test(x)); return c >= 0 ? inScript(rest.slice(c + 1).join(' '), cwd, depth + 1) : null; }
        case 'powershell': case 'pwsh': {
            const c = rest.findIndex(x => /^-c(ommand)?$/i.test(x)), code = c >= 0 ? rest.slice(c + 1) : rest.filter(x => !x.startsWith('-'));
            return inScript(code.join(' ') || heredoc, cwd, depth + 1);
        }
        case 'del': case 'erase': case 'rd': case 'remove-item': case 'ri': return anyOutside(operands(rest).filter(x => !/^\/[a-z]$/i.test(x)), cwd) ? FILES : null;
        case 'rmdir': return rest.some(x => /^\/s$/i.test(x)) ? FILES : null; // without it, only an empty folder goes
        case 'clear-content': return 'empties files';
        case 'taskkill': case 'stop-process': case 'spps': return PROCESS;
        case 'format': case 'format-volume': case 'clear-disk': case 'diskpart': return DISK;
        case 'stop-service': return SERVICE;
        case 'stop-computer': case 'restart-computer': return POWER;
        default: return /^mkfs(\.|$)/.test(name) ? DISK : null;
    }
}
/** A whole command line or script → what it destroys, or null. */
function inScript(script, cwd = null, depth = 0) {
    if (!script || depth > 6) return null;
    const { commands, nested } = readShell(script);
    for (const inner of nested) { const found = inScript(inner, cwd, depth + 1); if (found) return found; }
    let here = cwd, feed = '';
    for (const c of commands) {
        const w = c.words.filter(x => !KEYWORDS.has(x));
        // echo "rm -rf x" | bash, cat <<EOF | sh
        if (c.piped && feed && SHELLS.has(base(w.find(x => !Object.hasOwn(WRAPPERS, base(x)) && !x.startsWith('-')))) && !w.some(x => /^-[a-z]*c$/.test(x))) {
            const found = inScript(feed, here, depth + 1); if (found) return found;
        }
        feed = /^(echo|printf|cat)$/.test(base(w[0])) ? [w.slice(1).filter(x => !/^-[neE]+$/.test(x)).join(' '), c.heredoc].filter(Boolean).join('\n') : '';
        const found = inWords(c.words, { cwd: here, heredoc: c.heredoc, depth });
        if (found) return found;
        // `> file` with nothing (or nothing to say) in front of it empties the file.
        const silent = !w.length || /^(:|true)$/.test(w[0]) || w[0] === 'cat' && w[1] === '/dev/null' && w.length === 2 || /^(echo|printf)$/.test(w[0]) && w.slice(1).every(x => x === '' || x === '-n') && w.length > 1;
        if (silent && !c.heredoc) for (const r of c.redirects) if (/^>\|?$/.test(r.op) && !/^\/dev\//.test(r.target) && !isScratch(r.target, here)) return 'empties files';
        for (const r of c.redirects) if (/^>/.test(r.op) && /^\/dev\/(sd|nvme|vd|hd|mmcblk|disk|mapper|dm-|md)/.test(r.target)) return DISK;
        // Where the next command stands: `cd scratch && rm -rf x`.
        if (w[0] === 'cd') here = w[1] && !/[$`~*]/.test(w[1]) && w[1] !== '-' && (here || path.isAbsolute(w[1])) ? path.resolve(here || '/', w[1]) : null;
    }
    return null;
}

// ── Tool calls ───────────────────────────────────────────────────────────
const clip = (value, max = 400) => { const s = String(value ?? '').trim(); return s.length > max ? `${s.slice(0, max)}…` : s; };
const place = (args) => (args.cwd ? path.resolve(WORKSPACE_DIR, String(args.cwd)) : WORKSPACE_DIR);

function check(name, args) {
    const action = String(args.action || '');
    const hit = (what, command) => (what ? { what, command: clip(command) } : null);
    switch (name) {
        case 'run_command': case 'agent_spawn': case 'create_task': case 'task_update':
            return args.command ? hit(inScript(String(args.command), place(args)), args.command) : null;
        case 'process_manager': return action === 'kill' ? hit(PROCESS, args.name || args.pid) : null;
        case 'sqlite_manager':
            if (action === 'delete') return hit(DATA, `${args.table || ''} ${typeof args.where === 'string' ? args.where : JSON.stringify(args.where ?? '')}`);
            return action === 'execute_query' && /\b(drop\s+(table|index|view|trigger)|delete\s+from)\b/i.test(String(args.query || '')) ? hit(DATA, args.query) : null;
        default: return null;
    }
}
/** A call that cannot be read is not waved through: it counts as destructive. */
function destructive(name, args) {
    const input = args && typeof args === 'object' ? args : {};
    try { return check(name, input); }
    catch { return { what: 'could not be checked', command: clip(input.command || JSON.stringify(input)) }; }
}

/** For a loop with nobody to ask (scheduled tasks, background runs): the calls
    that may run, and the answers for the others. */
function withhold(toolCalls) {
    const run = [], held = [];
    for (const tc of toolCalls || []) {
        let args = tc.function?.arguments;
        if (typeof args === 'string') { try { args = JSON.parse(args || '{}'); } catch { args = {}; } } // unreadable: the executor refuses it
        const found = destructive(tc.function?.name, args);
        if (!found) { run.push(tc); continue; }
        held.push({ tool_call_id: tc.id, output: JSON.stringify({
            ok: false, code: 'NEEDS_CONFIRMATION', executed: false,
            error: `NOT RUN: this ${found.what}, and nobody can confirm that here. Finish without it and say in your answer exactly which step is left. Do not try another tool, script or wording for it.`,
        }) });
    }
    return { run, held };
}

module.exports = { destructive, withhold };
