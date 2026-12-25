'use strict';
/* What counts as deleting, killing or formatting (server/destructive.js), what a
   command's environment contains (server/exec-env.js). Nothing here is executed
   except one `env`. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { destructive, withhold } = require('../../server/destructive');
const { childEnv } = require('../../server/exec-env');

const sh = (command, cwd) => destructive('run_command', { command, ...(cwd ? { cwd } : {}) })?.what || null;

test('commands that delete, kill, format or throw work away are recognised, however they are wrapped', () => {
    for (const command of [
        'rm -rf ~/old', 'rm notes.txt', 'cd ~/Downloads && rm -rf *', 'sudo rm -rf /srv/x 2>/dev/null; echo "$?"', 'find ~/Downloads -type f -exec rm {} +', 'find /var/log -mtime +30 -delete',
        'find . -name "*.log" | xargs -0 rm -f', "ls | xargs -I{} sh -c 'rm {}'", 'for f in *.bak; do rm "$f"; done', 'if true; then\n  rm -r build\nfi', 'bash -c "rm -rf ~/x"', "ssh host 'rm -rf /srv/data'",
        'echo "rm -rf ~/x" | bash', 'bash <<EOF\nrm -rf ~/x\nEOF', 'echo $(rm -rf ~/x)', '`rm -rf ~/x`', 'FOO=1 nohup rm -rf ~/x &', 'timeout 10 rm -rf ~/x', '/bin/rm -rf ~/x', 'rsync -a --delete a/ b/',
        `python3 -c "import shutil; shutil.rmtree('/srv/x')"`, "python3 - <<'PY'\nimport os\nos.remove('/srv/x')\nPY", `python3 -c "import os; os.system('rm -rf ~/x')"`, `node -e "require('fs').rmSync('x')"`,
        'kill 1234', 'pkill -f python', 'pgrep python | xargs kill', 'systemctl reboot', 'systemctl --user stop app', 'docker rm -f x', 'docker system prune -af', 'docker compose down -v',
        'mkfs.ext4 /dev/sdb1', 'dd if=x.iso of=/dev/sdb bs=4M', 'cat x.img > /dev/sdb', 'git reset --hard origin/main', 'git clean -fd', 'git checkout -- .', 'git push --force', 'apt autoremove --purge',
        'crontab -r', 'truncate -s 0 ~/.bashrc', '> ~/.bashrc', 'sqlite3 a.db "DELETE FROM items"', 'curl -X DELETE http://127.0.0.1:1/x',
        'del /s /q docs', 'cmd /c "del /s docs"', 'powershell -Command "Remove-Item docs -Recurse"', 'taskkill /im app.exe /f', 'rmdir /s /q docs',
    ]) assert.ok(sh(command), command);
});

test('looking, writing and ordinary work are not held up', () => {
    for (const command of [
        'ls -la ~/Downloads', 'find . -name "*.js" -exec grep -l rm {} +', 'ps aux | grep python', 'kill -0 123', 'grep "rm -rf" install.sh', 'echo "rm -rf ~/x"', "echo 'pkill -f x' >> notes.txt", 'man rm', '# rm -rf ~/x\nls',
        'git status; git add -A && git commit -m "remove old files"', 'git push', 'git checkout -b new', 'docker ps -a', 'systemctl restart app', 'fdisk -l', 'echo hi > out.txt', 'python3 build.py > log.txt 2>&1',
        'cat > f.txt <<EOF\nrm -rf ~/x\nEOF', 'rsync -a a/ b/', 'sqlite3 x.db "SELECT * FROM t"', 'npm run clean', 'cmd &> all.log', 'cmd /c dir', 'mkdir x', 'rmdir empty',
    ]) assert.equal(sh(command), null, command);
});

test('a model clears its own scratch places without a question, and only those', { skip: process.platform === 'win32' }, () => {
    const dir = fs.mkdtempSync(path.join('/tmp', 'guard-'));
    const link = path.join(dir, 'link');
    try {
        fs.symlinkSync(os.homedir(), link);
        for (const c of ['rm -f /tmp/test-1.txt', 'rm -rf /tmp/build/*', 'cd /tmp/build && rm -rf out', `find ${dir} -name "*.tmp" -delete`]) assert.equal(sh(c), null, c);
        for (const c of ['rm -rf /tmp', 'rm -rf /tmp/*', 'rm -rf /tmp/app-*', 'rm -rf /tmp/../srv/x', 'rm -rf /tmp/a ~/b', 'rm -rf /tmp/$X/../..', `rm -rf ${link}/*`]) assert.ok(sh(c), c);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the other tools that can do the same', () => {
    for (const [name, args] of [['agent_spawn', { command: 'rm -rf ~/x' }], ['create_task', { name: 'x', command: 'pkill -f python' }], ['task_update', { id: 'x', command: 'rm -rf ~/x' }],
        ['process_manager', { action: 'kill', name: 'python' }], ['sqlite_manager', { action: 'delete', table: 'x' }], ['sqlite_manager', { action: 'execute_query', query: 'DROP TABLE x' }]]) assert.ok(destructive(name, args), name);
    for (const [name, args] of [['process_manager', { action: 'list' }], ['write_file', { path: 'a', content: 'rm -rf ~/x' }], ['run_command', undefined], ['web_search', null], ['create_task', { name: 'x', prompt: 'rm -rf' }]]) assert.equal(destructive(name, args), null, name);
});

test('a run nobody is watching holds it back and says so', () => {
    const call = (id, command) => ({ id, type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command }) } });
    const { run, held } = withhold([call('a', 'ls'), call('b', 'rm -rf ~/photos')]);
    assert.deepEqual(run.map(c => c.id), ['a']);
    assert.equal(held[0].tool_call_id, 'b');
    assert.match(held[0].output, /NOT RUN: this deletes files/);
});

test('a command does not inherit the server\'s credentials', { skip: process.platform === 'win32' }, () => {
    const env = { PATH: process.env.PATH, HOME: '/home/x', SSH_AUTH_SOCK: '/run/x', KEYBOARD_LAYOUT: 'us', SITE_PW: 's', SMTP_PASS: 'm', LLM_API_KEY: 'k', GITHUB_TOKEN: 'g', HF_TOKEN: 'h' };
    const printed = execFileSync('env', { env: childEnv({ ...env, TRICORDER_EXEC_ENV_KEEP: 'HF_TOKEN' }), encoding: 'utf8' });
    assert.doesNotMatch(printed, /SITE_PW|SMTP_PASS|LLM_API_KEY|GITHUB_TOKEN/);
    for (const kept of ['HOME', 'SSH_AUTH_SOCK', 'KEYBOARD_LAYOUT', 'HF_TOKEN=h']) assert.match(printed, new RegExp(kept));
});
