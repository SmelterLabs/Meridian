// A short SQLite transaction orders arrivals across independent CLIs, Git hooks and
// Bridge instances. Never keep a database lock while waiting or running a command.
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { availableParallelism, homedir } from 'node:os';
import { join, relative, resolve, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fork, spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const self = fileURLToPath(import.meta.url);
const home = process.env.MERIDIAN_CAPACITY_DIR || join(homedir(), '.meridian');
function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

function ledger(action) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(join(home, 'test-capacity.sqlite'));
  try {
    db.exec(`PRAGMA busy_timeout=2000;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY, slots INTEGER NOT NULL);
      INSERT OR IGNORE INTO settings VALUES(1,3);
      CREATE TABLE IF NOT EXISTS requests (ticket INTEGER PRIMARY KEY, token TEXT UNIQUE, pid INTEGER, folder TEXT, active INTEGER DEFAULT 0);`);
    const rows = db.prepare('SELECT * FROM requests ORDER BY ticket').all().filter(row => {
      if (alive(row.pid) || (row.active > 1 && alive(row.active))) return true;
      db.prepare('DELETE FROM requests WHERE ticket=?').run(row.ticket);
      return false;
    });
    const result = action(db, rows, db.prepare('SELECT slots FROM settings WHERE id=1').get().slots);
    db.exec('COMMIT');
    return result;
  } finally { db.close(); }
}

export function capacityStatus() {
  return ledger((_, rows, limit) => ({ limit,
    waiting: rows.filter(row => !row.active).map(row => row.folder),
    running: rows.filter(row => row.active).map(row => row.folder),
  }));
}
export function isWaiting(folder) {
  return capacityStatus().waiting.some(cwd => {
    const path = relative(folder, cwd);
    return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
  });
}
export function setCapacity(limit) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 64) throw new RangeError('Expected 1–64 test slots');
  ledger(db => db.prepare('UPDATE settings SET slots=? WHERE id=1').run(limit));
}

// A descendant may reuse only a live admission. Stale inherited values do not
// bypass the line. An outer command must run its expensive stages sequentially.
export async function acquireCapacity(signal) {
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

// The supervisor, not the requesting shell, owns the slot. IPC closes even on
// forced termination of the caller. Keep the slot until the tree has stopped.
async function supervise([command, ...args]) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('disconnect', cancel);
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, cancel);
  if (!process.connected) return 1;
  const release = await acquireCapacity(controller.signal);
  const windows = process.platform === 'win32';
  try {
    controller.signal.throwIfAborted();
    const child = spawn(command, args, { stdio: 'inherit', windowsHide: true, detached: !windows });
    const closed = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => resolve(code ?? 1));
    });
    let stopping;
    // If the supervisor itself dies first, its caller reaps the command. Keep
    // the slot occupied while that happens (0 waiting, 1 admitted, >1 child PID).
    if (child.pid && process.connected) {
      process.send(child.pid, error => { if (error) cancel(); });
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

export function insideSuite() {
  const token = process.env.MERIDIAN_TEST_SLOT;
  return !!token && ledger((_, rows) => rows.some(row => row.active && row.token === token));
}

export function runSuite(argv) {
  const parent = process.ppid;
  const worker = fork(self, ['--supervise', ...argv], { execArgv: [], stdio: ['inherit', 'inherit', 'inherit', 'ipc'], windowsHide: true });
  const stop = () => { if (worker.connected) worker.disconnect(); };
  const timer = setInterval(() => { if (process.ppid !== parent || !alive(parent)) stop(); }, 1000);
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  let commandPid;
  worker.on('message', pid => { commandPid = pid; });
  for (const signal of signals) process.on(signal, stop);
  return new Promise((resolve, reject) => {
    worker.once('error', reject);
    worker.once('close', code => {
      if (commandPid && code !== 0) stopTree(commandPid).then(() => resolve(code ?? 1), reject);
      else resolve(code ?? 1);
    });
  }).finally(() => {
    clearInterval(timer);
    for (const signal of signals) process.off(signal, stop);
  });
}

if (process.argv[1] && relative(self, resolve(process.argv[1])) === '') {
  const [mode, ...argv] = process.argv.slice(2);
  if (mode === '--supervise' && process.send) {
    supervise(argv).then(code => process.exit(code), error => {
      if (error.name !== 'AbortError') console.error(error);
      process.exit(1);
    });
  } else if (mode === '--' && argv.length) {
    runSuite(argv).then(code => { process.exitCode = code; });
  } else {
    console.error('Usage: node shared/test-capacity.mjs -- executable [arguments...]');
    process.exitCode = 2;
  }
}
