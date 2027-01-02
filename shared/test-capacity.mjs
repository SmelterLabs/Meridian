// A short SQLite transaction orders arrivals across independent CLIs, Git hooks and
// Bridge instances. Never keep a database lock while waiting or running a command.
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { availableParallelism, homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, fork, spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const self = fileURLToPath(import.meta.url);
const DEFAULT_REMOTE_DIR = '.meridian-test-runner';
const DEFAULT_JOB_MEMORY_GB = 4;
const DEFAULT_RECONNECT_MS = 60_000;
const DEFAULT_WATCHDOG_SECS = 300;
const SSH_COMMON_ARGS = [
  '-o', 'BatchMode=yes',
  '-o', 'ConnectTimeout=10',
  '-o', 'ServerAliveInterval=10',
  '-o', 'ServerAliveCountMax=3',
];

export const STANDARD_IMAGE_DOCKERFILE = toLf([
  'FROM node:24-bookworm',
  'RUN apt-get update && apt-get install -y --no-install-recommends \\',
  '    python3 python3-venv python3-pip git procps ca-certificates curl \\',
  '    libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 \\',
  '    libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 \\',
  '    libasound2 libpango-1.0-0 libcairo2 fonts-liberation fonts-dejavu-core \\',
  ' && rm -rf /var/lib/apt/lists/*',
  'COPY --from=ghcr.io/astral-sh/uv:latest /uv /uvx /usr/local/bin/',
  'RUN npm i -g pnpm@11 \\',
  " && git config --system safe.directory '*' \\",
  ' && git config --system user.email tester@build-box.invalid \\',
  ' && git config --system user.name Tester',
  '',
].join('\n'));

export function toLf(text) {
  return String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export function standardImageTag(dockerfile = STANDARD_IMAGE_DOCKERFILE) {
  return createHash('sha256').update(toLf(dockerfile)).digest('hex').slice(0, 12);
}

function capacityDir() {
  return process.env.MERIDIAN_CAPACITY_DIR || join(homedir(), '.meridian');
}

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

function ledger(action) {
  const home = capacityDir();
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(join(home, 'test-capacity.sqlite'));
  try {
    db.exec(`PRAGMA busy_timeout=2000;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY, slots INTEGER NOT NULL);
      INSERT OR IGNORE INTO settings VALUES(1,3);
      CREATE TABLE IF NOT EXISTS requests (ticket INTEGER PRIMARY KEY, token TEXT UNIQUE, pid INTEGER, folder TEXT, active INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS remote_runs (token TEXT PRIMARY KEY, pid INTEGER, folder TEXT, state TEXT NOT NULL);`);
    const rows = db.prepare('SELECT * FROM requests ORDER BY ticket').all().filter(row => {
      if (alive(row.pid) || (row.active > 1 && alive(row.active))) return true;
      db.prepare('DELETE FROM requests WHERE ticket=?').run(row.ticket);
      return false;
    });
    const remoteRows = db.prepare('SELECT * FROM remote_runs').all().filter(row => {
      if (alive(row.pid)) return true;
      db.prepare('DELETE FROM remote_runs WHERE token=?').run(row.token);
      return false;
    });
    const result = action(db, rows, db.prepare('SELECT slots FROM settings WHERE id=1').get().slots, remoteRows);
    db.exec('COMMIT');
    return result;
  } finally { db.close(); }
}

function folderContains(folder, cwd) {
  const rel = relative(folder, cwd);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

export function capacityStatus() {
  return ledger((_, rows, limit) => ({
    limit,
    waiting: rows.filter(row => !row.active).map(row => row.folder),
    running: rows.filter(row => row.active).map(row => row.folder),
  }));
}

export function remoteStatus() {
  return ledger((_, _rows, _limit, remoteRows) => ({
    waiting: remoteRows.filter(row => row.state === 'waiting').map(row => row.folder),
    running: remoteRows.filter(row => row.state === 'running').map(row => row.folder),
  }));
}

export function isWaiting(folder) {
  const local = capacityStatus().waiting;
  const remote = remoteStatus().waiting;
  return local.some(cwd => folderContains(folder, cwd)) || remote.some(cwd => folderContains(folder, cwd));
}

export function setCapacity(limit) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 64) throw new RangeError('Expected 1–64 test slots');
  ledger(db => db.prepare('UPDATE settings SET slots=? WHERE id=1').run(limit));
}

function recordRemoteState(token, folder, state) {
  ledger(db => {
    if (state === null) {
      db.prepare('DELETE FROM remote_runs WHERE token=?').run(token);
    } else {
      db.prepare('INSERT OR REPLACE INTO remote_runs(token, pid, folder, state) VALUES(?,?,?,?)').run(token, process.pid, folder, state);
    }
  });
}

/**
 * Reads and validates `test-computer.json` from the capacity folder (`MERIDIAN_CAPACITY_DIR` or `~/.meridian`).
 * Returns `null` when the file is absent. Throws an Error with a clear one-line message when malformed.
 */
export function readTestComputer(dir = capacityDir()) {
  const file = join(dir, 'test-computer.json');
  if (!existsSync(file)) return null;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error('test-computer.json is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('test-computer.json must be a JSON object');
  }
  const host = typeof parsed.host === 'string' ? parsed.host.trim() : '';
  if (!host || host.startsWith('-') || /[\s\0"'`$;&|<>\\]/.test(host)) {
    throw new Error('test-computer.json has an invalid SSH host');
  }
  const pos = (name, val) => {
    if (typeof val !== 'number' || !Number.isFinite(val) || val <= 0) {
      throw new Error(`test-computer.json requires a positive number for ${name}`);
    }
    return val;
  };
  const nonNeg = (name, val) => {
    if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
      throw new Error(`test-computer.json requires a non-negative number for ${name}`);
    }
    return val;
  };
  const memoryGb = pos('memoryGb', parsed.memoryGb);
  const keepFreeMemoryGb = nonNeg('keepFreeMemoryGb', parsed.keepFreeMemoryGb);
  const diskGb = pos('diskGb', parsed.diskGb);
  const minFreeDiskGb = nonNeg('minFreeDiskGb', parsed.minFreeDiskGb);
  const rawJobMem = process.env.MERIDIAN_REMOTE_MEMORY_GB
    ? Number(process.env.MERIDIAN_REMOTE_MEMORY_GB)
    : (parsed.jobMemoryGb ?? Math.min(DEFAULT_JOB_MEMORY_GB, memoryGb));
  const jobMemoryGb = pos('jobMemoryGb', rawJobMem);
  return { host, memoryGb, keepFreeMemoryGb, diskGb, minFreeDiskGb, jobMemoryGb };
}

function stripYamlQuotes(value) {
  const v = value.trim();
  if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
    return v.slice(1, -1);
  }
  return v;
}

/**
 * Extracts `task.setup` (or legacy `seat.setup`) commands from `meridian.yaml` if present.
 */
export function readTaskSetup(repoRoot) {
  const file = join(repoRoot, 'meridian.yaml');
  if (!existsSync(file)) return [];
  const content = toLf(readFileSync(file, 'utf8')).replace(/^\uFEFF/, '');
  const setup = [];
  let inTask = false;
  let inSetupList = false;
  for (const raw of content.split('\n')) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = raw.length - raw.trimStart().length;
    if (indent === 0) {
      inSetupList = false;
      inTask = trimmed === 'task:' || trimmed === 'seat:';
      continue;
    }
    if (!inTask) continue;
    if (trimmed.startsWith('- ') || trimmed === '-') {
      if (inSetupList) {
        const value = stripYamlQuotes(trimmed.slice(1));
        if (value) setup.push(value);
      }
      continue;
    }
    const colon = trimmed.indexOf(':');
    if (colon < 0) continue;
    const key = trimmed.slice(0, colon).trim();
    const value = trimmed.slice(colon + 1).trim();
    inSetupList = false;
    if (key !== 'setup') continue;
    if (value === '') {
      inSetupList = true;
    } else if (value.startsWith('[') && value.endsWith(']')) {
      const inner = value.slice(1, -1).trim();
      if (inner) {
        for (const item of inner.split(',')) {
          const v = stripYamlQuotes(item);
          if (v) setup.push(v);
        }
      }
    } else {
      const v = stripYamlQuotes(value);
      if (v) setup.push(v);
    }
  }
  return setup;
}

function shQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function gitRun(args, cwd, env = process.env) {
  return execFileSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

/**
 * Snapshot the working copy (uncommitted edits + untracked non-ignored files) without touching its index,
 * branch or commits.
 */
export function snapshotWorkingCopy(cwd) {
  const repoRoot = gitRun(['rev-parse', '--show-toplevel'], cwd);
  const gitDir = gitRun(['rev-parse', '--absolute-git-dir'], cwd);
  const commonRaw = gitRun(['rev-parse', '--git-common-dir'], cwd);
  const commonDir = resolve(repoRoot, commonRaw);
  const relCwd = relative(repoRoot, cwd).replace(/\\/g, '/');
  const tmp = mkdtempSync(join(tmpdir(), 'meridian-snap-'));
  try {
    const tmpIndex = join(tmp, 'index');
    const realIndex = join(gitDir, 'index');
    if (existsSync(realIndex)) copyFileSync(realIndex, tmpIndex);
    const env = {
      ...process.env,
      GIT_INDEX_FILE: tmpIndex,
      GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || 'Meridian Test',
      GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || 'tester@build-box.invalid',
      GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || 'Meridian Test',
      GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || 'tester@build-box.invalid',
    };
    gitRun(['add', '-A'], repoRoot, env);
    const tree = gitRun(['write-tree'], repoRoot, env);
    let parent = '';
    try { parent = gitRun(['rev-parse', '--verify', 'HEAD'], repoRoot, env); } catch { /* unborn HEAD */ }
    const commitArgs = ['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', 'meridian-test-snapshot'];
    const snapshotSha = gitRun(commitArgs, repoRoot, env);
    const rawName = basename(dirname(commonDir)) || basename(repoRoot) || 'repo';
    const safeName = rawName.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'repo';
    const hash = createHash('sha256').update(commonDir.toLowerCase()).digest('hex').slice(0, 8);
    return { repoRoot, commonDir, relCwd, snapshotSha, repoKey: `${safeName}-${hash}` };
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

function isHostAbsoluteOutside(arg, repoRoot) {
  if (/^[a-zA-Z]:[\\/]/.test(arg) || /^\\\\[^\\]/.test(arg)) {
    const rel = relative(repoRoot, arg);
    return isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep);
  }
  return false;
}

/**
 * Translates command arguments for the Linux container rooted at `/w`.
 * Returns `{ ok: true, argv }` or `{ ok: false, reason }` when a host path outside the copy is referenced.
 */
export function translateCommandForContainer(argv, repoRoot) {
  const [rawCmd, ...rest] = argv;
  if (!rawCmd) return { ok: false, reason: 'no command given' };
  const norm = p => resolve(p).toLowerCase();
  let cmd = rawCmd;
  let args = rest;
  if (norm(rawCmd) === norm(process.execPath)) {
    const segments = rest[0] ? rest[0].split(/[\\/]/) : [];
    const dir = segments.at(-3)?.toLowerCase() ?? '';
    const file = segments.at(-1)?.toLowerCase() ?? '';
    if (segments.length >= 4 && dir === 'pnpm' && segments.at(-2)?.toLowerCase() === 'bin' && (file === 'pnpm.mjs' || file === 'pnpm.cjs')) {
      cmd = dir;
      args = rest.slice(1);
    } else {
      cmd = 'node';
    }
  } else if (isHostAbsoluteOutside(rawCmd, repoRoot)) {
    return { ok: false, reason: `command points outside this copy (${rawCmd})` };
  } else if (/^[a-zA-Z]:[\\/]/.test(rawCmd)) {
    const rel = relative(repoRoot, rawCmd).replace(/\\/g, '/');
    cmd = rel ? `/w/${rel}` : '/w';
  }
  const translated = [cmd];
  for (const arg of args) {
    if (isHostAbsoluteOutside(arg, repoRoot)) {
      return { ok: false, reason: `argument points outside this copy (${arg})` };
    }
    if (/^[a-zA-Z]:[\\/]/.test(arg)) {
      const rel = relative(repoRoot, arg).replace(/\\/g, '/');
      translated.push(rel ? `/w/${rel}` : '/w');
    } else {
      translated.push(arg);
    }
  }
  return { ok: true, argv: translated };
}

export function resolveSshBin(env = process.env) {
  if (env.MERIDIAN_SSH_BIN) return env.MERIDIAN_SSH_BIN;
  if (process.platform === 'win32') {
    const systemRoot = env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows';
    const systemSsh = join(systemRoot, 'System32', 'OpenSSH', 'ssh.exe');
    if (existsSync(systemSsh)) return systemSsh;
  }
  return 'ssh';
}

function sshEnv() {
  const sshBin = resolveSshBin();
  const sshArgs = SSH_COMMON_ARGS.join(' ');
  const gitSshCommand = /\.[cm]?js$/i.test(sshBin)
    ? `${shQuote(process.execPath.replace(/\\/g, '/'))} ${shQuote(sshBin.replace(/\\/g, '/'))} ${sshArgs}`
    : `${shQuote(sshBin.replace(/\\/g, '/'))} ${sshArgs}`;
  return {
    ...process.env,
    GIT_SSH_COMMAND: gitSshCommand,
    GIT_TERMINAL_PROMPT: '0',
    SSH_ASKPASS_REQUIRE: 'never',
  };
}

function spawnSsh(host, remoteCmd, { stdinText, keepStdinOpen = false, signal } = {}) {
  const sshBin = resolveSshBin();
  const args = [...SSH_COMMON_ARGS, host, remoteCmd];
  let executable = sshBin;
  let spawnArgs = args;
  if (/\.[cm]?js$/i.test(sshBin)) {
    executable = process.execPath;
    spawnArgs = [sshBin, ...args];
  }
  const child = spawn(executable, spawnArgs, {
    stdio: [stdinText !== undefined || keepStdinOpen ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: sshEnv(),
  });
  const onAbort = () => {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      void stopTree(child.pid);
    }
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  if (child.stdin) {
    child.stdin.on('error', () => {});
    if (stdinText !== undefined && !keepStdinOpen) {
      child.stdin.end(toLf(stdinText), 'utf8');
    }
  }
  return {
    child,
    cleanup: () => { if (signal) signal.removeEventListener('abort', onAbort); },
  };
}

function runSshCapture(host, remoteCmd, { stdinText, signal, timeoutMs = 20_000 } = {}) {
  return new Promise((resolveDone) => {
    const { child, cleanup } = spawnSsh(host, remoteCmd, { stdinText, signal });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = timeoutMs > 0 ? setTimeout(() => {
      timedOut = true;
      if (child.pid && child.exitCode === null && child.signalCode === null) void stopTree(child.pid);
    }, timeoutMs) : null;
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.once('error', error => {
      if (timer) clearTimeout(timer);
      cleanup();
      resolveDone({ code: 255, stdout, stderr: stderr || error.message, timedOut });
    });
    child.once('close', code => {
      if (timer) clearTimeout(timer);
      cleanup();
      resolveDone({ code: code ?? 1, stdout, stderr, timedOut });
    });
  });
}

function remoteRootExpr() {
  const custom = process.env.MERIDIAN_REMOTE_DIR;
  if (!custom) return `"$HOME/${DEFAULT_REMOTE_DIR}"`;
  return custom.startsWith('/') ? shQuote(custom) : `"$HOME/"${shQuote(custom)}`;
}

function remotePushPath(repoKey) {
  const dir = process.env.MERIDIAN_REMOTE_DIR || DEFAULT_REMOTE_DIR;
  return `${dir}/repos/${repoKey}.git`;
}

export function buildContainerScript({ setupCommands, commandArgv, relCwd, watchdogSecs = DEFAULT_WATCHDOG_SECS }) {
  const installBlock = setupCommands.length > 0
    ? setupCommands.map(cmd => `(${cmd}) || exit $?`).join('\n')
    : [
      'if [ -f pnpm-lock.yaml ]; then',
      '  pnpm install --frozen-lockfile --prefer-offline || exit $?',
      'elif [ -f package-lock.json ]; then',
      '  npm ci --prefer-offline || exit $?',
      'elif [ -f yarn.lock ]; then',
      '  yarn install --frozen-lockfile || exit $?',
      'elif [ -f uv.lock ]; then',
      '  uv sync --frozen || exit $?',
      'elif [ -f requirements.txt ]; then',
      '  uv venv .venv && uv pip install --python .venv/bin/python -r requirements.txt || exit $?',
      'fi',
    ].join('\n');
  const cdLine = relCwd ? `cd ${shQuote(`/w/${relCwd}`)} || exit 1` : 'cd /w || exit 1';
  const runLine = commandArgv.map(shQuote).join(' ');
  const pollSecs = watchdogSecs < 10 ? 1 : 5;
  return toLf([
    'set -u',
    'touch /tmp/meridian-hb',
    'MAIN_PID=$$',
    `WATCHDOG_SECS=${Math.max(1, Math.floor(watchdogSecs))}`,
    '(',
    '  while true; do',
    `    sleep ${pollSecs}`,
    '    now=$(date +%s)',
    '    hb=$(stat -c %Y /tmp/meridian-hb 2>/dev/null || echo 0)',
    '    if [ $((now - hb)) -ge "$WATCHDOG_SECS" ]; then',
    '      echo "Meridian remote watchdog: connection gone for ${WATCHDOG_SECS}s; stopping container." >&2',
    '      kill -TERM -"$MAIN_PID" 2>/dev/null || true',
    '      kill -TERM "$MAIN_PID" 2>/dev/null || true',
    '      kill -TERM 1 2>/dev/null || true',
    '      sleep 2',
    '      kill -KILL -"$MAIN_PID" 2>/dev/null || true',
    '      kill -KILL "$MAIN_PID" 2>/dev/null || true',
    '      kill -KILL 1 2>/dev/null || true',
    '      exit 0',
    '    fi',
    '  done',
    ') &',
    'WATCHDOG_PID=$!',
    'trap \'kill "$WATCHDOG_PID" 2>/dev/null || true\' EXIT',
    'cd /w || exit 1',
    '(',
    '  flock 9',
    installBlock,
    ') 9>/cache/.install.lock || exit $?',
    cdLine,
    runLine,
    'rc=$?',
    'exit "$rc"',
    '',
  ].join('\n'));
}

export function buildRemoteStartScript({
  repoKey,
  jobId,
  containerName,
  imageTag,
  dockerfile,
  containerScript,
  maxMemMb,
  keepFreeMemMb,
  maxDiskMb,
  minFreeDiskMb,
  jobMemMb,
}) {
  const rootExpr = remoteRootExpr();
  const dockerB64 = Buffer.from(toLf(dockerfile), 'utf8').toString('base64');
  const scriptB64 = Buffer.from(toLf(containerScript), 'utf8').toString('base64');
  return toLf([
    'set -u',
    `ROOT=${rootExpr}`,
    `REPO="$ROOT/repos/${repoKey}.git"`,
    `JOB_DIR="$ROOT/jobs/${jobId}"`,
    `CACHE_DIR="$ROOT/cache/${repoKey}"`,
    `CONTAINER=${shQuote(containerName)}`,
    `IMAGE=${shQuote(`meridian-test-runner:${imageTag}`)}`,
    `MAX_MEM_MB=${Math.round(maxMemMb)}`,
    `KEEP_FREE_MEM_MB=${Math.round(keepFreeMemMb)}`,
    `MAX_DISK_MB=${Math.round(maxDiskMb)}`,
    `MIN_FREE_DISK_MB=${Math.round(minFreeDiskMb)}`,
    `JOB_MEM_MB=${Math.round(jobMemMb)}`,
    'mkdir -p "$ROOT/jobs" "$CACHE_DIR"',
    'if ! docker info >/dev/null 2>&1; then',
    '  echo "MERIDIAN_START_ERROR Docker is not available"',
    '  exit 1',
    'fi',
    '(',
    '  flock 9',
    '  if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then',
    `    printf '%s' ${shQuote(dockerB64)} | base64 -d | docker build -q -t "$IMAGE" - >/dev/null || { echo "MERIDIAN_START_ERROR failed to build standard test image"; exit 1; }`,
    '  fi',
    ') 9>"$ROOT/build.lock" || exit 1',
    'rm -rf "$JOB_DIR"',
    'git clone -q --local --no-checkout "$REPO" "$JOB_DIR" >/dev/null 2>&1 && git -C "$JOB_DIR" fetch -q --no-tags "$REPO" "refs/meridian-snap/' + jobId + '" >/dev/null 2>&1 && git -C "$JOB_DIR" checkout -q FETCH_HEAD >/dev/null 2>&1 && git -C "$JOB_DIR" remote remove origin >/dev/null 2>&1 || {',
    '  rm -rf "$JOB_DIR"',
    '  echo "MERIDIAN_START_ERROR failed to check out snapshot"',
    '  exit 1',
    '}',
    `ENTRY_SCRIPT=$(printf '%s' ${shQuote(scriptB64)} | base64 -d)`,
    'while true; do',
    '  RESULT=$( (',
    '    flock 9',
    '    used_mem=0',
    '    for m in $(docker ps --filter "label=meridian.test=1" --filter "status=running" --format \'{{.Label "meridian.mem_mb"}}\' 2>/dev/null); do',
    '      case "$m" in ""|*[!0-9]*) ;; *) used_mem=$((used_mem + m)) ;; esac',
    '    done',
    '    avail_kb=$(awk \'/^MemAvailable:/ {print $2; exit}\' /proc/meminfo 2>/dev/null || echo 0)',
    '    avail_mem=$((avail_kb / 1024))',
    '    free_disk=$(df -Pm "$ROOT" 2>/dev/null | awk \'NR==2 {print $4}\' || echo 0)',
    '    used_disk=$(du -sm "$ROOT" 2>/dev/null | awk \'{print $1}\' || echo 0)',
    '    reason=""',
    '    if [ $((used_mem + JOB_MEM_MB)) -gt "$MAX_MEM_MB" ]; then',
    '      reason="test memory in use (${used_mem} MB of ${MAX_MEM_MB} MB)"',
    '    elif [ $((avail_mem - JOB_MEM_MB)) -lt "$KEEP_FREE_MEM_MB" ]; then',
    '      reason="available host memory too low (${avail_mem} MB free, need ${KEEP_FREE_MEM_MB} MB reserve)"',
    '    elif [ "$used_disk" -ge "$MAX_DISK_MB" ]; then',
    '      reason="test disk usage reached limit (${used_disk} MB of ${MAX_DISK_MB} MB)"',
    '    elif [ "$free_disk" -lt "$MIN_FREE_DISK_MB" ]; then',
    '      reason="host free disk below minimum (${free_disk} MB free, need ${MIN_FREE_DISK_MB} MB)"',
    '    fi',
    '    if [ -n "$reason" ]; then',
    '      echo "WAIT:$reason"',
    '      exit 0',
    '    fi',
    '    if docker run -d --init --name "$CONTAINER" \\',
    '      --label meridian.test=1 \\',
    `      --label meridian.job=${shQuote(jobId)} \\`,
    '      --label "meridian.mem_mb=$JOB_MEM_MB" \\',
    '      --cpu-shares 128 \\',
    '      --memory "${JOB_MEM_MB}m" \\',
    '      --memory-swap "${JOB_MEM_MB}m" \\',
    '      --shm-size 2g \\',
    '      -v "$JOB_DIR:/w" \\',
    '      -v "$CACHE_DIR:/cache" \\',
    '      -w /w \\',
    '      -e MERIDIAN_IN_REMOTE_CONTAINER=1 \\',
    '      -e UV_CACHE_DIR=/cache/uv \\',
    '      -e UV_LINK_MODE=copy \\',
    '      -e XDG_CACHE_HOME=/cache/xdg \\',
    '      -e pnpm_config_store_dir=/cache/pnpm/ \\',
    '      -e pnpm_config_package_import_method=copy \\',
    '      -e npm_config_store_dir=/cache/pnpm/ \\',
    '      -e npm_config_cache=/cache/npm/ \\',
    '      -e npm_config_package_import_method=copy \\',
    '      -e PIP_CACHE_DIR=/cache/pip \\',
    '      "$IMAGE" bash -c "$ENTRY_SCRIPT" >/dev/null 2>&1; then',
    '      echo "STARTED:$CONTAINER"',
    '    else',
    '      echo "ERROR:docker run failed"',
    '    fi',
    '  ) 9>"$ROOT/admission.lock" )',
    '  case "$RESULT" in',
    '    STARTED:*)',
    '      echo "MERIDIAN_STARTED ${RESULT#STARTED:}"',
    '      exit 0',
    '      ;;',
    '    WAIT:*)',
    '      echo "MERIDIAN_WAIT ${RESULT#WAIT:}"',
    '      sleep 2',
    '      ;;',
    '    ERROR:*)',
    '      rm -rf "$JOB_DIR"',
    '      echo "MERIDIAN_START_ERROR ${RESULT#ERROR:}"',
    '      exit 1',
    '      ;;',
    '    *)',
    '      rm -rf "$JOB_DIR"',
    '      echo "MERIDIAN_START_ERROR unexpected admission response"',
    '      exit 1',
    '      ;;',
    '  esac',
    'done',
    '',
  ].join('\n'));
}

export function buildRemoteAttachScript({
  jobId,
  containerName,
  skipLines,
  doneNonce,
  attachId = randomUUID().replace(/-/g, '').slice(0, 12),
  hbTimeoutSecs = 45,
}) {
  const rootExpr = remoteRootExpr();
  return toLf([
    'set -u',
    `ROOT=${rootExpr}`,
    `JOB_ID=${shQuote(jobId)}`,
    `CONTAINER=${shQuote(containerName)}`,
    `SKIP_LINES=${Math.max(0, Math.floor(skipLines))}`,
    `DONE_NONCE=${shQuote(doneNonce)}`,
    `ATTACH_ID=${shQuote(attachId)}`,
    `HB_TIMEOUT=${Math.max(1, Math.floor(hbTimeoutSecs))}`,
    'ATTACH_LOCK="$ROOT/jobs/$JOB_ID.attach.lock"',
    'ATTACH_ID_FILE="$ROOT/jobs/$JOB_ID.attach.id"',
    'ATTACH_PID_FILE="$ROOT/jobs/$JOB_ID.attach.pid"',
    'LOGS_PID_FILE="$ROOT/jobs/$JOB_ID.attach.$ATTACH_ID.logs.pid"',
    'PIPE_PID_FILE="$ROOT/jobs/$JOB_ID.attach.$ATTACH_ID.pipe.pid"',
    'DISCONN_FILE="$ROOT/jobs/$JOB_ID.attach.$ATTACH_ID.disconn"',
    'mkdir -p "$ROOT/jobs"',
    'if ! docker inspect "$CONTAINER" </dev/null >/dev/null 2>&1; then',
    '  exit 2',
    'fi',
    '(',
    '  flock 9',
    '  if [ -f "$ATTACH_PID_FILE" ]; then',
    '    OLD_PID=$(cat "$ATTACH_PID_FILE" 2>/dev/null || true)',
    '    if [ -n "$OLD_PID" ] && [ "$OLD_PID" != "$$" ]; then',
    '      kill -TERM "$OLD_PID" 2>/dev/null || true',
    '    fi',
    '  fi',
    '  printf \'%s\' "$ATTACH_ID" > "$ATTACH_ID_FILE"',
    '  printf \'%s\' "$$" > "$ATTACH_PID_FILE"',
    ') 9>"$ATTACH_LOCK"',
    'ATTACH_PID=$$',
    'cleanup_attach() {',
    '  for pf in "$LOGS_PID_FILE" "$PIPE_PID_FILE"; do',
    '    if [ -f "$pf" ]; then',
    '      kill -TERM "$(cat "$pf" 2>/dev/null)" 2>/dev/null || true',
    '      kill -KILL "$(cat "$pf" 2>/dev/null)" 2>/dev/null || true',
    '    fi',
    '  done',
    '  if [ -n "${HB_PID:-}" ]; then',
    '    kill -KILL "$HB_PID" 2>/dev/null || true',
    '  fi',
    '  rm -f "$LOGS_PID_FILE" "$PIPE_PID_FILE" "$DISCONN_FILE" 2>/dev/null || true',
    '}',
    'trap \'cleanup_attach; exit 1\' TERM INT HUP',
    'trap \'cleanup_attach\' EXIT',
    // Duplicate fd 0 onto fd 3 before backgrounding: non-interactive bash redirects fd 0 of `&` jobs to /dev/null.
    'exec 3<&0',
    // Heartbeat loop reads client heartbeats from fd 3 (the live SSH stdin). On EOF or timeout it
    // stops refreshing /tmp/meridian-hb and ends this attach without touching the container.
    '(',
    '  while true; do',
    '    if ! IFS= read -r -u 3 -t "$HB_TIMEOUT" _hb; then',
    '      printf \'1\' > "$DISCONN_FILE"',
    '      for pf in "$LOGS_PID_FILE" "$PIPE_PID_FILE"; do',
    '        if [ -f "$pf" ]; then',
    '          kill -TERM "$(cat "$pf" 2>/dev/null)" 2>/dev/null || true',
    '          kill -KILL "$(cat "$pf" 2>/dev/null)" 2>/dev/null || true',
    '        fi',
    '      done',
    '      kill -TERM "$ATTACH_PID" 2>/dev/null || true',
    '      exit 0',
    '    fi',
    '    docker exec "$CONTAINER" touch /tmp/meridian-hb </dev/null >/dev/null 2>&1 || true',
    '  done',
    ') >/dev/null 2>&1 &',
    'HB_PID=$!',
    'if [ "$SKIP_LINES" -gt 0 ]; then',
    '  (',
    '    docker logs -f "$CONTAINER" </dev/null 2>&1 &',
    '    printf \'%s\' "$!" > "$LOGS_PID_FILE"',
    '    wait "$!" 2>/dev/null || true',
    '  ) | awk -v s="$SKIP_LINES" \'NR > s { print; fflush() }\' &',
    '  PIPE_PID=$!',
    '  printf \'%s\' "$PIPE_PID" > "$PIPE_PID_FILE"',
    '  wait "$PIPE_PID" 2>/dev/null || true',
    'else',
    '  docker logs -f "$CONTAINER" </dev/null 2>&1 &',
    '  LOGS_PID=$!',
    '  printf \'%s\' "$LOGS_PID" > "$LOGS_PID_FILE"',
    '  wait "$LOGS_PID" 2>/dev/null || true',
    'fi',
    'if [ -f "$DISCONN_FILE" ]; then',
    '  exit 1',
    'fi',
    'docker wait "$CONTAINER" </dev/null >/dev/null 2>&1 || true',
    'if [ -f "$DISCONN_FILE" ]; then',
    '  exit 1',
    'fi',
    'CURRENT_ID=$( ( flock 9; cat "$ATTACH_ID_FILE" 2>/dev/null || true ) 9>"$ATTACH_LOCK" )',
    'if [ "$CURRENT_ID" != "$ATTACH_ID" ]; then',
    '  exit 1',
    'fi',
    'OOM=$(docker inspect --format "{{.State.OOMKilled}}" "$CONTAINER" </dev/null 2>/dev/null || echo false)',
    'RC=$(docker inspect --format "{{.State.ExitCode}}" "$CONTAINER" </dev/null 2>/dev/null || echo 1)',
    'printf \'__MERIDIAN_DONE_%s__ %s %s\\n\' "$DONE_NONCE" "$RC" "$OOM"',
    '',
  ].join('\n'));
}

export function buildRemoteStopScript({ repoKey, jobId, containerName, imageTag }) {
  const rootExpr = remoteRootExpr();
  return toLf([
    'set -u',
    `ROOT=${rootExpr}`,
    `REPO="$ROOT/repos/${repoKey}.git"`,
    `JOB_ID=${shQuote(jobId)}`,
    `CONTAINER=${shQuote(containerName)}`,
    `IMAGE=${shQuote(`meridian-test-runner:${imageTag}`)}`,
    'if [ -f "$ROOT/jobs/$JOB_ID.attach.pid" ]; then',
    '  kill -TERM "$(cat "$ROOT/jobs/$JOB_ID.attach.pid" 2>/dev/null)" 2>/dev/null || true',
    'fi',
    'docker rm -f "$CONTAINER" >/dev/null 2>&1 || true',
    'docker run --rm -v "$ROOT/jobs:/j" "$IMAGE" rm -rf "/j/$JOB_ID" >/dev/null 2>&1 || rm -rf "$ROOT/jobs/$JOB_ID" >/dev/null 2>&1 || true',
    'rm -f "$ROOT/jobs/$JOB_ID.attach."* 2>/dev/null || true',
    'git -C "$REPO" update-ref -d "refs/meridian-snap/$JOB_ID" >/dev/null 2>&1 || true',
    '',
  ].join('\n'));
}

function buildRemoteInitRepoScript(repoKey) {
  const rootExpr = remoteRootExpr();
  return toLf([
    'set -u',
    `ROOT=${rootExpr}`,
    `REPO="$ROOT/repos/${repoKey}.git"`,
    'mkdir -p "$ROOT/repos" "$ROOT/jobs" "$ROOT/cache"',
    '(',
    '  flock 9',
    '  if [ ! -d "$REPO" ]; then',
    '    git init --bare -q --template=/dev/null "$REPO" || exit 1',
    '  fi',
    '  rm -rf "$REPO/hooks"',
    '  mkdir -p "$REPO/hooks"',
    `) 9>"$ROOT/repos/${repoKey}.lock" || exit 1`,
    '',
  ].join('\n'));
}

function pushSnapshot(host, repoRoot, repoKey, jobId, snapshotSha, signal) {
  return new Promise((resolveDone) => {
    const dest = `${host}:${remotePushPath(repoKey)}`;
    const child = spawn('git', ['push', '-q', '--no-verify', '-f', dest, `${snapshotSha}:refs/meridian-snap/${jobId}`], {
      cwd: repoRoot,
      env: sshEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    const onAbort = () => {
      if (child.pid && child.exitCode === null && child.signalCode === null) void stopTree(child.pid);
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.once('error', error => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolveDone({ code: 1, stderr: stderr || error.message });
    });
    child.once('close', code => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolveDone({ code: code ?? 1, stderr });
    });
  });
}

async function waitAndStartRemote(host, script, { token, cwd, signal }) {
  return new Promise((resolveDone) => {
    const { child, cleanup } = spawnSsh(host, 'bash -s', { stdinText: script, signal });
    let buf = '';
    let stderr = '';
    let started = null;
    let startError = null;
    let lastWait = null;

    const handleLine = (line) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('MERIDIAN_WAIT ')) {
        const reason = trimmed.slice('MERIDIAN_WAIT '.length);
        recordRemoteState(token, cwd, 'waiting');
        if (reason !== lastWait) {
          console.error(`Waiting for room on ${host} (${reason}).`);
          lastWait = reason;
        }
      } else if (trimmed.startsWith('MERIDIAN_STARTED ')) {
        started = trimmed.slice('MERIDIAN_STARTED '.length).trim();
        recordRemoteState(token, cwd, 'running');
      } else if (trimmed.startsWith('MERIDIAN_START_ERROR ')) {
        startError = trimmed.slice('MERIDIAN_START_ERROR '.length).trim();
      }
    };

    child.stdout.on('data', chunk => {
      buf += chunk.toString('utf8');
      for (;;) {
        const idx = buf.indexOf('\n');
        if (idx < 0) break;
        handleLine(buf.slice(0, idx));
        buf = buf.slice(idx + 1);
      }
    });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.once('error', error => {
      cleanup();
      resolveDone({ ok: false, reason: error.message });
    });
    child.once('close', code => {
      cleanup();
      if (buf.trim()) handleLine(buf);
      if (signal?.aborted) {
        resolveDone({ ok: false, aborted: true });
      } else if (code === 0 && started) {
        resolveDone({ ok: true, containerName: started });
      } else {
        resolveDone({ ok: false, reason: startError || stderr.trim() || `SSH exited with code ${code}` });
      }
    });
  });
}

async function attachRemoteOnce(host, script, doneNonce, { signal, onLines, heartbeatMs = 15_000 }) {
  return new Promise((resolveDone) => {
    const b64 = Buffer.from(toLf(script), 'utf8').toString('base64');
    const remoteCmd = `bash -c 'eval "$(printf %s ${b64} | base64 -d)"'`;
    const { child, cleanup } = spawnSsh(host, remoteCmd, { keepStdinOpen: true, signal });
    const markerPrefix = `__MERIDIAN_DONE_${doneNonce}__ `;
    let buf = '';
    let stderr = '';
    let done = null;
    let linesEmitted = 0;

    const sendHeartbeat = () => {
      try {
        if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
          child.stdin.write('hb\n');
        }
      } catch { /* ignore broken pipe */ }
    };
    sendHeartbeat();
    const hbTimer = setInterval(sendHeartbeat, Math.max(200, heartbeatMs));
    const stopHeartbeat = () => {
      clearInterval(hbTimer);
      try { child.stdin?.end(); } catch { /* ignore */ }
    };

    const flushLine = (line, hasNewline) => {
      const stripped = line.replace(/\r$/, '');
      const markerIdx = stripped.indexOf(markerPrefix);
      if (markerIdx >= 0) {
        const before = stripped.slice(0, markerIdx);
        if (before.length > 0) process.stdout.write(before);
        const parts = stripped.slice(markerIdx + markerPrefix.length).trim().split(/\s+/);
        done = { exitCode: Number.parseInt(parts[0] ?? '1', 10), oom: parts[1] === 'true' };
        return;
      }
      if (hasNewline) {
        process.stdout.write(line + '\n');
        linesEmitted++;
        onLines(linesEmitted);
      } else if (line.length > 0) {
        process.stdout.write(line);
      }
    };

    child.stdout.on('data', chunk => {
      buf += chunk.toString('utf8');
      for (;;) {
        const idx = buf.indexOf('\n');
        if (idx < 0) break;
        flushLine(buf.slice(0, idx), true);
        buf = buf.slice(idx + 1);
      }
    });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.once('error', error => {
      stopHeartbeat();
      cleanup();
      resolveDone({ completed: false, error: error.message });
    });
    child.once('close', code => {
      stopHeartbeat();
      cleanup();
      if (buf.length > 0) flushLine(buf, false);
      if (signal?.aborted) {
        resolveDone({ completed: false, aborted: true });
      } else if (done) {
        resolveDone({ completed: true, exitCode: Number.isNaN(done.exitCode) ? 1 : done.exitCode, oom: done.oom });
      } else {
        resolveDone({ completed: false, code: code ?? 1, stderr: stderr.trim() });
      }
    });
  });
}

async function runRemoteJob(argv, config, signal) {
  const cwd = process.cwd();
  const token = randomUUID();
  let snap;
  try {
    snap = snapshotWorkingCopy(cwd);
  } catch {
    console.error(`Not a Git copy; running here instead.`);
    return { fallback: true };
  }
  const translated = translateCommandForContainer(argv, snap.repoRoot);
  if (!translated.ok) {
    console.error(`Cannot run on ${config.host} (${translated.reason}); running here instead.`);
    return { fallback: true };
  }

  const jobId = randomUUID().replace(/-/g, '').slice(0, 16);
  const containerName = `meridian-test-${jobId}`;
  const imageTag = standardImageTag();
  const doneNonce = randomUUID().replace(/-/g, '');
  const setupCommands = readTaskSetup(snap.repoRoot);
  const watchdogSecs = Number(process.env.MERIDIAN_REMOTE_WATCHDOG_SECS || DEFAULT_WATCHDOG_SECS);
  const reconnectMs = Number(process.env.MERIDIAN_REMOTE_RECONNECT_MS || DEFAULT_RECONNECT_MS);

  recordRemoteState(token, cwd, 'running');
  let containerStarted = false;
  try {
    const init = await runSshCapture(config.host, 'bash -s', {
      stdinText: buildRemoteInitRepoScript(snap.repoKey),
      signal,
    });
    if (signal?.aborted) return { fallback: false, exitCode: 1 };
    if (init.code !== 0) {
      console.error(`Cannot reach ${config.host}; running here instead. If this command runs in a sandbox, start it outside the sandbox: a sandbox blocks the connection.`);
      return { fallback: true };
    }

    const pushed = await pushSnapshot(config.host, snap.repoRoot, snap.repoKey, jobId, snap.snapshotSha, signal);
    if (signal?.aborted) return { fallback: false, exitCode: 1 };
    if (pushed.code !== 0) {
      console.error(`Cannot send snapshot to ${config.host}; running here instead.`);
      return { fallback: true };
    }

    const containerScript = buildContainerScript({
      setupCommands,
      commandArgv: translated.argv,
      relCwd: snap.relCwd,
      watchdogSecs,
    });
    const startScript = buildRemoteStartScript({
      repoKey: snap.repoKey,
      jobId,
      containerName,
      imageTag,
      dockerfile: STANDARD_IMAGE_DOCKERFILE,
      containerScript,
      maxMemMb: Math.round(config.memoryGb * 1024),
      keepFreeMemMb: Math.round(config.keepFreeMemoryGb * 1024),
      maxDiskMb: Math.round(config.diskGb * 1024),
      minFreeDiskMb: Math.round(config.minFreeDiskGb * 1024),
      jobMemMb: Math.round(config.jobMemoryGb * 1024),
    });

    const start = await waitAndStartRemote(config.host, startScript, { token, cwd, signal });
    if (signal?.aborted || start.aborted) {
      await runSshCapture(config.host, 'bash -s', {
        stdinText: buildRemoteStopScript({ repoKey: snap.repoKey, jobId, containerName, imageTag }),
        timeoutMs: 10_000,
      });
      return { fallback: false, exitCode: 1 };
    }
    if (!start.ok) {
      console.error(`Could not start test container on ${config.host} (${start.reason}); running here instead.`);
      await runSshCapture(config.host, 'bash -s', {
        stdinText: buildRemoteStopScript({ repoKey: snap.repoKey, jobId, containerName, imageTag }),
        timeoutMs: 10_000,
      });
      return { fallback: true };
    }

    containerStarted = true;
    process.stdout.write(`Running on ${config.host}\n`);

    let totalLines = 0;
    let dropSince = null;
    const heartbeatMs = Math.max(200, Number(process.env.MERIDIAN_REMOTE_HEARTBEAT_MS || 15_000));
    const hbTimeoutSecs = Math.max(3, Math.ceil((heartbeatMs * 3) / 1000));
    for (;;) {
      const attachScript = buildRemoteAttachScript({
        jobId,
        containerName,
        skipLines: totalLines,
        doneNonce,
        hbTimeoutSecs,
      });
      let baseLines = totalLines;
      const attempt = await attachRemoteOnce(config.host, attachScript, doneNonce, {
        signal,
        heartbeatMs,
        onLines: n => { totalLines = baseLines + n; },
      });
      if (signal?.aborted || attempt.aborted) {
        await runSshCapture(config.host, 'bash -s', {
          stdinText: buildRemoteStopScript({ repoKey: snap.repoKey, jobId, containerName, imageTag }),
          timeoutMs: 10_000,
        });
        return { fallback: false, exitCode: 1 };
      }
      if (attempt.completed) {
        // Done marker was delivered to the client; now clean up the exited container, job dir and snapshot ref.
        await runSshCapture(config.host, 'bash -s', {
          stdinText: buildRemoteStopScript({ repoKey: snap.repoKey, jobId, containerName, imageTag }),
          timeoutMs: 15_000,
        });
        if (attempt.oom) {
          console.error(`Test run stopped on ${config.host}: out of memory (${config.jobMemoryGb} GB limit).`);
          return { fallback: false, exitCode: attempt.exitCode || 137 };
        }
        return { fallback: false, exitCode: attempt.exitCode };
      }
      // Connection dropped mid-run: reconnect for up to reconnectMs (1 minute), never treat as pass.
      const now = Date.now();
      if (dropSince === null) {
        dropSince = now;
        console.error(`Connection to ${config.host} dropped mid-run; reconnecting...`);
      }
      const remaining = reconnectMs - (now - dropSince);
      if (remaining <= 0) {
        console.error(`Lost connection to ${config.host}; running here instead.`);
        // Best-effort stop if host comes back later; container watchdog also stops it after 5 minutes.
        void runSshCapture(config.host, 'bash -s', {
          stdinText: buildRemoteStopScript({ repoKey: snap.repoKey, jobId, containerName, imageTag }),
          timeoutMs: 5_000,
        });
        return { fallback: true };
      }
      try {
        await delay(Math.min(2_000, remaining), undefined, { signal });
      } catch {
        if (containerStarted) {
          await runSshCapture(config.host, 'bash -s', {
            stdinText: buildRemoteStopScript({ repoKey: snap.repoKey, jobId, containerName, imageTag }),
            timeoutMs: 10_000,
          });
        }
        return { fallback: false, exitCode: 1 };
      }
    }
  } finally {
    recordRemoteState(token, cwd, null);
  }
}

// A descendant may reuse only a live admission. Stale inherited values do not
// bypass the line. An outer command must run its expensive stages sequentially.
export async function acquireCapacity(signal) {
  const home = capacityDir();
  const token = randomUUID();
  const inherited = process.env.MERIDIAN_TEST_SLOT;
  const release = () => {
    ledger(db => db.prepare('DELETE FROM requests WHERE token=?').run(token));
    if (process.env.MERIDIAN_TEST_SLOT === token) delete process.env.MERIDIAN_TEST_SLOT;
  };
  let queued = false;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const slots = ledger((db, rows, limit) => {
        if (!queued && rows.some(row => row.active && row.token === inherited)) return -1;
        if (!queued) db.prepare('INSERT INTO requests(token,pid,folder) VALUES(?,?,?)').run(token, process.pid, process.cwd());
        const first = rows.find(row => !row.active);
        if ((first && first.token !== token) || rows.filter(row => row.active).length >= limit) return 0;
        db.prepare('UPDATE requests SET active=1 WHERE token=?').run(token);
        return limit;
      });
      if (slots < 0) return () => {};
      if (slots) {
        process.env.MERIDIAN_TEST_SLOT = token;
        process.env.MERIDIAN_CAPACITY_DIR = home;
        const workers = Math.max(1, Math.floor((availableParallelism() - 1) / slots));
        process.env.MERIDIAN_TEST_WORKERS = String(workers);
        for (const name of ['CARGO_BUILD_JOBS', 'RUST_TEST_THREADS', 'GOMAXPROCS']) {
          if (Number(process.env[name] || Infinity) > workers) process.env[name] = String(workers);
        }
        if (queued) console.error('Test capacity available. Starting validation.');
        return release;
      }
      if (!queued) console.error('Waiting for test capacity (Meridian). No action needed.');
      queued = true;
      await delay(750, undefined, { signal });
    }
  } catch (error) { if (queued) release(); throw error; }
}

async function stopTree(pid) {
  if (!alive(pid)) return;
  if (process.platform === 'win32') {
    const code = await new Promise(done => {
      const kill = spawn(join(process.env.SystemRoot, 'System32', 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
      kill.once('error', () => done(1));
      kill.once('close', done);
    });
    if (code === 0) return;
  }
  try { process.kill(process.platform === 'win32' ? pid : -pid, 'SIGKILL'); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
}

function findPnpmMjs() {
  const candidates = [];
  if (process.env.APPDATA) {
    candidates.push(join(process.env.APPDATA, 'npm', 'node_modules', 'pnpm', 'bin', 'pnpm.mjs'));
  }
  if (process.platform === 'win32') {
    try {
      const listed = execFileSync('where.exe', ['pnpm'], { encoding: 'utf8', windowsHide: true });
      for (const line of listed.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) candidates.push(join(dirname(trimmed), 'node_modules', 'pnpm', 'bin', 'pnpm.mjs'));
      }
    } catch { /* ignore */ }
  }
  return candidates.find(candidate => existsSync(candidate)) ?? null;
}

async function superviseLocal([command, ...args], controller) {
  const release = await acquireCapacity(controller.signal);
  const windows = process.platform === 'win32';
  let execCmd = command;
  let execArgs = args;
  if (windows && command === 'pnpm') {
    const js = findPnpmMjs();
    if (js) {
      execCmd = process.execPath;
      execArgs = [js, ...args];
    }
  }
  try {
    controller.signal.throwIfAborted();
    const child = spawn(execCmd, execArgs, { stdio: 'inherit', windowsHide: true, detached: !windows });
    const closed = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => resolve(code ?? 1));
    });
    let stopping;
    // If the supervisor itself dies first, its caller reaps the command. Keep
    // the slot occupied while that happens (0 waiting, 1 admitted, >1 child PID).
    if (child.pid && process.connected) {
      process.send(child.pid, error => { if (error) controller.abort(); });
    }
    controller.signal.addEventListener('abort', () => {
      if (!child.pid || child.exitCode !== null) return;
      stopping = stopTree(child.pid);
    }, { once: true });
    if (child.pid) {
      try {
        ledger(db => db.prepare('UPDATE requests SET active=? WHERE pid=? AND token=?').run(child.pid, process.pid, process.env.MERIDIAN_TEST_SLOT));
      } catch (error) {
        await stopTree(child.pid);
        throw error;
      }
    }
    const code = await closed;
    await stopping;
    if (process.connected) process.send(0, () => {});
    return controller.signal.aborted ? 1 : code;
  } finally { release(); }
}

// The supervisor, not the requesting shell, owns the slot. IPC closes even on
// forced termination of the caller. Keep the slot until the tree has stopped.
async function supervise(argv, { elsewhere = false, fallbackLocal = true } = {}) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('disconnect', cancel);
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, cancel);
  if (!process.connected) return 1;

  if (elsewhere && !process.env.MERIDIAN_IN_REMOTE_CONTAINER) {
    let config = null;
    try {
      config = readTestComputer();
    } catch (error) {
      console.error(`${error instanceof Error ? error.message : String(error)}; running here instead.`);
    }
    if (config) {
      const result = await runRemoteJob(argv, config, controller.signal);
      if (controller.signal.aborted) return 1;
      if (!result.fallback) return result.exitCode;
      if (!fallbackLocal) {
        if (process.connected) process.send({ fallback: true }, () => {});
        return 0;
      }
    }
  }
  return superviseLocal(argv, controller);
}

export function insideSuite() {
  const token = process.env.MERIDIAN_TEST_SLOT;
  return !!token && ledger((_, rows) => rows.some(row => row.active && row.token === token));
}

export function runSuite(argv, { elsewhere = false, cwd, env, onOutput, signal, onFallback } = {}) {
  if (signal?.aborted) return Promise.resolve(1);
  const parent = process.ppid;
  const mode = elsewhere ? (onFallback ? '--supervise-elsewhere-no-local' : '--supervise-elsewhere') : '--supervise';
  const worker = fork(self, [mode, ...argv], {
    execArgv: [],
    stdio: onOutput ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['inherit', 'inherit', 'inherit', 'ipc'],
    windowsHide: true,
    detached: elsewhere,
    ...(cwd ? { cwd } : {}),
    ...(env ? { env: { ...process.env, ...env } } : {}),
  });
  if (onOutput) {
    worker.stdout?.on('data', chunk => onOutput(chunk.toString('utf8'), 'stdout'));
    worker.stderr?.on('data', chunk => onOutput(chunk.toString('utf8'), 'stderr'));
  }
  const stop = () => { if (worker.connected) worker.disconnect(); };
  if (signal) signal.addEventListener('abort', stop, { once: true });
  const timer = setInterval(() => { if (process.ppid !== parent || !alive(parent)) stop(); }, 1000);
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  let commandPid;
  worker.on('message', msg => {
    if (typeof msg === 'number') commandPid = msg;
    else if (msg && typeof msg === 'object' && msg.fallback) onFallback?.();
  });
  for (const sig of signals) process.on(sig, stop);
  return new Promise((resolve, reject) => {
    let settled = false;
    let drainTimer = null;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      if (drainTimer) clearTimeout(drainTimer);
      worker.stdout?.destroy();
      worker.stderr?.destroy();
      if (commandPid && code !== 0) stopTree(commandPid).then(() => resolve(code ?? 1), reject);
      else resolve(code ?? 1);
    };
    worker.once('error', (error) => {
      if (settled) return;
      settled = true;
      if (drainTimer) clearTimeout(drainTimer);
      reject(error);
    });
    worker.once('close', (code) => finish(code ?? 1));
    // On Windows a detached worker's child (e.g. conhost.exe) can hold piped stdio
    // open after the worker exits, preventing 'close'. Drain briefly after 'exit'.
    worker.once('exit', (code) => {
      if (settled) return;
      drainTimer = setTimeout(() => finish(code ?? 1), 150);
    });
  }).finally(() => {
    clearInterval(timer);
    if (signal) signal.removeEventListener('abort', stop);
    for (const sig of signals) process.off(sig, stop);
  });
}

if (process.argv[1] && relative(self, resolve(process.argv[1])) === '') {
  const args = process.argv.slice(2);
  const [first, second, ...rest] = args;
  if ((first === '--supervise' || first === '--supervise-elsewhere' || first === '--supervise-elsewhere-no-local') && process.send) {
    supervise(args.slice(1), {
      elsewhere: first !== '--supervise',
      fallbackLocal: first !== '--supervise-elsewhere-no-local',
    }).then(code => process.exit(code), error => {
      if (error.name !== 'AbortError') console.error(error);
      process.exit(1);
    });
  } else if (first === '--elsewhere' && second === '--' && rest.length) {
    runSuite(rest, { elsewhere: true }).then(code => { process.exitCode = code; });
  } else if (first === '--' && args.length > 1) {
    runSuite(args.slice(1)).then(code => { process.exitCode = code; });
  } else {
    console.error('Usage: node shared/test-capacity.mjs [--elsewhere] -- executable [arguments...]');
    process.exitCode = 2;
  }
}
