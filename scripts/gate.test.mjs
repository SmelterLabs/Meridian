import assert from 'node:assert/strict';
import test from 'node:test';
import { detectRuntimeChanged, formatSummary, runSteps, selectSteps } from './gate.mjs';

function names(steps) {
  return steps.map((step) => step.name);
}

test('quick keeps typecheck, the PM tests and score validation', () => {
  const steps = selectSteps({ quick: true, runtimeChanged: true, scored: true });
  assert.deepEqual(names(steps), ['typecheck', 'pm-tests', 'private-terms', 'score']);
  // A seat or any other copy has no score record: nothing to validate there.
  assert.deepEqual(names(selectSteps({ quick: true, scored: false })), ['typecheck', 'pm-tests', 'private-terms']);
  assert.deepEqual(
    steps.find((step) => step.name === 'pm-tests').args,
    ['-m', 'unittest', 'discover', '-s', 'scripts/pm', '-p', '*_test.py'],
  );
  assert.deepEqual(
    steps.find((step) => step.name === 'score').args,
    ['scripts/pm/score.py', 'validate', 'docs/model-performance.jsonl'],
  );
  assert.equal(steps.some((step) => step.name.startsWith('cargo')), false);
});

test('full gate adds the UI and Bridge suites and skips Rust when runtime matches origin/main', () => {
  const steps = selectSteps({ quick: false, runtimeChanged: false, scored: true });
  assert.deepEqual(names(steps), ['typecheck', 'ui', 'bridge', 'pm-tests', 'private-terms', 'score']);
  assert.deepEqual(steps.find((step) => step.name === 'ui').args, ['--filter', '@meridian/ui', 'test']);
  assert.deepEqual(steps.find((step) => step.name === 'bridge').args, [
    '--filter',
    '@meridian/bridge',
    'exec',
    'vitest',
    'run',
    '--maxWorkers=2',
  ]);
});

test('full gate adds Rust in apps/runtime when that tree differs', () => {
  const steps = selectSteps({ quick: false, runtimeChanged: true, scored: true });
  assert.deepEqual(names(steps), [
    'typecheck',
    'ui',
    'bridge',
    'pm-tests',
    'private-terms',
    'score',
    'cargo-test',
    'cargo-clippy',
  ]);
  const cargoTest = steps.find((step) => step.name === 'cargo-test');
  assert.deepEqual(cargoTest.args, ['test', '--', '--test-threads=1']);
  assert.equal(cargoTest.cwd, 'apps/runtime');
  const clippy = steps.find((step) => step.name === 'cargo-clippy');
  assert.deepEqual(clippy.args, ['clippy', '--all-targets', '--', '-D', 'warnings']);
  assert.equal(clippy.cwd, 'apps/runtime');
});

test('a failing step stops the gate and returns its exit code', async () => {
  const calls = [];
  const lines = [];
  const code = await runSteps(
    [{ name: 'typecheck' }, { name: 'pm-tests' }, { name: 'score' }],
    async (step) => {
      calls.push(step.name);
      return step.name === 'pm-tests' ? 3 : 0;
    },
    (line) => lines.push(line),
  );
  assert.equal(code, 3);
  assert.deepEqual(calls, ['typecheck', 'pm-tests']);
  assert.match(lines[0], /^pass  typecheck  \d+\.\d{2}s$/);
  assert.match(lines[1], /^fail  pm-tests  \d+\.\d{2}s$/);
  assert.equal(lines.length, 2);
});

test('all passing steps return zero', async () => {
  const lines = [];
  const code = await runSteps([{ name: 'typecheck' }, { name: 'score' }], async () => 0, (line) => lines.push(line));
  assert.equal(code, 0);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^pass  typecheck  /);
  assert.match(lines[1], /^pass  score  /);
});

test('a thrown command counts as a failure and stops the gate', async () => {
  const calls = [];
  const code = await runSteps(
    [{ name: 'typecheck' }, { name: 'score' }],
    async (step) => {
      calls.push(step.name);
      throw new Error('missing tool');
    },
    () => {},
  );
  assert.equal(code, 1);
  assert.deepEqual(calls, ['typecheck']);
});

test('summary line names pass or fail and the elapsed seconds', () => {
  assert.equal(formatSummary('pass', 'typecheck', 1234), 'pass  typecheck  1.23s');
  assert.equal(formatSummary('fail', 'score', 0), 'fail  score  0.00s');
});

test('runtime diff treats unreadable origin/main as changed and an empty diff as unchanged', () => {
  const broken = detectRuntimeChanged(() => {
    throw new Error('no origin');
  });
  assert.equal(broken.changed, true);
  assert.equal(broken.uncertain, true);
  const clean = detectRuntimeChanged(() => '');
  assert.deepEqual(clean, { changed: false, uncertain: false });
  let calls = 0;
  const dirty = detectRuntimeChanged(() => {
    calls += 1;
    return calls === 1 ? 'apps/runtime/src/pty.rs\n' : '';
  });
  assert.equal(dirty.changed, true);
  assert.equal(dirty.uncertain, false);
});
