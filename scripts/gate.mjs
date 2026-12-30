#!/usr/bin/env node
// One local merge check. Windows cannot spawn pnpm.cmd without a shell, and a
// shell would expand the unittest glob, so pnpm is run through its JS entry.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { compareBridgeEmit } from './emit-parity.mjs';
import { runTsc } from './tsc.mjs';
import { insideSuite, readTestComputer, runSuite } from '../shared/test-capacity.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(here, '..');

// The packages with a `typecheck` script, each with that script's compiler arguments. The gate runs the
// compiler for them side by side and in this process: going through the package manager checked one
// package after the other and spent longer starting than the native compiler spends checking. A test holds
// this list to the scripts. (Commands are not spelled out in comments here: Meridian reads this file to
// learn which scripts a check runs, comments included.)
export const typecheckPackages = [
  { name: 'bridge', cwd: 'apps/bridge', args: ['-p', 'tsconfig.json', '--noEmit'] },
  { name: 'ui', cwd: 'apps/ui', args: ['--noEmit'] },
];

export function selectSteps({ quick = false, runtimeChanged = false } = {}) {
  const steps = [{ name: 'typecheck', typecheck: typecheckPackages }];
  if (!quick) {
    // The native compiler decides the quick gate alone. Before a merge the classic compiler, which checked
    // everything until the native one was adopted, checks the same packages too, and the Bridge is built with
    // both and compared, so a difference between the two compilers stops a merge instead of passing unseen.
    steps.push({ name: 'classic-compiler', classic: typecheckPackages });
    steps.push({ name: 'test-capacity', command: process.execPath, args: ['--test', 'scripts/test-capacity.test.mjs'] });
    steps.push({ name: 'ui', command: 'pnpm', args: ['--filter', '@meridian/ui', 'test'] });
    steps.push({
      name: 'bridge',
      command: 'pnpm',
      args: ['--filter', '@meridian/bridge', 'exec', 'vitest', 'run', `--maxWorkers=${Math.min(2, Number(process.env.MERIDIAN_TEST_WORKERS || 2))}`],
    });
  }
  if (existsSync(path.join(repoRoot, 'scripts/check_private_terms.py'))) {
    steps.push({
      name: 'private-terms',
      command: 'python',
      args: ['scripts/check_private_terms.py'],
    });
  }
  if (!quick && runtimeChanged) {
    // One test at a time: several Runtime tests point LOCALAPPDATA at a temp folder for the whole process,
    // and tests running beside them wrote into that folder's sessions manifest (a failure about one run in
    // three). Serial takes about 45 seconds against 20.
    steps.push({ name: 'cargo-test', command: 'cargo', args: ['test', '--', '--test-threads=1'], cwd: 'apps/runtime' });
    steps.push({
      name: 'cargo-clippy',
      command: 'cargo',
      args: ['clippy', '--all-targets', '--', '-D', 'warnings'],
      cwd: 'apps/runtime',
    });
  }
  return steps;
}

export function selectSplitSteps({ runtimeChanged = false, platform = process.platform } = {}) {
  const local = [
    { name: 'typecheck', typecheck: typecheckPackages },
    { name: 'classic-compiler', classic: typecheckPackages },
    { name: 'test-capacity', command: process.execPath, args: ['--test', 'scripts/test-capacity.test.mjs'] },
  ];
  if (platform === 'win32') {
    local.push({ name: 'ui-windows', command: 'pnpm', args: ['--filter', '@meridian/ui', 'exec', 'vitest', 'run', '--project', 'windows'] });
    local.push({ name: 'bridge-windows', command: 'pnpm', args: ['--filter', '@meridian/bridge', 'exec', 'vitest', 'run', '--project', 'windows'] });
  }
  if (existsSync(path.join(repoRoot, 'scripts/check_private_terms.py'))) {
    local.push({
      name: 'private-terms',
      command: 'python',
      args: ['scripts/check_private_terms.py'],
    });
  }
  if (runtimeChanged) {
    local.push({ name: 'cargo-test', command: 'cargo', args: ['test', '--', '--test-threads=1'], cwd: 'apps/runtime' });
    local.push({
      name: 'cargo-clippy',
      command: 'cargo',
      args: ['clippy', '--all-targets', '--', '-D', 'warnings'],
      cwd: 'apps/runtime',
    });
  }
  const remote = [
    { name: 'ui', command: 'pnpm', args: ['--filter', '@meridian/ui', 'exec', 'vitest', 'run', '--project', 'ui'] },
    {
      name: 'bridge',
      command: 'pnpm',
      args: ['--filter', '@meridian/bridge', 'exec', 'vitest', 'run', '--project', 'bridge', '--project', 'slow'],
      env: { MERIDIAN_GATE_WORKERS: '2' },
    },
  ];
  return { local, remote };
}

export function formatSummary(status, name, elapsedMs) {
  return `${status}  ${name}  ${(elapsedMs / 1000).toFixed(2)}s`;
}

export async function runSteps(steps, runCommand, log = (line) => console.log(line)) {
  for (const step of steps) {
    const started = performance.now();
    let code = 1;
    try {
      const result = await runCommand(step);
      code = typeof result === 'number' ? result : 1;
    } catch {
      code = 1;
    }
    log(formatSummary(code === 0 ? 'pass' : 'fail', step.name, performance.now() - started));
    if (code !== 0) return code || 1;
  }
  return 0;
}

export function detectRuntimeChanged(execGit = defaultGit) {
  try {
    const parts = [
      execGit(['diff', '--name-only', 'origin/main', '--', 'apps/runtime']),
      execGit(['diff', '--name-only', '--cached', 'origin/main', '--', 'apps/runtime']),
      execGit(['ls-files', '--others', '--exclude-standard', '--', 'apps/runtime']),
    ];
    return { changed: parts.some((text) => text.trim().length > 0), uncertain: false };
  } catch (error) {
    return { changed: true, uncertain: true, message: error instanceof Error ? error.message : String(error) };
  }
}

function defaultGit(args) {
  return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
}

function findPnpmMjs() {
  const candidates = [];
  if (process.env.APPDATA) {
    candidates.push(path.join(process.env.APPDATA, 'npm', 'node_modules', 'pnpm', 'bin', 'pnpm.mjs'));
  }
  if (process.platform === 'win32') {
    try {
      const listed = execFileSync('where.exe', ['pnpm'], { encoding: 'utf8' });
      for (const line of listed.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) candidates.push(path.join(path.dirname(trimmed), 'node_modules', 'pnpm', 'bin', 'pnpm.mjs'));
      }
    } catch {
      // where.exe found nothing. The APPDATA candidate above is the other place we look.
    }
  }
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

// Every package is checked even when one fails, so one run names every type error. Each package's output is
// printed whole, in the list's order, because two compilers writing at once would interleave their lines.
export async function runTypecheck(packages, compile = runTsc, write = (text) => process.stdout.write(text)) {
  const results = await Promise.all(
    packages.map(async (pkg) => {
      let text = '';
      let code = 1;
      try {
        const result = await compile(pkg.args, { cwd: path.resolve(repoRoot, pkg.cwd), out: (chunk) => (text += chunk) });
        code = typeof result === 'number' ? result : 1;
      } catch (error) {
        text += `${error instanceof Error ? error.message : String(error)}\n`;
      }
      return { pkg, code, text };
    }),
  );
  for (const { pkg, code, text } of results) {
    if (text) write(text.endsWith('\n') ? text : `${text}\n`);
    if (code !== 0) write(`typecheck failed in ${pkg.cwd}\n`);
  }
  return results.find((result) => result.code !== 0)?.code ?? 0;
}

// The classic compiler's typecheck of every package and the build comparison, all at once. A native compiler
// that is missing makes the comparison classic against classic; the line saying so is printed.
export async function runClassicChecks(packages, { compile = runTsc, compareEmit = compareBridgeEmit, write = (text) => process.stdout.write(text) } = {}) {
  const classic = (args, options) => compile(args, { ...options, env: { ...process.env, MERIDIAN_TSC: 'classic' } });
  const [typecheck, emit] = await Promise.all([
    runTypecheck(packages, classic, write),
    compareEmit().catch((error) => ({ code: 1, text: `build comparison failed: ${error instanceof Error ? error.message : String(error)}\n` })),
  ]);
  if (emit.text) write(emit.text.endsWith('\n') ? emit.text : `${emit.text}\n`);
  if (typecheck !== 0) write('the classic compiler reports errors the native compiler did not\n');
  return typecheck !== 0 ? typecheck : typeof emit.code === 'number' ? emit.code : 1;
}

function launch(step) {
  const cwd = step.cwd ? path.resolve(repoRoot, step.cwd) : repoRoot;
  const options = {
    cwd,
    stdio: step.stdio ?? 'inherit',
    windowsHide: true,
    ...(step.env ? { env: { ...process.env, ...step.env } } : {}),
  };
  if (process.platform === 'win32' && step.command === 'pnpm') {
    const js = findPnpmMjs();
    if (js) return spawn(process.execPath, [js, ...step.args], options);
  }
  return spawn(step.command, step.args, options);
}

export function runCommand(step) {
  if (step.typecheck) return runTypecheck(step.typecheck);
  if (step.classic) return runClassicChecks(step.classic);
  return new Promise((resolve) => {
    let child;
    try {
      child = launch(step);
    } catch {
      resolve(1);
      return;
    }
    child.on('error', () => resolve(1));
    child.on('close', (code) => resolve(code ?? 1));
  });
}

export async function runSplitGate({
  remoteSteps,
  runLocalPart,
  runRemoteStep,
  runFallbackSteps,
  write = (text) => process.stdout.write(text),
  log = (line) => console.log(line),
}) {
  const abort = new AbortController();
  let localCode = 0;
  let failureSource = null;
  let firstFailure = 0;
  const noteFailure = (source, code) => {
    if (code !== 0 && failureSource === null) {
      failureSource = source;
      firstFailure = code;
      abort.abort();
    }
  };

  // Start the local part (in one local slot) and all remote steps (holding no local slot) side by side.
  // Remote output is buffered per step until the local part finishes so lines never interleave.
  const localPromise = Promise.resolve()
    .then(() => runLocalPart(abort.signal))
    .then((code) => (typeof code === 'number' ? code : 1), () => 1)
    .then((code) => {
      localCode = code;
      noteFailure('local', code);
      return code;
    });

  const remoteStates = remoteSteps.map((step) => {
    const state = {
      step,
      buffer: '',
      streaming: false,
      done: false,
      code: 1,
      failed: false,
      fallback: false,
      elapsedMs: 0,
      promise: null,
    };
    const started = performance.now();
    const onOutput = (chunk) => {
      if (state.streaming) write(chunk);
      else state.buffer += chunk;
    };
    const onFallback = () => {
      state.fallback = true;
    };
    state.promise = Promise.resolve()
      .then(() => runRemoteStep(step, { onOutput, signal: abort.signal, onFallback }))
      .then((code) => (typeof code === 'number' ? code : 1), () => 1)
      .then((code) => {
        state.code = code;
        state.elapsedMs = performance.now() - started;
        state.done = true;
        if (!state.fallback && code !== 0 && !abort.signal.aborted) {
          state.failed = true;
          noteFailure('remote', code);
        }
        return code;
      });
    return state;
  });

  await localPromise;

  // Local part is done and its local slot is released. Now print each remote step in order,
  // streaming live if it is still running when its turn arrives. Any step that fell back (e.g.
  // host unreachable) runs sequentially afterwards in one local slot so the gate never holds
  // more than one local slot at a time.
  const fallbackSteps = [];
  for (const state of remoteStates) {
    if (failureSource === 'local') {
      // Local failed first and aborted remote; wait for remote cleanup without dumping cancelled output.
      await state.promise;
      continue;
    }
    if (failureSource === 'remote' && !state.failed) {
      await state.promise;
      continue;
    }
    if (state.buffer) {
      write(state.buffer);
      state.buffer = '';
    }
    if (!state.done) {
      state.streaming = true;
      await state.promise;
    }
    if (state.buffer) {
      write(state.buffer);
      state.buffer = '';
    }
    if (state.fallback) {
      fallbackSteps.push(state.step);
      continue;
    }
    if (state.code !== 0 && failureSource === null) {
      noteFailure('remote', state.code);
    }
    log(formatSummary(state.code === 0 ? 'pass' : 'fail', state.step.name, state.elapsedMs));
  }

  if (failureSource !== null) return firstFailure;
  if (localCode !== 0) return localCode;
  if (fallbackSteps.length > 0 && runFallbackSteps) {
    const code = await Promise.resolve()
      .then(() => runFallbackSteps(fallbackSteps, abort.signal))
      .then((c) => (typeof c === 'number' ? c : 1), () => 1);
    return code;
  }
  return 0;
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  const left = path.resolve(entry);
  const right = fileURLToPath(import.meta.url);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function hasRemoteTestComputer() {
  try {
    return readTestComputer() !== null;
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : String(error)}; running locally.`);
    return false;
  }
}

async function main() {
  const args = process.argv.slice(2).filter((arg) => arg !== '--');
  const localOnly = args.includes('--local-only');
  const runtimeChangedFlag = args.includes('--runtime-changed');
  const localStepsIdx = args.indexOf('--local-steps');
  const localStepNames = localStepsIdx >= 0 ? (args[localStepsIdx + 1] || '').split(',').filter(Boolean) : null;
  const known = new Set(['--quick', '--local-only', '--runtime-changed', '--local-steps']);
  const unknown = args.filter((arg, i) => !known.has(arg) && (localStepsIdx < 0 || i !== localStepsIdx + 1));
  if (unknown.length > 0 || (localStepsIdx >= 0 && (!localStepNames || localStepNames.length === 0))) {
    console.error('usage: pnpm gate [--quick]');
    process.exit(2);
  }
  const quick = args.includes('--quick');
  if (localOnly) {
    const { local } = selectSplitSteps({ runtimeChanged: runtimeChangedFlag });
    const code = await runSteps(local, runCommand);
    process.exit(code);
  }
  if (localStepNames) {
    const { remote } = selectSplitSteps({ runtimeChanged: false });
    const selected = remote.filter((step) => localStepNames.includes(step.name));
    const code = await runSteps(selected, runCommand);
    process.exit(code);
  }
  let runtimeChanged = false;
  if (!quick) {
    const detected = detectRuntimeChanged();
    runtimeChanged = detected.changed;
    if (detected.uncertain) {
      console.error('runtime diff against origin/main failed; running the Rust steps');
    }
  }
  if (!quick && hasRemoteTestComputer()) {
    console.log('gate');
    const { remote } = selectSplitSteps({ runtimeChanged });
    const gateEntry = fileURLToPath(import.meta.url);
    const localArgs = [process.execPath, gateEntry, '--local-only', ...(runtimeChanged ? ['--runtime-changed'] : [])];
    const code = await runSplitGate({
      remoteSteps: remote,
      runLocalPart: (signal) => runSuite(localArgs, { signal }),
      runRemoteStep: (step, { onOutput, signal, onFallback }) =>
        runSuite([step.command, ...step.args], { elsewhere: true, env: step.env, onOutput, signal, onFallback }),
      runFallbackSteps: (steps, signal) =>
        runSuite([process.execPath, gateEntry, '--local-steps', steps.map((s) => s.name).join(',')], { signal, env: { MERIDIAN_TESTS_HERE: '1' } }),
    });
    process.exit(code);
  }
  if (!quick && !insideSuite()) {
    process.exitCode = await runSuite([process.execPath, fileURLToPath(import.meta.url)]);
    return;
  }
  console.log(quick ? 'gate --quick' : 'gate');
  const code = await runSteps(selectSteps({ quick, runtimeChanged }), runCommand);
  process.exit(code);
}

if (isDirectRun()) {
  main();
}
