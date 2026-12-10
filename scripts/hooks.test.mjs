// Proves a merge reaches a local bare remote through .githooks/post-merge.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

test('a fast-forward of a seat branch pushes with force-with-lease', async () => {
  const w = await world();
  try {
    git(w.work, ['checkout', '-q', '-b', 'slot/w8']);
    await writeFile(join(w.work, 'seat.txt'), 'old\n');
    git(w.work, ['add', 'seat.txt']);
    git(w.work, ['commit', '-qm', 'seat']);
    git(w.work, ['push', '-q', '-u', 'origin', 'slot/w8']);
    const old = tip(w.work);
    git(w.work, ['checkout', '-q', 'integration']);
    git(w.work, ['branch', '-f', 'slot/w8', 'integration']);
    await writeFile(join(w.work, 'c.txt'), 'baseline\n');
    git(w.work, ['add', 'c.txt']);
    git(w.work, ['commit', '-qm', 'baseline']);
    const baseline = tip(w.work);
    await enableHooks(w.main, w.work);
    git(w.work, ['checkout', '-q', 'slot/w8']);
    git(w.work, ['merge', '--ff-only', '-q', 'integration']);
    assert.equal(tip(w.work), baseline);
    assert.notEqual(old, baseline);
    assert.equal(await waitForTip(w.remote, 'slot/w8', baseline), baseline);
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
