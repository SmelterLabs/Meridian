// Proves a merge reaches a local bare remote through .githooks/post-merge, and which pushes
// .githooks/pre-push sends through which gate.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const hooksSource = join(repoRoot, '.githooks');
const shell = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'sh';

let localVars;

function cleanGitEnv() {
  if (!localVars) {
    const bare = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')));
    const listed = execFileSync('git', ['rev-parse', '--local-env-vars'], {
      env: bare, encoding: 'utf8', windowsHide: true,
    });
    localVars = new Set(listed.split(/\r?\n/).map((line) => line.trim().toUpperCase()).filter(Boolean));
  }
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !localVars.has(key.toUpperCase())));
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd, env: cleanGitEnv(), encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function tip(cwd, ref = 'HEAD') {
  return git(cwd, ['rev-parse', ref]).trim();
}

function remoteTip(remote, branch) {
  try {
    return git(remote, ['rev-parse', 'refs/heads/' + branch]).trim();
  } catch {
    return null;
  }
}

async function world() {
  const dir = await mkdtemp(join(tmpdir(), "meridian hooks' "));
  const remote = join(dir, 'remote.git');
  const main = join(dir, 'main');
  const work = join(dir, 'work');
  git(dir, ['init', '--bare', '-q', 'remote.git']);
  git(dir, ['init', '-q', '-b', 'integration', '--template=', main]);
  git(main, ['config', 'user.email', 'hook@example.invalid']);
  git(main, ['config', 'user.name', 'Hook Test']);
  git(main, ['config', 'core.autocrlf', 'false']);
  git(main, ['config', 'commit.gpgsign', 'false']);
  await writeFile(join(main, 'a.txt'), 'base\n');
  git(main, ['add', 'a.txt']);
  git(main, ['commit', '-qm', 'base']);
  git(main, ['remote', 'add', 'origin', remote]);
  git(main, ['push', '-q', '-u', 'origin', 'HEAD']);
  // The branch under test is checked out only in the linked worktree.
  git(main, ['checkout', '-q', '-b', 'parking']);
  git(main, ['worktree', 'add', '-q', work, 'integration']);
  return { dir, remote, main, work };
}

async function enableHooks(main, work) {
  await cp(hooksSource, join(work, '.githooks'), { recursive: true });
  await mkdir(join(work, 'scripts'), { recursive: true });
  await writeFile(join(work, 'scripts', 'gate.mjs'), 'process.exit(0)\n');
  git(main, ['config', 'core.hooksPath', '.githooks']);
}

async function waitForTip(remote, branch, want, ms = 30000) {
  const start = Date.now();
  let got = null;
  while (Date.now() - start < ms) {
    got = remoteTip(remote, branch);
    if (got === want) return got;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const gitDir = git(join(remote, '..', 'work'), ['rev-parse', '--absolute-git-dir']).trim();
  let log = '';
  try { log = await readFile(join(gitDir, 'autopush.log'), 'utf8'); } catch { /* none yet */ }
  let fail = '';
  try { fail = await readFile(join(gitDir, 'autopush.failed'), 'utf8'); } catch { /* none */ }
  throw new Error('remote ' + branch + ' stayed ' + got + ', wanted ' + want + '\n' + log + fail);
}

async function logText(work) {
  const gitDir = git(work, ['rev-parse', '--absolute-git-dir']).trim();
  try {
    return await readFile(join(gitDir, 'autopush.log'), 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return '';
    throw error;
  }
}

async function staysUnpushed(remote, branch, before, work, ms = 8000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    const got = remoteTip(remote, branch);
    if (got !== before) throw new Error('push landed on ' + branch + ' at ' + got + '\n' + await logText(work));
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

test('a no-ff merge in a worktree reaches the remote through the hook', async () => {
  const w = await world();
  try {
    git(w.work, ['checkout', '-q', '-b', 'side']);
    await writeFile(join(w.work, 'b.txt'), 'side\n');
    git(w.work, ['add', 'b.txt']);
    git(w.work, ['commit', '-qm', 'side']);
    git(w.work, ['checkout', '-q', 'integration']);
    await enableHooks(w.main, w.work);
    git(w.work, ['merge', '--no-ff', '-q', '-m', 'merge side', 'side']);
    assert.equal(await waitForTip(w.remote, 'integration', tip(w.work)), tip(w.work));
  } finally {
    await rm(w.dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
});

test('a fast-forward in a worktree reaches the remote through the hook', async () => {
  const w = await world();
  try {
    git(w.work, ['checkout', '-q', '-b', 'side']);
    await writeFile(join(w.work, 'b.txt'), 'forward\n');
    git(w.work, ['add', 'b.txt']);
    git(w.work, ['commit', '-qm', 'forward']);
    git(w.work, ['checkout', '-q', 'integration']);
    await enableHooks(w.main, w.work);
    git(w.work, ['merge', '--ff-only', '-q', 'side']);
    assert.equal(await waitForTip(w.remote, 'integration', tip(w.work)), tip(w.work));
  } finally {
    await rm(w.dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
});

test('an unresolved merge logs one line and does not push', async () => {
  const w = await world();
  try {
    git(w.work, ['checkout', '-q', '-b', 'topic']);
    await writeFile(join(w.work, 'a.txt'), 'left\n');
    git(w.work, ['add', 'a.txt']);
    git(w.work, ['commit', '-qm', 'left']);
    git(w.work, ['checkout', '-q', 'integration']);
    await writeFile(join(w.work, 'a.txt'), 'right\n');
    git(w.work, ['add', 'a.txt']);
    git(w.work, ['commit', '-qm', 'right']);
    const before = remoteTip(w.remote, 'integration');
    await enableHooks(w.main, w.work);
    assert.throws(() => git(w.work, ['merge', '--no-ff', 'topic']));
    execFileSync(shell, [join(w.work, '.githooks', 'post-commit')], {
      cwd: w.work, env: cleanGitEnv(), encoding: 'utf8', windowsHide: true,
    });
    assert.equal((await logText(w.work)).trim(), 'auto-push skipped for integration; a merge or rebase is still in progress');
    await staysUnpushed(w.remote, 'integration', before, w.work);
  } finally {
    await rm(w.dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
});

test('a rebase in progress logs one line and does not push', async () => {
  const w = await world();
  try {
    git(w.work, ['checkout', '-q', '-b', 'topic']);
    await writeFile(join(w.work, 'c.txt'), 'topic\n');
    git(w.work, ['add', 'c.txt']);
    git(w.work, ['commit', '-qm', 'topic']);
    git(w.work, ['checkout', '-q', 'integration']);
    await writeFile(join(w.work, 'd.txt'), 'mainline\n');
    git(w.work, ['add', 'd.txt']);
    git(w.work, ['commit', '-qm', 'mainline']);
    await enableHooks(w.main, w.work);
    git(w.work, ['checkout', '-q', 'topic']);
    git(w.work, ['rebase', 'integration']);
    const log = (await logText(w.work)).trim();
    assert.equal(log, 'auto-push skipped; a merge or rebase is still in progress');
    await staysUnpushed(w.remote, 'topic', null, w.work);
  } finally {
    await rm(w.dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
});

// ---- pre-push: which pushes run the gate, and which gate ----

const gitShells = process.platform === 'win32'
  ? ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\sh.exe'].filter((path) => existsSync(path))
  : ['sh'];

// Only pre-push is installed, so a commit made here starts no background push. The gate is a
// stand-in that notes how it was called and exits as HOOK_TEST_GATE_EXIT says.
async function prePushWorld() {
  const w = await world();
  await mkdir(join(w.work, '.githooks'), { recursive: true });
  await cp(join(hooksSource, 'pre-push'), join(w.work, '.githooks', 'pre-push'));
  await mkdir(join(w.work, 'scripts'), { recursive: true });
  await writeFile(join(w.work, 'scripts', 'gate.mjs'), [
    "import { appendFileSync } from 'node:fs';",
    "appendFileSync(process.env.HOOK_TEST_GATE_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');",
    'process.exit(Number(process.env.HOOK_TEST_GATE_EXIT || 0));',
    '',
  ].join('\n'));
  git(w.main, ['config', 'core.hooksPath', '.githooks']);
  return { ...w, gateLog: join(w.dir, 'gate.log') };
}

function hookEnv(w, extra = {}) {
  const env = { ...cleanGitEnv(), HOOK_TEST_GATE_LOG: w.gateLog, ...extra };
  if (!('MERIDIAN_AUTOPUSH' in extra)) delete env.MERIDIAN_AUTOPUSH;
  return env;
}

function push(w, args, extra) {
  const done = spawnSync('git', ['push', 'origin', ...args], {
    cwd: w.work, env: hookEnv(w, extra), encoding: 'utf8', windowsHide: true,
  });
  return { code: done.status, text: done.stdout + done.stderr };
}

// Every call of the gate since the last look: one array of arguments per call.
async function gateCalls(w) {
  let text = '';
  try { text = await readFile(w.gateLog, 'utf8'); } catch { /* the gate never ran */ }
  await rm(w.gateLog, { force: true });
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

async function commit(w, file, text) {
  await mkdir(join(w.work, file, '..'), { recursive: true });
  await writeFile(join(w.work, file), text);
  git(w.work, ['add', '--', file]);
  git(w.work, ['commit', '-qm', 'change ' + file]);
  return tip(w.work);
}

const QUICK = [['--quick']];
const FULL = [[]];
const cleanup = (w) => rm(w.dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });

test('a push that sends nothing does not run the gate', async () => {
  const w = await prePushWorld();
  try {
    const upToDate = push(w, ['refs/heads/integration:refs/heads/integration']);
    assert.equal(upToDate.code, 0, upToDate.text);
    assert.match(upToDate.text, /Everything up-to-date/);
    assert.deepEqual(await gateCalls(w), []);

    git(w.work, ['tag', 'v-test']);
    assert.equal(push(w, ['--no-verify', '--tags']).code, 0);
    const tags = push(w, ['--tags', 'refs/heads/integration:refs/heads/integration']);
    assert.equal(tags.code, 0, tags.text);
    assert.deepEqual(await gateCalls(w), []);

    // A gate that would refuse is not asked either: nothing is leaving.
    assert.equal(push(w, ['refs/heads/integration:refs/heads/integration'], { HOOK_TEST_GATE_EXIT: '1' }).code, 0);
    assert.deepEqual(await gateCalls(w), []);
  } finally {
    await cleanup(w);
  }
});

test('a push that sends a commit runs the quick gate once, and a refusing gate stops it', async () => {
  const w = await prePushWorld();
  try {
    const first = await commit(w, 'b.txt', 'one\n');
    const sent = push(w, ['refs/heads/integration:refs/heads/integration']);
    assert.equal(sent.code, 0, sent.text);
    assert.match(sent.text, /pre-push: pnpm gate --quick/);
    assert.deepEqual(await gateCalls(w), QUICK);
    assert.equal(remoteTip(w.remote, 'integration'), first);

    await commit(w, 'b.txt', 'two\n');
    const refused = push(w, ['refs/heads/integration:refs/heads/integration'], { HOOK_TEST_GATE_EXIT: '1' });
    assert.notEqual(refused.code, 0);
    assert.deepEqual(await gateCalls(w), QUICK);
    assert.equal(remoteTip(w.remote, 'integration'), first);
  } finally {
    await cleanup(w);
  }
});

test('a push by hand that changes apps/ runs the full gate; the background push runs the quick one', async () => {
  const w = await prePushWorld();
  try {
    await commit(w, 'apps/ui/x.txt', 'one\n');
    const byHand = push(w, ['refs/heads/integration:refs/heads/integration']);
    assert.equal(byHand.code, 0, byHand.text);
    assert.match(byHand.text, /pre-push: pnpm gate\r?\n/);
    assert.deepEqual(await gateCalls(w), FULL);

    await commit(w, 'apps/ui/x.txt', 'two\n');
    assert.equal(push(w, ['refs/heads/integration:refs/heads/integration'], { MERIDIAN_AUTOPUSH: '1' }).code, 0);
    assert.deepEqual(await gateCalls(w), QUICK);

    // A new branch has no remote commit to compare with: its own commit is read.
    await commit(w, 'apps/bridge/y.txt', 'three\n');
    assert.equal(push(w, ['HEAD:refs/heads/fresh']).code, 0);
    assert.deepEqual(await gateCalls(w), FULL);
  } finally {
    await cleanup(w);
  }
});

test('several refs in one push run one gate, full when any of them changes apps/', async () => {
  const w = await prePushWorld();
  try {
    await commit(w, 'b.txt', 'plain\n');
    const plain = tip(w.work);
    assert.equal(push(w, [plain + ':refs/heads/one', plain + ':refs/heads/two', plain + ':refs/heads/three']).code, 0);
    assert.deepEqual(await gateCalls(w), QUICK);

    const apps = await commit(w, 'apps/ui/x.txt', 'apps\n');
    const more = await commit(w, 'c.txt', 'after\n');
    // The remote already has `one` at `plain`, so only the other two are sent.
    assert.equal(push(w, [plain + ':refs/heads/one', apps + ':refs/heads/two', more + ':refs/heads/three']).code, 0);
    assert.deepEqual(await gateCalls(w), FULL);
    assert.equal(remoteTip(w.remote, 'three'), more);
  } finally {
    await cleanup(w);
  }
});

test('a delete, a new tag, a forced push, main and an unusual branch name each still run the gate', async () => {
  const w = await prePushWorld();
  try {
    const base = tip(w.work);
    assert.equal(push(w, ['--no-verify', base + ':refs/heads/gone']).code, 0);
    const deleted = push(w, ['--delete', 'refs/heads/gone']);
    assert.equal(deleted.code, 0, deleted.text);
    assert.deepEqual(await gateCalls(w), QUICK);
    assert.equal(remoteTip(w.remote, 'gone'), null);

    // A delete that the gate refuses does not happen.
    assert.equal(push(w, ['--no-verify', base + ':refs/heads/kept']).code, 0);
    assert.notEqual(push(w, ['--delete', 'refs/heads/kept'], { HOOK_TEST_GATE_EXIT: '1' }).code, 0);
    assert.deepEqual(await gateCalls(w), QUICK);
    assert.equal(remoteTip(w.remote, 'kept'), base);

    // A tag on a commit the remote already has still sends a ref.
    git(w.work, ['tag', 'v-new']);
    assert.equal(push(w, ['refs/tags/v-new']).code, 0);
    assert.deepEqual(await gateCalls(w), QUICK);

    await commit(w, 'b.txt', 'first\n');
    assert.equal(push(w, ['--no-verify', 'HEAD:refs/heads/rewritten']).code, 0);
    git(w.work, ['commit', '-q', '--amend', '-m', 'rewritten']);
    const forced = push(w, ['--force', 'HEAD:refs/heads/rewritten']);
    assert.equal(forced.code, 0, forced.text);
    assert.deepEqual(await gateCalls(w), QUICK);
    assert.equal(remoteTip(w.remote, 'rewritten'), tip(w.work));

    assert.equal(push(w, ['HEAD:refs/heads/main']).code, 0);
    assert.deepEqual(await gateCalls(w), QUICK);

    const odd = "we!rd/\u00fc-'q'$x(1)&y;z";
    const named = push(w, ['HEAD:refs/heads/' + odd]);
    assert.equal(named.code, 0, named.text);
    assert.deepEqual(await gateCalls(w), QUICK);
    assert.equal(remoteTip(w.remote, odd), tip(w.work));
  } finally {
    await cleanup(w);
  }
});

test('missing dependencies are installed before the gate, and not when nothing is sent', async () => {
  const w = await prePushWorld();
  try {
    // A stand-in pnpm, first on PATH, that notes its arguments.
    const bin = join(w.dir, 'bin');
    const pnpmLog = join(w.dir, 'pnpm.log');
    await mkdir(bin);
    await writeFile(join(bin, 'pnpm'), '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$HOOK_TEST_PNPM_LOG"\n', { mode: 0o755 });
    await writeFile(join(w.work, 'pnpm-lock.yaml'), '');
    const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
    const extra = { [pathKey]: bin + delimiter + process.env[pathKey], HOOK_TEST_PNPM_LOG: pnpmLog };

    assert.equal(push(w, ['refs/heads/integration:refs/heads/integration'], extra).code, 0);
    assert.equal(existsSync(pnpmLog), false);
    assert.deepEqual(await gateCalls(w), []);

    await commit(w, 'b.txt', 'one\n');
    const sent = push(w, ['refs/heads/integration:refs/heads/integration'], extra);
    assert.equal(sent.code, 0, sent.text);
    assert.match(sent.text, /pre-push: installing dependencies/);
    assert.match(await readFile(pnpmLog, 'utf8'), /install --frozen-lockfile --prefer-offline/);
    assert.deepEqual(await gateCalls(w), QUICK);
  } finally {
    await cleanup(w);
  }
});

test('the hook run by each shell Git ships: no input skips the gate, any ref line runs it', async () => {
  assert.ok(gitShells.length > 0, 'No Git Bash or sh found in the default Git for Windows installation');
  const w = await prePushWorld();
  try {
    const head = tip(w.work);
    const zero = '0'.repeat(40);
    const line = 'refs/heads/integration ' + head + ' refs/heads/integration ' + head;
    const cases = [
      ['', []],
      ['\n', []],
      [line + '\n', QUICK],
      // Git ends every line; a line cut short still counts as a ref.
      [line, QUICK],
      ['(delete) ' + zero + ' refs/heads/gone ' + head + '\n', QUICK],
      ['\n' + line + '\n' + line + '\n', QUICK],
    ];
    for (const hookShell of gitShells) {
      for (const [input, want] of cases) {
        const ran = spawnSync(hookShell, [join(w.work, '.githooks', 'pre-push'), 'origin', w.remote], {
          cwd: w.work, env: hookEnv(w), input, encoding: 'utf8', windowsHide: true,
        });
        assert.equal(ran.status, 0, hookShell + ' ' + JSON.stringify(input) + ' ' + ran.stderr);
        assert.deepEqual(await gateCalls(w), want, hookShell + ' ' + JSON.stringify(input));
      }
    }
  } finally {
    await cleanup(w);
  }
});

test('the background push after a commit runs the quick gate, also for a change in apps/', async () => {
  const w = await prePushWorld();
  try {
    await cp(hooksSource, join(w.work, '.githooks'), { recursive: true });
    // post-commit starts the push itself, so the stand-in gate's log goes in through this process.
    const autopush = process.env.MERIDIAN_AUTOPUSH;
    process.env.HOOK_TEST_GATE_LOG = w.gateLog;
    delete process.env.MERIDIAN_AUTOPUSH;
    try {
      const made = await commit(w, 'apps/ui/x.txt', 'one\n');
      assert.equal(await waitForTip(w.remote, 'integration', made), made);
    } finally {
      delete process.env.HOOK_TEST_GATE_LOG;
      if (autopush !== undefined) process.env.MERIDIAN_AUTOPUSH = autopush;
    }
    assert.deepEqual(await gateCalls(w), QUICK);
  } finally {
    await cleanup(w);
  }
});
