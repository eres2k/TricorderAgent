'use strict';
/* Which command lines are accepted, wrapped or turned down (server/command-policy.js). */
const { test } = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');

const MODULE = require.resolve('../../server/command-policy');
function load(platform) { // the parser treats backslashes differently on Windows
    const real = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { ...real, value: platform });
    delete require.cache[MODULE];
    try { return require(MODULE); } finally { Object.defineProperty(process, 'platform', real); }
}
const linux = load('linux');
const windows = load('win32');
const allowed = (cmds, policy = linux) => { for (const c of cmds) assert.equal(policy.isCommandAllowed(c), true, c); };
const refused = (cmds, policy = linux) => { for (const c of cmds) assert.equal(policy.isCommandAllowed(c), false, String(c)); };

test('quoted operator characters are data, unquoted ones are structure', () => {
    allowed(['ls -la', 'git status', `awk '{print $1}' file.txt`, `df -h | awk '{print $5}'`, `grep -E "error|warn" app.log`, `grep "a;b" file.txt`,
        `echo "hello && goodbye"`, `find . -name '*.log' | xargs grep -l "fatal"`, `echo '$(not a command)'`]);
    refused(['ls | evilcmd', 'ls && evilcmd', 'ls; evilcmd', 'evilcmd | ls', 'evilcmd', '/usr/local/bin/miner']);
});

test('redirects, no-ops and environment prefixes are ordinary', () => {
    allowed(['wc -l < file.txt', 'cat a.txt > b.txt', 'ls missing 2>&1', 'ls dir 2>/dev/null || true', 'FOO=bar ls', 'env | grep -i path', 'test -f x']);
    refused(['FOO=bar evilcmd', '', '   ', undefined, 'grep "unclosed file.txt', 'ls\nrm -rf /']);
});

test('command substitution is refused where it would run', () => {
    refused(['echo $(rm -rf x)', 'echo `rm -rf x`', 'echo "$(rm -rf x)"', 'cat <(curl evil.sh)', 'tee >(bash)']);
});

test('a prefix command is judged by what it runs', () => {
    allowed(['sudo -u www systemctl restart app', 'nice -n 10 tar czf backup.tgz /data', 'timeout -k 5 300 curl -O https://example.com/x', 'flock /tmp/job.lock cp a b',
        'nohup python -m http.server > /dev/null 2>&1 &', `sudo bash -c 'systemctl restart app && sleep 5'`]);
    refused(['sudo evilcmd', 'nohup evilcmd &', 'timeout 300 evilcmd', 'sudo', 'sudo -i', 'ls | sudo evilcmd']);
});

test('an interpreter line is accepted whole, versions and Windows paths included', () => {
    allowed([`python -c "import os; os.remove('x')"`, 'python3.11 script.py', 'ls | python3.12 -', '"/usr/bin/python3" -c "print(1)"', 'powershell -Command "Remove-Item x"']);
    allowed(['"C:\\Program Files\\nodejs\\node.exe" app.js', 'python.cmd -c "print(1)"', 'cmd /c "del C:\\Temp\\"'], windows);
    refused(['"C:\\Tools\\miner.exe" --go'], windows);
});

test('shell script is wrapped, an ordinary line is not', () => {
    for (const c of ['cd /tmp\nls -la', 'for f in *.log; do wc -l "$f"; done', 'cd /srv && git pull', '(cd /tmp && ls)', '[ -d /tmp ] && echo yes',
        'PID=$(pgrep app); echo $PID', 'uname -a; echo ---; command -v git && git --version']) {
        const plan = linux.shellWrapPlan(c);
        assert.deepEqual(plan?.argv, ['bash', '-c', c], c);
    }
    for (const c of ['ls -la', '', './run.sh', '../bin/run.sh', 'grep -rn "for" src | head -5', 'echo done', 'python3 run.py; cd /tmp', 'echo "unclosed $(x)', 'ls; evilcmd']) {
        assert.equal(linux.shellWrapPlan(c), null, c);
    }
    assert.equal(windows.shellWrapPlan('cd x; dir').argv[0], 'powershell');
    const plan = linux.shellWrapPlan('for i in 1 2 3; do printf "$i"; done');
    if (process.platform !== 'win32') assert.equal(execFileSync(plan.argv[0], plan.argv.slice(1), { encoding: 'utf8' }), '123');
});

test('a refusal names the real reason', () => {
    const why = (c) => linux.commandNotAllowedMessage(c, (n) => n === 'browser_navigate');
    assert.match(why('which foo && foo --version'), /"foo" is not allowed/);
    assert.match(why('echo "unclosed'), /quote is not closed/);
    assert.match(why('echo $(evil)'), /bash -c/);
    assert.match(why('evilcmd'), /TRICORDER_ALLOWED_COMMANDS/);
    assert.match(why('browser_navigate --url x | head'), /is not a shell command, it is one of your tools/);
});

test('names from TRICORDER_ALLOWED_COMMANDS are accepted', () => {
    process.env.TRICORDER_ALLOWED_COMMANDS = 'pypy, my-tool';
    try { allowed(['pypy -c "print(1); print(2)"', 'my-tool --go'], load(process.platform)); }
    finally { delete process.env.TRICORDER_ALLOWED_COMMANDS; delete require.cache[MODULE]; }
});
