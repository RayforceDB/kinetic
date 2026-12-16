// Run unprivileged on Linux: bun packaging/hub-entry-test.mjs
// Companion to packaging/test.sh (normal node installation and update).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

assert.notEqual(process.getuid(), 0, 'Run unprivileged');
const install = readFileSync(new URL('../install.sh', import.meta.url), 'utf8');
const root = mkdtempSync(resolve(tmpdir(), 'entry-'));
const origin = `${root}/origin`, queue = `${root}/queue`, marker = `${root}/migrated`;
const env = { HOME: root, PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1',
  GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_GLOBAL: '/dev/null' };
const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";

function fixture() {
  mkdirSync(`${origin}/packaging/hub`, { recursive: true });
  writeFileSync(`${origin}/packaging/hub/migrate.sh`, `git rev-parse HEAD >> ${quote(marker)}\n`);
  const git = (...args) => execFileSync('/usr/bin/git', args, { cwd: origin, env, encoding: 'utf8' }).trim();
  git('init', '-q', '--template=', '-b', 'main');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  return git('rev-parse', 'HEAD');
}

function responses(head, attempt = 1) {
  const green = { head_sha: head, status: 'completed', conclusion: 'success' };
  const repo = { full_name: 'RayforceDB/kinetic' };
  const run = { ...green, id: 43, run_attempt: attempt, event: 'push', head_branch: 'main',
    path: '.github/workflows/test.yml', repository: repo, head_repository: repo };
  const job = { ...green, name: 'Kinetic suite', run_id: 43, run_attempt: attempt };
  return [
    ['/git/ref/heads/main', { ref: 'refs/heads/main', object: { type: 'commit', sha: head } }],
    [`/actions/workflows/test.yml/runs?event=push&branch=main&head_sha=${head}`, { total_count: 1, workflow_runs: [run] }],
    [`/actions/runs/43/attempts/${attempt}/jobs?per_page=100`, { total_count: 1, jobs: [job] }],
  ];
}

// Both verifier processes consume one queue. Unexpected URLs leave it nonempty,
// so a broken mock cannot masquerade as an expected rejection.
function offlineInstaller() {
  const mock = `
    const queue = ${JSON.stringify(queue).replaceAll("'", '\\u0027')};
    const offline = async url => {
      const pending = await Bun.file(queue).json();
      const [path, body] = pending.shift();
      if (url !== "https://api.github.com/repos/RayforceDB/kinetic" + path)
        throw Error("Unexpected request: " + url);
      await Bun.write(queue, JSON.stringify(pending));
      return Response.json(body);
    };
  `;
  // Substitute only fixture boundaries, in memory. Stop on source drift.
  let source = install;
  for (const [from, to, count = 1] of [
    ['PATH=/usr/local/bin:/usr/bin:/bin', 'PATH=/usr/bin:/bin'],
    ['[ "$(id -u)" = 0 ]', '[ "$(id -u)" != 0 ]'],
    ['/usr/local/bin/bun', quote(process.execPath), 2],
    ['cd /\n', 'cd "$HOME"\n'],
    ['/var/tmp/kinetic-installer.', '"$HOME"/kinetic-installer.'],
    ['HOME=/root', 'HOME="$HOME"'],
    ['const repo=', mock + 'const repo='],
    ['await fetch(', 'await offline('],
    ['GIT_ALLOW_PROTOCOL=https', 'GIT_ALLOW_PROTOCOL=file'],
    ['https://github.com/RayforceDB/kinetic.git', quote(pathToFileURL(origin).href)],
  ]) {
    assert.equal(source.split(from).length - 1, count, from);
    source = source.replaceAll(from, () => to);
  }
  assert(!source.includes('fetch('));
  return source;
}

try {
  const head = fixture(), other = 'a'.repeat(40), input = offlineInstaller();
  function check(name, pending, error, args = ['--hub']) {
    writeFileSync(queue, JSON.stringify(pending));
    const r = spawnSync('/bin/sh', ['-s', '--', ...args], { cwd: root, env, input, encoding: 'utf8', timeout: 20000 });
    assert.equal(r.status, error ? 1 : 0, `${name}: ${r.stderr}`);
    if (error) {
      assert(r.stderr.includes(error), r.stderr);
      assert(!existsSync(marker), name);
    } else {
      assert.equal(readFileSync(marker, 'utf8'), head + '\n');
      rmSync(marker);
    }
    assert.deepEqual(JSON.parse(readFileSync(queue, 'utf8')), [], name);
    assert(!readdirSync(root).some(f => f.startsWith('kinetic-installer.')), name);
    console.log('ok:', name);
  }
  const changed = 'main or its checks changed';
  check('extra argument', [], 'usage: install.sh --hub', ['--hub', 'extra']);
  check('verified checkout', [...responses(head), ...responses(head)]);
  check('wrong checkout', responses(other), changed);
  check('moving main', [...responses(head), ...responses(other)], changed);
  check('new attempt', [...responses(head), ...responses(head, 2)], changed);
  for (const change of [{ conclusion: 'failure' }, { status: 'in_progress', conclusion: null },
    { head_sha: other }, { event: 'pull_request' }]) {
    const pending = responses(head).slice(0, 2);
    Object.assign(pending[1][1].workflow_runs[0], change);
    check(`reject run ${JSON.stringify(change)}`, pending, 'Main test run missing or not green');
  }
  for (const recheck of [false, true]) {
    const pending = responses(head);
    pending[2][1].jobs[0].conclusion = 'failure';
    check(`failed suite ${recheck ? 'after' : 'before'} clone`,
      recheck ? [...responses(head), ...pending] : pending, 'Kinetic suite not green');
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
