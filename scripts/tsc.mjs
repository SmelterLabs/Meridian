// The TypeScript compiler for typechecks and builds: `node ../../scripts/tsc.mjs <tsc arguments>`, run from a
// package folder. It runs the native compiler (the `typescript` 7 package, installed at the workspace root
// under the name `@typescript/native`), which reports the same errors about twenty times sooner. When that
// compiler is missing or does not run, it says so and runs the classic compiler (the package's own
// `typescript`) with the same arguments, so a check is slower but never skipped and never passes unrun.
// MERIDIAN_TSC=classic runs the classic compiler on purpose; MERIDIAN_TSC=native requires the native compiler
// and fails instead of falling back to the classic one (used by the build comparison).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import module from 'node:module';
import path from 'node:path';
import url from 'node:url';
import { stripVTControlCharacters } from 'node:util';

const here = path.dirname(url.fileURLToPath(import.meta.url));
const rootRequire = module.createRequire(path.join(here, '..', 'package.json'));

/** The native compiler's executable, found the way its own launcher finds it. */
export async function findNativeTsc() {
  try {
    const packageJson = rootRequire.resolve('@typescript/native/package.json');
    const finder = path.join(path.dirname(packageJson), 'lib', 'getExePath.js');
    const { default: getExePath } = await import(url.pathToFileURL(finder).href);
    return { exe: getExePath({ fs, module, path, url }) };
  } catch (error) {
    return { reason: error instanceof Error ? error.message.split('\n')[0] : String(error) };
  }
}

/** The classic compiler installed for the package in `cwd`. */
export function findClassicTsc(cwd) {
  try {
    return { js: module.createRequire(path.join(cwd, 'package.json')).resolve('typescript/lib/tsc.js') };
  } catch (error) {
    return { reason: error instanceof Error ? error.message.split('\n')[0] : String(error) };
  }
}

function run(command, args, cwd, out) {
  return new Promise((resolve) => {
    let text = '';
    let child;
    try {
      child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      resolve({ started: false, reason: error instanceof Error ? error.message : String(error) });
      return;
    }
    const keep = (chunk) => {
      text += chunk;
      out(chunk);
    };
    child.stdout.setEncoding('utf8').on('data', keep);
    child.stderr.setEncoding('utf8').on('data', keep);
    child.on('error', (error) => resolve({ started: false, reason: error.message }));
    child.on('close', (code, signal) => resolve({ started: true, code, signal, text }));
  });
}

/**
 * Runs the compiler in `cwd` and resolves with its exit code. `out` receives everything it prints.
 * `find` and `env` are replaced in tests.
 */
export async function runTsc(args, { cwd = process.cwd(), out = (chunk) => process.stdout.write(chunk), env = process.env, find = findNativeTsc, findClassic = findClassicTsc } = {}) {
  let why = 'MERIDIAN_TSC=classic';
  if (env.MERIDIAN_TSC !== 'classic') {
    const native = await find();
    if (native.exe) {
      const result = await run(native.exe, args, cwd, out);
      // The compiler names every error it finds ("error TS2322"). Any other failure is the compiler itself
      // not working, which must not be read as a verdict on the code.
      // --pretty inserts colour codes between "error" and " TS". Keep them in the output.
      const verdict = result.started && !result.signal && (result.code === 0 || /error TS\d+/.test(stripVTControlCharacters(result.text)));
      if (verdict) return result.code;
      why = result.started
        ? `it stopped with ${result.signal ?? `exit code ${result.code}`} and reported no error`
        : `it could not be started (${result.reason})`;
    } else {
      why = native.reason;
    }
    if (env.MERIDIAN_TSC === 'native') {
      out(`tsc: the native TypeScript compiler did not run: ${why}.\n`);
      return 1;
    }
    out(`tsc: the native TypeScript compiler did not run: ${why}. Running the classic compiler.\n`);
  }
  const classic = findClassic(cwd);
  if (!classic.js) {
    out(`tsc: no TypeScript compiler could be run: ${classic.reason}. Run \`pnpm install --frozen-lockfile\`.\n`);
    return 1;
  }
  const result = await run(process.execPath, [classic.js, ...args], cwd, out);
  if (!result.started) {
    out(`tsc: the classic TypeScript compiler could not be started (${result.reason}).\n`);
    return 1;
  }
  return result.code ?? 1;
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  const left = path.resolve(entry);
  const right = url.fileURLToPath(import.meta.url);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

if (isDirectRun()) {
  const args = process.argv.slice(2);
  // Output is passed through a pipe, so the compiler is told when a person is reading it in a terminal.
  if (process.stdout.isTTY && !args.some((arg) => arg.startsWith('--pretty'))) args.push('--pretty');
  process.exit(await runTsc(args));
}
