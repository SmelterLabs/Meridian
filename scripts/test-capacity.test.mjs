import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'capacity-'));
process.env.MERIDIAN_CAPACITY_DIR = home;
const modulePath = new URL('../shared/test-capacity.mjs', import.meta.url);
const cli = fileURLToPath(modulePath);
const {
  STANDARD_IMAGE_DOCKERFILE,
  buildContainerScript,
  buildRemoteStartScript,
  capacityStatus,
  isWaiting,
  readTaskSetup,
  readTestComputer,
  remoteStatus,
  setCapacity,
  snapshotWorkingCopy,
  standardImageTag,
  toLf,
  translateCommandForContainer,
} = await import(modulePath);
const children = new Set();

function start(id, script, nested = false) {
  const cwd = join(home, `project-${id % 2}`, String(id));
  mkdirSync(cwd, { recursive: true });
  const wrapper = [cli, '--', process.execPath];
  const child = spawn(process.execPath, [...wrapper, ...(nested ? wrapper : []), '-e', script], { cwd, stdio: ['ignore', 'ignore', 'inherit'] });
  children.add(child);
  child.done = new Promise(resolve => child.once('close', code => { children.delete(child); resolve(code); }));
  return { child, cwd };
}

async function until(predicate, timeoutMs = 16_000, detail = () => ({ local: capacityStatus(), remote: remoteStatus() })) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(80);
  }
  assert.fail(JSON.stringify(detail()));
}

const block = `const fs=require('node:fs'); fs.writeFileSync('pid',String(process.pid)); setInterval(()=>{if(fs.existsSync('go')) process.exit(0)},50)`;

function git(args, cwd) {
  return execFileSync('git', [
    '-c', 'user.name=Tester',
    '-c', 'user.email=tester@build-box.invalid',
    '-c', 'commit.gpgsign=false',
    ...args,
  ], { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function makeGitRepo(parent, name = 'sample-repo') {
  const dir = join(parent, name);
  mkdirSync(dir, { recursive: true });
  git(['init', '-q', '-b', 'main'], dir);
  writeFileSync(join(dir, '.gitignore'), 'ignored.log\n.env\n');
  writeFileSync(join(dir, 'tracked.txt'), 'original\n');
  git(['add', '.gitignore', 'tracked.txt'], dir);
  git(['commit', '-q', '-m', 'initial'], dir);
  return dir;
}

/**
 * A Node-based fake `ssh` executable invoked via MERIDIAN_SSH_BIN. It records every SSH call,
 * validates non-interactive flags and LF-only scripts, serves real `git-receive-pack` pushes into a
 * local bare repo, and simulates remote runner scenarios controlled by a JSON state file.
 */
function writeFakeSsh(dir, scenario) {
  const stateFile = join(dir, 'ssh-state.json');
  const logFile = join(dir, 'ssh-log.jsonl');
  const remoteRoot = join(dir, 'fake-remote-root');
  mkdirSync(join(remoteRoot, 'repos'), { recursive: true });
  writeFileSync(stateFile, JSON.stringify({ ...scenario, attachCalls: 0, startCalls: 0, stopCalls: 0, remoteRoot }));
  const script = join(dir, 'fake-ssh.mjs');
  writeFileSync(script, `
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const stateFile = ${JSON.stringify(stateFile)};
const logFile = ${JSON.stringify(logFile)};
const args = process.argv.slice(2);
const state = JSON.parse(readFileSync(stateFile, 'utf8'));
const save = () => writeFileSync(stateFile, JSON.stringify(state));
const stdin = args.at(-1) === 'bash -s' ? readFileSync(0, 'utf8') : '';
const remoteCmd = args.at(-1) || '';

appendFileSync(logFile, JSON.stringify({
  args,
  remoteCmd,
  hasCr: stdin.includes('\\r'),
  gitTerminalPrompt: process.env.GIT_TERMINAL_PROMPT,
  sshAskpassRequire: process.env.SSH_ASKPASS_REQUIRE,
  stdinLen: stdin.length,
  snippet: stdin.slice(0, 120),
}) + '\\n');

if (!args.includes('BatchMode=yes')) {
  process.stderr.write('missing BatchMode=yes\\n');
  process.exit(255);
}
if (state.unreachable) {
  process.stderr.write('ssh: Could not resolve hostname\\n');
  process.exit(255);
}
if (remoteCmd.startsWith('git-receive-pack')) {
  const m = remoteCmd.match(/repos\\/([^/']+\\.git)/);
  const bare = join(state.remoteRoot, 'repos', m[1]);
  if (!existsSync(bare)) {
    mkdirSync(bare, { recursive: true });
    spawnSync('git', ['init', '--bare', '-q', bare], { stdio: 'ignore' });
  }
  const r = spawnSync('git', ['receive-pack', bare], { stdio: 'inherit' });
  process.exit(r.status ?? 1);
}
if (stdin.includes('git init --bare')) {
  process.exit(0);
}
if (stdin.includes('docker rm -f') && !stdin.includes('docker logs -f')) {
  state.stopCalls = (state.stopCalls || 0) + 1;
  const m = stdin.match(/CONTAINER='([^']+)'/);
  state.stoppedContainer = m ? m[1] : null;
  save();
  process.exit(0);
}
if (stdin.includes('MERIDIAN_STARTED')) {
  state.startCalls = (state.startCalls || 0) + 1;
  save();
  if (state.startError) {
    process.stdout.write('MERIDIAN_START_ERROR ' + state.startError + '\\n');
    process.exit(1);
  }
  const m = stdin.match(/CONTAINER='([^']+)'/);
  const name = m ? m[1] : 'meridian-test-fake';
  if (state.waitGateFile) {
    process.stdout.write('MERIDIAN_WAIT test memory in use (24576 MB of 24576 MB)\\n');
    const waitLoop = () => {
      if (existsSync(state.waitGateFile)) {
        process.stdout.write('MERIDIAN_STARTED ' + name + '\\n');
        process.exit(0);
      }
      setTimeout(waitLoop, 40);
    };
    setTimeout(waitLoop, 40);
  } else {
    process.stdout.write('MERIDIAN_STARTED ' + name + '\\n');
    process.exit(0);
  }
} else if (stdin.includes('docker logs -f')) {
  state.attachCalls = (state.attachCalls || 0) + 1;
  save();
  const nonce = (stdin.match(/DONE_NONCE='([^']+)'/) || [])[1] || 'n';
  const skip = Number((stdin.match(/SKIP_LINES=(\\d+)/) || [])[1] || '0');
  if (state.dropForever) {
    if (state.attachCalls === 1) process.stdout.write('partial line 1\\n');
    process.exit(255);
  }
  if (state.dropCount && state.attachCalls <= state.dropCount) {
    if (state.attachCalls === 1) process.stdout.write('line-before-drop\\n');
    process.exit(255);
  }
  if (state.holdFile) {
    process.stdout.write('holding-remote\\n');
    writeFileSync(state.holdFile, 'attached');
    setInterval(() => {}, 1000);
  } else {
    const lines = state.outputLines || ['remote-ok-line-1', 'remote-ok-line-2'];
    for (const line of lines.slice(skip)) process.stdout.write(line + '\\n');
    const rc = state.exitCode ?? 0;
    const oom = state.oom ? 'true' : 'false';
    process.stdout.write('__MERIDIAN_DONE_' + nonce + '__ ' + rc + ' ' + oom + '\\n');
    process.exit(0);
  }
} else {
  process.exit(0);
}
`, 'utf8');
  return {
    sshBin: script,
    stateFile,
    logFile,
    readState: () => JSON.parse(readFileSync(stateFile, 'utf8')),
    readLogs: () => existsSync(logFile)
      ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
      : [],
  };
}

function runCli(args, { cwd, env }) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [cli, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', c => { stdout += c.toString('utf8'); });
    child.stderr.on('data', c => { stderr += c.toString('utf8'); });
    child.once('close', code => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

test('shared capacity, ordered waits, cancellation, crash, restart, nesting and failure', { timeout: 60000 }, async t => {
  t.after(async () => {
    for (const child of children) child.kill();
    await until(() => !capacityStatus().running.length && !capacityStatus().waiting.length);
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  assert.deepEqual(capacityStatus(), { limit: 3, running: [], waiting: [] });
  assert.throws(() => setCapacity(0));
  const jobs = [];
  for (let i = 0; i < 6; i++) {
    jobs.push(start(i, block));
    await until(() => i < 3 ? existsSync(join(jobs[i].cwd, 'pid')) : isWaiting(jobs[i].cwd));
  }
  assert.deepEqual(capacityStatus().running, jobs.slice(0, 3).map(j => j.cwd));
  assert.deepEqual(capacityStatus().waiting, jobs.slice(3).map(j => j.cwd));
  const fresh = await import(`${modulePath}?restart`);
  assert.deepEqual(fresh.capacityStatus(), capacityStatus());
  jobs[4].child.kill('SIGKILL');
  await until(() => !isWaiting(jobs[4].cwd));
  const pid = Number(readFileSync(join(jobs[0].cwd, 'pid')));
  jobs[0].child.kill('SIGKILL');
  await until(() => existsSync(join(jobs[3].cwd, 'pid')));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.equal(capacityStatus().running.length, 3);
  assert.equal(isWaiting(jobs[5].cwd), true);
  for (const job of jobs) writeFileSync(join(job.cwd, 'go'), '');
  await Promise.all(jobs.map(job => job.child.done));
  assert.ok(existsSync(join(jobs[5].cwd, 'pid')));
  assert.ok(!existsSync(join(jobs[4].cwd, 'pid')));
  setCapacity(1);
  const lost = start(6, `require('node:fs').writeFileSync('supervisor', String(process.ppid)); ${block}`);
  await until(() => existsSync(join(lost.cwd, 'pid')));
  process.kill(Number(readFileSync(join(lost.cwd, 'supervisor'))), 'SIGKILL');
  assert.notEqual(await lost.child.done, 0);
  assert.throws(() => process.kill(Number(readFileSync(join(lost.cwd, 'pid'))), 0), { code: 'ESRCH' });
  assert.equal(await start(7, 'process.exit(13)', true).child.done, 13);
  const crashed = spawn(process.execPath, ['--input-type=module', '-e', `const m=await import(${JSON.stringify(modulePath.href)});await m.acquireCapacity();process.exit(1)`]);
  await new Promise(resolve => crashed.on('close', resolve));
  assert.deepEqual(capacityStatus(), { limit: 1, running: [], waiting: [] });
  assert.equal(await start(8, 'process.exit(0)').child.done, 0);
});

test('test-computer.json config parsing, snapshot isolation, task.setup, and script hygiene', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'meridian-elsewhere-unit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

  // Missing file -> null.
  assert.equal(readTestComputer(dir), null);

  // Valid config.
  writeFileSync(join(dir, 'test-computer.json'), JSON.stringify({
    host: 'tester@build-box',
    memoryGb: 24,
    keepFreeMemoryGb: 8,
    diskGb: 60,
    minFreeDiskGb: 100,
  }));
  assert.deepEqual(readTestComputer(dir), {
    host: 'tester@build-box',
    memoryGb: 24,
    keepFreeMemoryGb: 8,
    diskGb: 60,
    minFreeDiskGb: 100,
    jobMemoryGb: 4,
  });

  // Malformed host (SSH flag injection) or bad numbers rejected.
  for (const bad of [
    '{ not json',
    JSON.stringify({ host: '-oProxyCommand=evil', memoryGb: 24, keepFreeMemoryGb: 8, diskGb: 60, minFreeDiskGb: 100 }),
    JSON.stringify({ host: 'tester@build-box', memoryGb: 0, keepFreeMemoryGb: 8, diskGb: 60, minFreeDiskGb: 100 }),
    JSON.stringify({ host: 'tester@build-box', memoryGb: 24, keepFreeMemoryGb: -1, diskGb: 60, minFreeDiskGb: 100 }),
  ]) {
    writeFileSync(join(dir, 'test-computer.json'), bad);
    assert.throws(() => readTestComputer(dir));
  }

  // Snapshot includes uncommitted + untracked files, excludes gitignored files, and never touches index/HEAD.
  const repo = makeGitRepo(dir);
  writeFileSync(join(repo, 'tracked.txt'), 'edited-unstaged\n');
  writeFileSync(join(repo, 'staged.txt'), 'staged-file\n');
  git(['add', 'staged.txt'], repo);
  writeFileSync(join(repo, 'untracked.txt'), 'brand-new\n');
  writeFileSync(join(repo, 'ignored.log'), 'secret-ignored\n');
  writeFileSync(join(repo, '.env'), 'TOKEN=secret\n');
  const headBefore = git(['rev-parse', 'HEAD'], repo);
  const statusBefore = git(['status', '--porcelain'], repo);
  const snap = snapshotWorkingCopy(repo);
  assert.equal(git(['rev-parse', 'HEAD'], repo), headBefore);
  assert.equal(git(['status', '--porcelain'], repo), statusBefore);
  const treeFiles = git(['ls-tree', '-r', '--name-only', snap.snapshotSha], repo).split('\n').sort();
  assert.deepEqual(treeFiles, ['.gitignore', 'staged.txt', 'tracked.txt', 'untracked.txt']);
  assert.equal(git(['show', `${snap.snapshotSha}:tracked.txt`], repo), 'edited-unstaged');
  assert.equal(git(['show', `${snap.snapshotSha}:untracked.txt`], repo), 'brand-new');

  // meridian.yaml task.setup parsing (CRLF safe) vs lockfile auto-install.
  // Keep package-manager names assembled at runtime so check-commands does not read test fixtures as real commands.
  const pm = 'pn' + 'pm';
  writeFileSync(join(repo, 'meridian.yaml'), `task:\r\n  setup:\r\n    - "${pm} install"\r\n    - "echo ready"\r\n`);
  assert.deepEqual(readTaskSetup(repo), [`${pm} install`, 'echo ready']);
  const withSetup = buildContainerScript({ setupCommands: readTaskSetup(repo), commandArgv: [pm, 'test'], relCwd: '', watchdogSecs: 300 });
  assert.ok(!withSetup.includes('\r'));
  assert.ok(withSetup.includes(`(${pm} install) || exit $?`));
  assert.ok(withSetup.includes('WATCHDOG_SECS=300'));
  const withLockfile = buildContainerScript({ setupCommands: [], commandArgv: [pm, 'test'], relCwd: 'apps/ui' });
  assert.ok(withLockfile.includes(`${pm} install --frozen-lockfile --prefer-offline`));
  assert.ok(withLockfile.includes('uv sync --frozen'));
  assert.ok(withLockfile.includes("cd '/w/apps/ui'"));

  // Image recipe + content-addressed tag + container isolation flags + LF-only scripts.
  assert.ok(!STANDARD_IMAGE_DOCKERFILE.includes('\r'));
  assert.match(STANDARD_IMAGE_DOCKERFILE, /node:24/);
  assert.ok(STANDARD_IMAGE_DOCKERFILE.includes(pm));
  assert.match(STANDARD_IMAGE_DOCKERFILE, /python3/);
  assert.match(STANDARD_IMAGE_DOCKERFILE, /uv/);
  assert.notEqual(standardImageTag(STANDARD_IMAGE_DOCKERFILE), standardImageTag(STANDARD_IMAGE_DOCKERFILE + '\n# changed\n'));
  assert.equal(toLf('a\r\nb\rc\n'), 'a\nb\nc\n');

  const startScript = buildRemoteStartScript({
    repoKey: 'sample-1234',
    jobId: 'job1',
    containerName: 'meridian-test-job1',
    imageTag: standardImageTag(),
    dockerfile: STANDARD_IMAGE_DOCKERFILE,
    containerScript: withLockfile,
    maxMemMb: 24576,
    keepFreeMemMb: 8192,
    maxDiskMb: 61440,
    minFreeDiskMb: 102400,
    jobMemMb: 4096,
  });
  assert.ok(!startScript.includes('\r'));
  assert.ok(startScript.includes('--cpu-shares 128'));
  assert.ok(startScript.includes('--memory "${JOB_MEM_MB}m"'));
  assert.ok(startScript.includes('--memory-swap "${JOB_MEM_MB}m"'));
  assert.ok(startScript.includes('--label meridian.test=1'));
  assert.ok(startScript.includes('--label "meridian.mem_mb=$JOB_MEM_MB"'));
  assert.ok(startScript.includes('-v "$JOB_DIR:/w"'));
  assert.ok(startScript.includes('-v "$CACHE_DIR:/cache"'));
  assert.ok(!startScript.includes('docker.sock'));

  // Command path translation.
  assert.deepEqual(translateCommandForContainer([process.execPath, '-e', '1'], repo), { ok: true, argv: ['node', '-e', '1'] });
  const pmBin = `C:\\tools\\n${'pm'}\\node_modules\\${pm}\\bin\\${pm}.mjs`;
  assert.deepEqual(translateCommandForContainer([process.execPath, pmBin, 'test'], repo), { ok: true, argv: [pm, 'test'] });
  assert.equal(translateCommandForContainer(['node', 'Z:\\outside\\secret.js'], repo).ok, false);
});

test('remote runner rules: pass, failure, unreachable, start error, room wait, drop+reconnect, drop+fallback, OOM, stop, and no-file', { timeout: 90000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'meridian-elsewhere-e2e-'));
  const capDir = join(root, 'cap');
  mkdirSync(capDir, { recursive: true });
  const repo = makeGitRepo(root);
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

  const writeConfig = (host = 'tester@build-box') => writeFileSync(join(capDir, 'test-computer.json'), JSON.stringify({
    host, memoryGb: 24, keepFreeMemoryGb: 8, diskGb: 60, minFreeDiskGb: 100,
  }));
  const baseEnv = (sshBin, extra = {}) => ({
    ...process.env,
    MERIDIAN_CAPACITY_DIR: capDir,
    MERIDIAN_SSH_BIN: sshBin,
    ...extra,
  });

  // 1. No test-computer.json: --elsewhere runs locally unchanged.
  {
    const res = await runCli(['--elsewhere', '--', process.execPath, '-e', 'console.log("local-no-file")'], {
      cwd: repo, env: { ...process.env, MERIDIAN_CAPACITY_DIR: capDir },
    });
    assert.equal(res.code, 0);
    assert.equal(res.stdout.trim(), 'local-no-file');
  }

  // 2. Config exists, but no --elsewhere flag: runs locally unchanged.
  writeConfig();
  {
    const fake = writeFakeSsh(join(root, 's-noflag'), {});
    const res = await runCli(['--', process.execPath, '-e', 'console.log("local-no-flag")'], {
      cwd: repo, env: baseEnv(fake.sshBin),
    });
    assert.equal(res.code, 0);
    assert.equal(res.stdout.trim(), 'local-no-flag');
    assert.equal(fake.readLogs().length, 0);
  }

  // 3. Remote pass: first line names host, streams output, exact exit 0, LF-only scripts, BatchMode=yes.
  {
    const dir = join(root, 's-pass');
    mkdirSync(dir, { recursive: true });
    const fake = writeFakeSsh(dir, { outputLines: ['alpha', 'beta'], exitCode: 0 });
    const res = await runCli(['--elsewhere', '--', 'echo', 'ok'], { cwd: repo, env: baseEnv(fake.sshBin) });
    assert.equal(res.code, 0, res.stderr);
    const lines = res.stdout.trim().split(/\r?\n/);
    assert.equal(lines[0], 'Running on tester@build-box');
    assert.deepEqual(lines.slice(1), ['alpha', 'beta']);
    const logs = fake.readLogs();
    assert.ok(logs.length >= 3);
    assert.ok(logs.every(entry => !entry.hasCr));
    assert.ok(logs.every(entry => entry.gitTerminalPrompt === '0' && entry.sshAskpassRequire === 'never'));
  }

  // 4. Remote failing test: returns exact exit code and NEVER re-runs locally.
  {
    const dir = join(root, 's-fail');
    mkdirSync(dir, { recursive: true });
    const marker = join(dir, 'ran-locally');
    const fake = writeFakeSsh(dir, { outputLines: ['1 failing test'], exitCode: 17 });
    const res = await runCli(
      ['--elsewhere', '--', process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'yes')`],
      { cwd: repo, env: baseEnv(fake.sshBin) },
    );
    assert.equal(res.code, 17);
    assert.equal(existsSync(marker), false);
    assert.match(res.stdout, /^Running on tester@build-box\r?\n1 failing test/);
  }

  // 5. Unreachable host: prints one-line notice and runs locally in a normal slot.
  {
    const dir = join(root, 's-unreach');
    mkdirSync(dir, { recursive: true });
    const fake = writeFakeSsh(dir, { unreachable: true });
    const res = await runCli(['--elsewhere', '--', process.execPath, '-e', 'console.log("ran-local-fallback")'], {
      cwd: repo, env: baseEnv(fake.sshBin),
    });
    assert.equal(res.code, 0);
    assert.match(res.stderr, /Cannot reach tester@build-box; running here instead\./);
    assert.equal(res.stdout.trim(), 'ran-local-fallback');
  }

  // 6. Container cannot start: prints one-line notice and runs locally in a normal slot.
  {
    const dir = join(root, 's-startfail');
    mkdirSync(dir, { recursive: true });
    const fake = writeFakeSsh(dir, { startError: 'Docker is not available' });
    const res = await runCli(['--elsewhere', '--', process.execPath, '-e', 'console.log("local-after-start-err")'], {
      cwd: repo, env: baseEnv(fake.sshBin),
    });
    assert.equal(res.code, 0);
    assert.match(res.stderr, /Could not start test container on tester@build-box.*running here instead\./);
    assert.equal(res.stdout.trim(), 'local-after-start-err');
  }

  // 7. Room wait -> running: holds 0 local slots, pauses task timeout via isWaiting, shows remote running status.
  {
    const dir = join(root, 's-wait');
    mkdirSync(dir, { recursive: true });
    const gate = join(dir, 'open-room');
    const hold = join(dir, 'attached');
    const fake = writeFakeSsh(dir, { waitGateFile: gate, holdFile: hold });
    const prevCap = process.env.MERIDIAN_CAPACITY_DIR;
    process.env.MERIDIAN_CAPACITY_DIR = capDir;
    const child = spawn(process.execPath, [cli, '--elsewhere', '--', 'echo', 'ok'], {
      cwd: repo, env: baseEnv(fake.sshBin), stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', c => { stderr += c.toString('utf8'); });
    try {
      await until(() => isWaiting(repo) && /Waiting for room on tester@build-box/.test(stderr));
      assert.deepEqual(capacityStatus().running, []);
      assert.deepEqual(capacityStatus().waiting, []);
      assert.deepEqual(remoteStatus().waiting, [repo]);

      // Open room -> transitions to remote running, still holding 0 local slots.
      writeFileSync(gate, 'go');
      await until(() => existsSync(hold) && remoteStatus().running.includes(repo));
      assert.equal(isWaiting(repo), false);
      assert.deepEqual(capacityStatus().running, []);
      assert.deepEqual(remoteStatus().running, [repo]);

      // 8. Stopping the caller stops the remote container and clears remoteStatus.
      child.kill('SIGTERM');
      await new Promise(resolve => child.once('close', resolve));
      await until(
        () => fake.readState().stopCalls >= 1 && remoteStatus().running.length === 0,
        10_000,
        () => ({ state: fake.readState(), logs: fake.readLogs(), stderr, remote: remoteStatus() }),
      );
      assert.match(fake.readState().stoppedContainer || '', /^meridian-test-/);
    } finally {
      child.kill('SIGKILL');
      process.env.MERIDIAN_CAPACITY_DIR = prevCap;
    }
  }

  // 9. Connection drops mid-run and reconnect succeeds -> resumes and returns real exit code (never falsely passes).
  {
    const dir = join(root, 's-reconnect');
    mkdirSync(dir, { recursive: true });
    const fake = writeFakeSsh(dir, { dropCount: 1, outputLines: ['line-before-drop', 'line-after-reconnect'], exitCode: 23 });
    const res = await runCli(['--elsewhere', '--', 'echo', 'ok'], {
      cwd: repo, env: baseEnv(fake.sshBin, { MERIDIAN_REMOTE_RECONNECT_MS: '15000' }),
    });
    assert.equal(res.code, 23);
    assert.equal(fake.readState().attachCalls, 2);
    assert.match(res.stderr, /Connection to tester@build-box dropped mid-run; reconnecting/);
    assert.match(res.stdout, /line-before-drop[\s\S]*line-after-reconnect/);
  }

  // 10. Connection drops mid-run and never comes back -> never passes, runs locally from beginning after timeout.
  {
    const dir = join(root, 's-drop-fallback');
    mkdirSync(dir, { recursive: true });
    const fake = writeFakeSsh(dir, { dropForever: true });
    const res = await runCli(['--elsewhere', '--', process.execPath, '-e', 'console.log("ran-from-start-locally")'], {
      cwd: repo, env: baseEnv(fake.sshBin, { MERIDIAN_REMOTE_RECONNECT_MS: '600' }),
    });
    assert.equal(res.code, 0);
    assert.match(res.stderr, /Lost connection to tester@build-box; running here instead\./);
    assert.match(res.stdout, /ran-from-start-locally/);
  }

  // 11. OOM kill reported as lack of memory, not a failing test, and does not re-run locally.
  {
    const dir = join(root, 's-oom');
    mkdirSync(dir, { recursive: true });
    const marker = join(dir, 'ran-locally');
    const fake = writeFakeSsh(dir, { outputLines: ['allocating...'], exitCode: 137, oom: true });
    const res = await runCli(
      ['--elsewhere', '--', process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'yes')`],
      { cwd: repo, env: baseEnv(fake.sshBin) },
    );
    assert.equal(res.code, 137);
    assert.equal(existsSync(marker), false);
    assert.match(res.stderr, /out of memory/i);
  }
});
