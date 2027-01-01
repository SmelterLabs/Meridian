// A package's build, put in place whole or not at all: `node ../../scripts/staged-build.mjs <bridge|ui>`,
// run from the package folder.
//
// The Bridge is started from `apps/bridge/dist` and the page is served from `apps/ui/dist`. A build that
// wrote straight into those folders left a failed build's files there under the previous build's stamp, and
// left the page's folder empty while it was being written. So every build goes into a folder of its own
// beside `dist` (`dist.staging-<process id>`, at the same depth so source maps name the same sources), and
// only a build whose every step succeeded takes `dist`'s place, by two renames:
//
//   dist -> dist.previous, then dist.staging-<process id> -> dist
//
// A failed or killed build therefore never changes `dist`. A stop between the two renames leaves no `dist`
// but leaves the build it held, whole, in `dist.previous`: the next build puts it back first, and so does
// the service launcher before every start of the Bridge. `dist.previous` is never a partial folder: it is
// renamed away before it is deleted.
//
// Windows refuses to rename a folder while a program has its working folder there or holds a file in it in
// a way that forbids it. A running Bridge does neither (it reads its files and closes them), and a virus
// scanner or indexer lets go within moments, so a refused rename is tried again for a few seconds. If it is
// still refused the build fails and `dist` stays the earlier build: files are never copied over it one by
// one, because a stop partway through would leave a mixture of two builds.
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import module from 'node:module';
import path from 'node:path';
import url from 'node:url';
import { runTsc } from './tsc.mjs';

const DIST = 'dist';
const PREVIOUS = 'dist.previous';
const LOCK = 'dist.lock';
/** Folders one build process made for itself: its staging folder, and a replaced build on its way out. */
const OWNED = /^dist\.(?:staging|old)-(\d+)$/;
/** What a rename refused because something is in use fails with. */
const IN_USE = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY', 'EEXIST']);

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function remove(folder) {
  try {
    rmSync(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    // Left for the next build to clear.
  }
}

/** Renames, trying again for up to `retryMs` while the system says something is in use. */
async function renameWhenFree(from, to, retryMs) {
  const until = Date.now() + retryMs;
  for (;;) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      if (!IN_USE.has(error?.code) || Date.now() >= until) throw error;
      await sleep(50);
    }
  }
}

/**
 * Puts back the build a swap was stopped in the middle of: `dist` is missing and `dist.previous` holds the
 * build it had. True when it did. The service launcher does the same before it starts the Bridge
 * (`RestoreBridgeBuild` in `scripts/run-service-hidden.vbs`).
 */
export function restoreInterruptedSwap(packageDir) {
  const dist = path.join(packageDir, DIST);
  const previous = path.join(packageDir, PREVIOUS);
  if (existsSync(dist) || !existsSync(previous)) return false;
  try {
    renameSync(previous, dist);
    return true;
  } catch {
    return false;
  }
}

/**
 * True when the lock file is one no running build holds: its process is gone, or it is far older than any
 * swap (a dead build's number that another process now has). A lock is created empty and then given its
 * process number, so one that names no process yet is its owner's for the first second.
 */
function lockAbandoned(lock) {
  const holder = Number(readFileSync(lock, 'utf8'));
  const age = Date.now() - statSync(lock).mtimeMs;
  if (!(Number.isInteger(holder) && holder > 0)) return age > 1000;
  return !alive(holder) || age > 120_000;
}

/** Which lock file this is: one made later under the same name is another. */
function lockIdentity(lock) {
  const { ino, mtimeNs } = statSync(lock, { bigint: true });
  return `${ino}-${mtimeNs}`;
}

/**
 * Removes the lock file when it is abandoned. True when it did. Two builds can both find it abandoned, and the
 * slower one would then remove the lock the faster has just made. So it is removed only by the build that
 * holds a file named after that very lock file, and only while that is still the file there. One a killed
 * build left in the middle of this is abandoned itself, and removed the same way.
 */
function takeOver(lock) {
  try {
    const identity = lockIdentity(lock);
    if (!lockAbandoned(lock)) return false;
    const claim = path.join(path.dirname(lock), `${LOCK}.${identity}`);
    try {
      writeFileSync(claim, String(process.pid), { flag: 'wx' });
    } catch {
      return takeOver(claim);
    }
    try {
      if (lockIdentity(lock) !== identity) return false;
      unlinkSync(lock);
      return true;
    } finally {
      unlinkSync(claim);
    }
  } catch {
    // Being written or just removed, by its owner or by the build that took it over: look again.
    return false;
  }
}

/** One build at a time renames. The lock names its process, so one a killed build left is taken over. */
async function lockSwap(packageDir) {
  const lock = path.join(packageDir, LOCK);
  const until = Date.now() + 60_000;
  for (;;) {
    try {
      writeFileSync(lock, String(process.pid), { flag: 'wx' });
      return () => {
        try {
          unlinkSync(lock);
        } catch {
          // Already gone.
        }
      };
    } catch (error) {
      if (error?.code !== 'EEXIST' && error?.code !== 'EPERM') throw error;
    }
    if (takeOver(lock)) continue;
    if (Date.now() >= until) throw new Error('another build has been putting its files in place for over a minute');
    await sleep(25);
  }
}

/**
 * `restoreInterruptedSwap` for a build that is not swapping itself. It waits its turn, because between
 * another build's two renames `dist` is missing too, and putting the earlier build back then would make
 * that build fail.
 */
async function restoreWhenNoSwapRuns(packageDir) {
  if (existsSync(path.join(packageDir, DIST)) || !existsSync(path.join(packageDir, PREVIOUS))) return;
  let unlock;
  try {
    unlock = await lockSwap(packageDir);
  } catch {
    return;
  }
  try {
    restoreInterruptedSwap(packageDir);
  } finally {
    unlock();
  }
}

/**
 * Runs `build(staging)` and, when it resolves with 0, puts the folder it filled in place of `dist`.
 * Resolves with the exit code for the build command; anything other than 0 means `dist` is as it was.
 * `out` receives what this function has to say, every line starting `build: `. `retryMs` is how long a
 * refused rename is tried again; `betweenSteps` runs between the two renames (tests stop the process there).
 */
export async function stagedBuild({ packageDir, build, out = (text) => process.stderr.write(text), retryMs = 5000, betweenSteps }) {
  const dist = path.join(packageDir, DIST);
  const previous = path.join(packageDir, PREVIOUS);
  const staging = path.join(packageDir, `dist.staging-${process.pid}`);
  const outgoing = path.join(packageDir, `dist.old-${process.pid}`);
  const fail = (code, why) => {
    remove(staging);
    out(`build: ${why}\n`);
    return code;
  };

  // What builds that were killed left behind.
  for (const name of readdirSync(packageDir)) {
    const owner = OWNED.exec(name);
    if (owner && (Number(owner[1]) === process.pid || !alive(Number(owner[1])))) remove(path.join(packageDir, name));
    if (name === LOCK || name.startsWith(`${LOCK}.`)) takeOver(path.join(packageDir, name));
  }
  // Before the first step: a build takes a while, and until its end there would be nothing to start from.
  await restoreWhenNoSwapRuns(packageDir);

  let code;
  try {
    code = await build(staging);
  } catch (error) {
    code = 1;
    out(`build: ${error instanceof Error ? error.message : String(error)}\n`);
  }
  if (code !== 0) {
    // Again, for another build that was stopped halfway through its swap while this one ran.
    await restoreWhenNoSwapRuns(packageDir);
    return fail(typeof code === 'number' ? code : 1, 'failed; dist is unchanged');
  }
  if (!existsSync(staging) || readdirSync(staging).length === 0) {
    await restoreWhenNoSwapRuns(packageDir);
    return fail(1, 'nothing was built; dist is unchanged');
  }

  let unlock;
  try {
    unlock = await lockSwap(packageDir);
  } catch (error) {
    return fail(1, `${error instanceof Error ? error.message : String(error)}; dist is unchanged`);
  }
  try {
    restoreInterruptedSwap(packageDir);
    // Anything still called dist.previous now is a replaced build nobody removed.
    if (existsSync(previous)) {
      await renameWhenFree(previous, outgoing, retryMs);
      remove(outgoing);
    }
    let replaced = false;
    try {
      await renameWhenFree(dist, previous, retryMs);
      replaced = true;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      // The first build: there is no dist to replace.
    }
    betweenSteps?.();
    try {
      await renameWhenFree(staging, dist, retryMs);
    } catch (error) {
      if (replaced) await renameWhenFree(previous, dist, retryMs).catch(() => {});
      throw error;
    }
    if (replaced) {
      // Renamed before it is deleted, so a stop partway never leaves a partial dist.previous to restore.
      await renameWhenFree(previous, outgoing, retryMs).catch(() => {});
    }
  } catch (error) {
    const why = IN_USE.has(error?.code)
      ? 'a file or folder of dist is in use by another program, so the new build was not put in place'
      : `the new build could not be put in place (${error?.code ?? 'error'})`;
    return fail(1, `${why}; dist is unchanged`);
  } finally {
    unlock();
  }
  remove(outgoing);
  return 0;
}

/** Runs a Node script to completion in `cwd`, its output passed through, and resolves with its exit code. */
function runNode(args, cwd) {
  return new Promise((done) => {
    const child = spawn(process.execPath, args, { cwd, stdio: 'inherit', windowsHide: true });
    child.on('error', () => done(1));
    child.on('close', (code) => done(code ?? 1));
  });
}

// Output is passed through a pipe, so the compiler is told when a person is reading it in a terminal.
const pretty = () => (process.stdout.isTTY ? ['--pretty'] : []);

/** Each package's build steps, writing into `staging`. The stamp is last, so a stamped folder is a whole build. */
export const builds = {
  async bridge(packageDir, staging) {
    const compiled = await runTsc(['-p', 'tsconfig.build.json', '--outDir', staging, ...pretty()], { cwd: packageDir });
    if (compiled !== 0) return compiled;
    const stamped = await runNode([path.join(packageDir, 'scripts', 'stamp-build.mjs'), path.join(staging, 'config.js')], packageDir);
    if (stamped !== 0) process.stderr.write('build: the build stamp could not be written\n');
    return stamped;
  },
  async ui(packageDir, staging) {
    const checked = await runTsc(pretty(), { cwd: packageDir });
    if (checked !== 0) return checked;
    const vite = path.dirname(module.createRequire(path.join(packageDir, 'package.json')).resolve('vite/package.json'));
    return runNode([path.join(vite, 'bin', 'vite.js'), 'build', '--outDir', staging, '--emptyOutDir'], packageDir);
  },
};

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  const left = path.resolve(entry);
  const right = url.fileURLToPath(import.meta.url);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

if (isDirectRun()) {
  const steps = builds[process.argv[2]];
  if (!steps) {
    process.stderr.write('usage: node staged-build.mjs <bridge|ui>, from the package folder\n');
    process.exit(2);
  }
  const packageDir = process.cwd();
  process.exit(await stagedBuild({ packageDir, build: (staging) => steps(packageDir, staging) }));
}
