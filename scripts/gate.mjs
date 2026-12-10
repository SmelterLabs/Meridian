#!/usr/bin/env node
// One local merge check. Windows cannot spawn pnpm.cmd without a shell, and a
// shell would expand the unittest glob, so pnpm is run through its JS entry.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(here, '..');

// The score record is part of the working record, which git ignores: only the main checkout has it.
const SCORE_RECORD = 'docs/model-performance.jsonl';

export function selectSteps({
  quick = false,
  runtimeChanged = false,
  scored = existsSync(path.join(repoRoot, SCORE_RECORD)),
} = {}) {
  const steps = [{ name: 'typecheck', command: 'pnpm', args: ['typecheck'] }];
  if (!quick) {
    steps.push({ name: 'ui', command: 'pnpm', args: ['--filter', '@meridian/ui', 'test'] });
    steps.push({
      name: 'bridge',
      command: 'pnpm',
      args: ['--filter', '@meridian/bridge', 'exec', 'vitest', 'run', '--maxWorkers=2'],
    });
  }
  steps.push({
    name: 'pm-tests',
    command: 'python',
    args: ['-m', 'unittest', 'discover', '-s', 'scripts/pm', '-p', '*_test.py'],
  });
  if (existsSync(path.join(repoRoot, 'scripts/check_private_terms.py'))) {
    steps.push({
      name: 'private-terms',
      command: 'python',
      args: ['scripts/check_private_terms.py'],
    });
  }
  if (scored) {
    steps.push({ name: 'score', command: 'python', args: ['scripts/pm/score.py', 'validate', SCORE_RECORD] });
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

function launch(step) {
  const cwd = step.cwd ? path.resolve(repoRoot, step.cwd) : repoRoot;
  const options = { cwd, stdio: 'inherit', windowsHide: true };
  if (process.platform === 'win32' && step.command === 'pnpm') {
    const js = findPnpmMjs();
    if (js) return spawn(process.execPath, [js, ...step.args], options);
  }
  return spawn(step.command, step.args, options);
}

export function runCommand(step) {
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

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  const left = path.resolve(entry);
  const right = fileURLToPath(import.meta.url);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

async function main() {
  const args = process.argv.slice(2).filter((arg) => arg !== '--');
  if (args.some((arg) => arg !== '--quick')) {
    console.error('usage: pnpm gate [--quick]');
    process.exit(2);
  }
  const quick = args.includes('--quick');
  let runtimeChanged = false;
  if (!quick) {
    const detected = detectRuntimeChanged();
    runtimeChanged = detected.changed;
    if (detected.uncertain) {
      console.error('runtime diff against origin/main failed; running the Rust steps');
    }
  }
  console.log(quick ? 'gate --quick' : 'gate');
  const code = await runSteps(selectSteps({ quick, runtimeChanged }), runCommand);
  process.exit(code);
}

if (isDirectRun()) {
  main();
}
