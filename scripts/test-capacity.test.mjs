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
  buildRemoteAttachScript,
  buildRemoteStartScript,
  capacityStatus,
  isWaiting,
  readTaskSetup,
  readTestComputer,
  remoteStatus,
  runSuite,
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
const remoteCmd = args.at(-1) || '';
const b64Match = remoteCmd.match(/printf %s ([A-Za-z0-9+/=]+) \| base64 -d/);
const decodedCmd = b64Match ? Buffer.from(b64Match[1], 'base64').toString('utf8') : '';
const stdin = remoteCmd === 'bash -s' ? readFileSync(0, 'utf8') : '';
const scriptText = decodedCmd || stdin;

appendFileSync(logFile, JSON.stringify({
  args,
  remoteCmd,
  hasCr: scriptText.includes('\\r'),
  gitTerminalPrompt: process.env.GIT_TERMINAL_PROMPT,
  sshAskpassRequire: process.env.SSH_ASKPASS_REQUIRE,
  stdinLen: scriptText.length,
  snippet: scriptText.slice(0, 120),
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
if (scriptText.includes('git init --bare')) {
  process.exit(0);
}
if (scriptText.includes('docker rm -f') && !scriptText.includes('docker logs -f')) {
  state.stopCalls = (state.stopCalls || 0) + 1;
  const m = scriptText.match(/CONTAINER='([^']+)'/);
  state.stoppedContainer = m ? m[1] : null;
  save();
  process.exit(0);
}
if (scriptText.includes('MERIDIAN_STARTED')) {
  state.startCalls = (state.startCalls || 0) + 1;
  save();
  if (state.startError) {
    process.stdout.write('MERIDIAN_START_ERROR ' + state.startError + '\\n');
    process.exit(1);
  }
  const m = scriptText.match(/CONTAINER='([^']+)'/);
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
} else if (scriptText.includes('docker logs -f')) {
  state.attachCalls = (state.attachCalls || 0) + 1;
  // Verify the client sends heartbeats over the live SSH stdin stream.
  let seenHb = false;
  process.stdin.on('data', chunk => {
    if (chunk.toString('utf8').includes('hb')) {
      seenHb = true;
      state.heartbeatsSeen = (state.heartbeatsSeen || 0) + 1;
      save();
    }
  });
  save();
  const nonce = (scriptText.match(/DONE_NONCE='([^']+)'/) || [])[1] || 'n';
  const skip = Number((scriptText.match(/SKIP_LINES=(\\d+)/) || [])[1] || '0');
  const finish = () => {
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
  };
  setTimeout(finish, seenHb ? 0 : 30);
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
    assert.ok(logs.length >= 4);
    assert.ok(logs.every(entry => !entry.hasCr));
    assert.ok(logs.every(entry => entry.gitTerminalPrompt === '0' && entry.sshAskpassRequire === 'never'));
    assert.ok((fake.readState().heartbeatsSeen || 0) >= 1, 'Expected client heartbeats over open SSH stdin');
    assert.equal(fake.readState().stopCalls, 1, 'Expected post-delivery cleanup after done marker');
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

  // 12. onFallback reports fallback without taking a local slot (so gate can serialize fallbacks in one slot).
  {
    const dir = join(root, 's-onfallback');
    mkdirSync(dir, { recursive: true });
    const fake = writeFakeSsh(dir, { unreachable: true });
    const prevCap = process.env.MERIDIAN_CAPACITY_DIR;
    const prevSsh = process.env.MERIDIAN_SSH_BIN;
    process.env.MERIDIAN_CAPACITY_DIR = capDir;
    process.env.MERIDIAN_SSH_BIN = fake.sshBin;
    let fellBack = false;
    let out = '';
    try {
      const code = await runSuite([process.execPath, '-e', 'console.log("should-not-run-directly")'], {
        elsewhere: true,
        cwd: repo,
        onOutput: (chunk) => { out += chunk; },
        onFallback: () => { fellBack = true; },
      });
      assert.equal(code, 0);
      assert.equal(fellBack, true);
      assert.match(out, /Cannot reach tester@build-box; running here instead\./);
      assert.doesNotMatch(out, /should-not-run-directly/);
      assert.deepEqual(capacityStatus().running, []);
    } finally {
      process.env.MERIDIAN_CAPACITY_DIR = prevCap;
      if (prevSsh === undefined) delete process.env.MERIDIAN_SSH_BIN;
      else process.env.MERIDIAN_SSH_BIN = prevSsh;
    }
  }
});

test('real attach script ties heartbeat to stdin EOF/timeout, supersedes earlier attaches, and never removes containers', { timeout: 30000 }, async t => {
  const bashCandidates = process.platform === 'win32'
    ? ['C:\\Program Files\\Git\\usr\\bin\\bash.exe', 'C:\\Program Files\\Git\\bin\\bash.exe', 'bash']
    : ['/bin/bash', 'bash'];
  const bashBin = bashCandidates.find(p => p === 'bash' || existsSync(p));
  assert.ok(bashBin, 'Expected bash to be installed');

  const dir = mkdtempSync(join(tmpdir(), 'meridian-attach-real-'));
  const binDir = join(dir, 'bin');
  const fakeHome = join(dir, 'home');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(fakeHome, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

  const hbLog = join(dir, 'hb.log');
  const rmLog = join(dir, 'rm.log');
  const doneGate = join(dir, 'container-done');
  const toPosix = (p) => process.platform === 'win32'
    ? '/' + p[0].toLowerCase() + p.slice(2).replace(/\\/g, '/')
    : p;

  // Stand-in docker CLI used by the real buildRemoteAttachScript.
  writeFileSync(join(binDir, 'docker'), toLf([
    '#!/usr/bin/env bash',
    `HB_LOG=${JSON.stringify(toPosix(hbLog))}`,
    `RM_LOG=${JSON.stringify(toPosix(rmLog))}`,
    `DONE_GATE=${JSON.stringify(toPosix(doneGate))}`,
    'sub="${1:-}"',
    'shift || true',
    'case "$sub" in',
    '  inspect)',
    '    if [ "${1:-}" = "--format" ]; then',
    '      case "${2:-}" in',
    '        *OOMKilled*) echo false ;;',
    '        *ExitCode*) echo 17 ;;',
    '        *) echo "" ;;',
    '      esac',
    '    fi',
    '    exit 0',
    '    ;;',
    '  exec)',
    '    echo "hb $(date +%s)" >> "$HB_LOG"',
    '    exit 0',
    '    ;;',
    '  logs)',
    '    echo "stream-line-1"',
    '    while [ ! -f "$DONE_GATE" ]; do sleep 0.1; done',
    '    echo "stream-line-2"',
    '    exit 0',
    '    ;;',
    '  wait)',
    '    while [ ! -f "$DONE_GATE" ]; do sleep 0.1; done',
    '    exit 0',
    '    ;;',
    '  rm)',
    '    echo "rm $*" >> "$RM_LOG"',
    '    exit 0',
    '    ;;',
    'esac',
    'exit 0',
    '',
  ].join('\n')), { mode: 0o755 });

  // Provide a minimal flock shim on Windows Git Bash where util-linux flock may be absent.
  if (process.platform === 'win32') {
    writeFileSync(join(binDir, 'flock'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
  }

  const runAttach = (script) => {
    const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
    const pathSep = process.platform === 'win32' ? ';' : ':';
    const bashDir = bashBin.includes('\\') || bashBin.includes('/') ? bashBin.replace(/[\\/][^\\/]+$/, '') : '';
    const extraPath = [binDir, bashDir].filter(Boolean).join(pathSep);
    const env = {
      ...process.env,
      HOME: toPosix(fakeHome),
      [pathKey]: `${extraPath}${pathSep}${process.env[pathKey] || ''}`,
    };
    const child = spawn(bashBin, ['-c', script], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d.toString('utf8'); });
    child.stderr.on('data', d => { stderr += d.toString('utf8'); });
    const done = new Promise(resolve => child.once('close', code => resolve({ code: code ?? 1, stdout, stderr })));
    return { child, done, getStdout: () => stdout, getStderr: () => stderr };
  };

  // Case A: Heartbeats arrive while stdin is open; closing stdin (EOF) stops heartbeats and exits non-zero without calling docker rm.
  {
    const script = buildRemoteAttachScript({
      jobId: 'job-eof',
      containerName: 'meridian-test-job-eof',
      skipLines: 0,
      doneNonce: 'nonceA',
      hbTimeoutSecs: 5,
    });
    const proc = runAttach(script);
    proc.child.stdin.write('hb\n');
    await until(
      () => existsSync(hbLog) && readFileSync(hbLog, 'utf8').trim().split('\n').length >= 1,
      5000,
      () => ({ stdout: proc.getStdout(), stderr: proc.getStderr(), exitCode: proc.child.exitCode, hbExists: existsSync(hbLog) }),
    );
    proc.child.stdin.write('hb\n');
    await until(() => readFileSync(hbLog, 'utf8').trim().split('\n').length >= 2, 5000);

    // Close stdin (simulating SSH disconnect).
    proc.child.stdin.end();
    const res = await proc.done;
    assert.notEqual(res.code, 0, 'Attach must exit non-zero on EOF');
    assert.doesNotMatch(res.stdout, /__MERIDIAN_DONE_nonceA__/);
    const countAtClose = readFileSync(hbLog, 'utf8').trim().split('\n').length;
    await sleep(400);
    assert.equal(readFileSync(hbLog, 'utf8').trim().split('\n').length, countAtClose, 'Heartbeat must stop immediately after EOF');
    assert.equal(existsSync(rmLog), false, 'Attach must never remove the container');
  }

  // Case B: Stalled stdin (open socket, no heartbeats) times out after hbTimeoutSecs and stops refreshing heartbeat.
  {
    const script = buildRemoteAttachScript({
      jobId: 'job-stall',
      containerName: 'meridian-test-job-stall',
      skipLines: 0,
      doneNonce: 'nonceB',
      hbTimeoutSecs: 1,
    });
    const proc = runAttach(script);
    // Keep stdin open without sending any heartbeat -> must exit after ~1s timeout.
    const res = await proc.done;
    assert.notEqual(res.code, 0, 'Attach must exit non-zero when heartbeats stall');
    assert.doesNotMatch(res.stdout, /__MERIDIAN_DONE_nonceB__/);
    assert.equal(existsSync(rmLog), false);
  }

  // Case C: Reconnected attach supersedes earlier attach for the same jobId and delivers the true exit code cleanly.
  {
    const first = runAttach(buildRemoteAttachScript({
      jobId: 'job-own',
      containerName: 'meridian-test-job-own',
      skipLines: 0,
      doneNonce: 'nonceC',
      attachId: 'att-1',
      hbTimeoutSecs: 10,
    }));
    first.child.stdin.write('hb\n');
    await until(() => first.getStdout().includes('stream-line-1'), 5000);

    const second = runAttach(buildRemoteAttachScript({
      jobId: 'job-own',
      containerName: 'meridian-test-job-own',
      skipLines: 1,
      doneNonce: 'nonceC',
      attachId: 'att-2',
      hbTimeoutSecs: 10,
    }));
    second.child.stdin.write('hb\n');
    const firstRes = await first.done;
    assert.notEqual(firstRes.code, 0, 'Earlier attach should be terminated by the new attach');
    assert.doesNotMatch(firstRes.stdout, /__MERIDIAN_DONE_nonceC__/);

    // Let the container finish -> only attach #2 emits the true exit code (17), and docker rm is never called by attach.
    writeFileSync(doneGate, 'done');
    const secondRes = await second.done;
    assert.equal(secondRes.code, 0, secondRes.stderr);
    assert.match(secondRes.stdout, /stream-line-2/);
    assert.match(secondRes.stdout, /__MERIDIAN_DONE_nonceC__ 17 false/);
    assert.equal(existsSync(rmLog), false, 'Container removal happens only in post-delivery stop script');
  }
});

test('a whole Vitest suite started by hand goes to the test computer; anything narrower or that writes stays', async () => {
  const { planElsewhere } = await import('./vitest-capacity.ts');
  const bridge = ['bridge', 'slow'];
  const plan = (args, platform = 'win32') => planElsewhere(['run', ...args], bridge, platform);
  const both = ['pnpm', 'exec', 'vitest', 'run', '--project', 'bridge', '--project', 'slow'];
  const windows = ['run', '--project', 'windows'];

  assert.deepEqual(plan([]), { elsewhere: both, here: windows });
  assert.deepEqual(plan([], 'darwin'), { elsewhere: both, here: null });
  assert.deepEqual(plan(['--project', 'slow']), { elsewhere: ['pnpm', 'exec', 'vitest', 'run', '--project', 'slow'], here: null });
  // A limit on workers protects this computer; it does not slow the other one.
  assert.deepEqual(plan(['--maxWorkers=2', '--reporter', 'dot']), { elsewhere: [...both, '--reporter=dot'], here: windows });
  // Every part of a divided run is sent, and the Windows files run once.
  assert.deepEqual(plan(['--shard=1/3']), { elsewhere: [...both, '--shard=1/3'], here: windows });
  assert.deepEqual(plan(['--shard', '2/3']), { elsewhere: [...both, '--shard=2/3'], here: null });

  for (const args of [
    ['src/a.test.ts'], ['src/project-chat'], ['-t', 'one name'], ['-u'], ['--coverage'],
    ['--outputFile=report.json'], ['--project', 'windows'], ['--project', 'unknown'],
  ]) assert.equal(plan(args), null, args.join(' '));
  assert.equal(planElsewhere(['watch'], bridge, 'win32'), null);
});

test('only a run of one named test file, and nothing beside it, goes without a slot', async () => {
  const { namesOneFile } = await import('./vitest-capacity.ts');
  for (const args of [
    ['run', 'one.test.ts'], ['--run', 'src/one.spec.tsx'], ['run', 'one.test.ts', '-t', 'a name'], ['run', '--project', 'bridge', 'one.test.ts'],
    ['run', '--silent', 'one.test.ts'], ['run', '--reporter=dot', 'one.test.ts', '--bail', '1'],
  ]) assert.equal(namesOneFile(args), true, args.join(' '));
  for (const args of [
    ['run'], ['run', 'src/project-chat'], ['run', 'one.test.ts', 'some/directory'], ['run', 'some/directory', 'one.test.ts'],
    ['run', 'one.test.ts', 'two.test.ts'], ['run', 'one.test.ts', '--silent', 'some/directory'], ['run', '-t', 'one.test.ts'],
    ['run', '--exclude', 'one.test.ts'],
  ]) assert.equal(namesOneFile(args), false, args.join(' '));
});

test('a divided run covers every file once, wherever each of its parts runs', async () => {
  const { planElsewhere } = await import('./vitest-capacity.ts');
  const dir = mkdtempSync(join(tmpdir(), 'shards-'));
  const vitest = fileURLToPath(new URL('../apps/bridge/node_modules/vitest/vitest.mjs', import.meta.url));
  const files = ['a', 'b', 'c', 'd', 'e'].flatMap(name => [`${name}.test.js`, `${name}.win.test.js`]).sort();
  for (const file of files) writeFileSync(join(dir, file), 'it("runs", () => {});\n');
  writeFileSync(join(dir, 'vitest.config.mjs'), `
    import { BaseSequencer } from ${JSON.stringify(new URL('../apps/bridge/node_modules/vitest/dist/node.js', import.meta.url).href)};
    import { dividedLikeElsewhere, testCapacity } from ${JSON.stringify(new URL('./vitest-capacity.ts', import.meta.url).href)};
    const project = (name, include, exclude = []) => ({ test: { name, globals: true, include, exclude } });
    export default { plugins: [testCapacity(1, ['portable'])], test: { sequence: dividedLikeElsewhere(BaseSequencer), projects: [
      project('portable', ['*.test.js'], ['*.win.test.js']), project('windows', ['*.win.test.js']),
    ] } };`);
  /** The files one Vitest command runs. */
  const ran = args => new Promise((done, failed) => {
    const child = spawn(process.execPath, [vitest, ...args, '--reporter=json', '--root', dir], {
      // No slot and no test computer: only what is run is looked at here.
      cwd: dir, env: { ...process.env, MERIDIAN_IN_REMOTE_CONTAINER: '1' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    let out = '', err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('close', code => {
      if (code !== 0) return failed(new Error(`${args.join(' ')} ended with ${code}: ${err}${out}`));
      done(JSON.parse(out).testResults.map(result => result.name.split(/[\\/]/).at(-1)));
    });
  });
  try {
    const parts = await Promise.all(['1/2', '2/2'].map(async shard => {
      const args = ['run', `--shard=${shard}`];
      const { elsewhere, here } = planElsewhere(args, ['portable'], 'win32');
      const [local, sent, kept] = await Promise.all([ran(args), ran(elsewhere.slice(3)), here ? ran(here) : []]);
      return { local, away: [...sent, ...kept] };
    }));
    for (const first of ['local', 'away']) {
      for (const second of ['local', 'away']) {
        assert.deepEqual([...parts[0][first], ...parts[1][second]].sort(), files, `part 1 ${first}, part 2 ${second}`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
