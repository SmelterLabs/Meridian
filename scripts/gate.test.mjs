import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { compareBridgeEmit } from './emit-parity.mjs';
import { runTsc } from './tsc.mjs';
import { detectRuntimeChanged, formatSummary, repoRoot, runClassicChecks, runSplitGate, runSteps, runTypecheck, selectSplitSteps, selectSteps, typecheckPackages } from './gate.mjs';

function names(steps) {
  return steps.map((step) => step.name);
}

test('quick keeps typecheck and the private-terms check', () => {
  const steps = selectSteps({ quick: true, runtimeChanged: true });
  assert.deepEqual(names(steps), ['typecheck', 'private-terms']);
  assert.equal(steps.some((step) => step.command === 'python' && step.args.includes('unittest')), false);
  assert.equal(steps.some((step) => step.name.startsWith('cargo')), false);
});

test('full gate adds the UI and Bridge suites and skips Rust when runtime matches origin/main', () => {
  const steps = selectSteps({ quick: false, runtimeChanged: false });
  assert.deepEqual(names(steps), ['typecheck', 'classic-compiler', 'test-capacity', 'ui', 'bridge', 'private-terms']);
  assert.equal(steps.find((step) => step.name === 'classic-compiler').classic, typecheckPackages);
  assert.deepEqual(steps.find((step) => step.name === 'ui').args, ['--filter', '@meridian/ui', 'test']);
  assert.deepEqual(steps.find((step) => step.name === 'bridge').args, [
    '--filter',
    '@meridian/bridge',
    'exec',
    'vitest',
    'run',
    `--maxWorkers=${Math.min(2, Number(process.env.MERIDIAN_TEST_WORKERS || 2))}`,
  ]);
});

test('full gate adds Rust in apps/runtime when that tree differs', () => {
  const steps = selectSteps({ quick: false, runtimeChanged: true });
  assert.deepEqual(names(steps), [
    'typecheck',
    'classic-compiler',
    'test-capacity',
    'ui',
    'bridge',
    'private-terms',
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
    [{ name: 'typecheck' }, { name: 'ui' }, { name: 'private-terms' }],
    async (step) => {
      calls.push(step.name);
      return step.name === 'ui' ? 3 : 0;
    },
    (line) => lines.push(line),
  );
  assert.equal(code, 3);
  assert.deepEqual(calls, ['typecheck', 'ui']);
  assert.match(lines[0], /^pass  typecheck  \d+\.\d{2}s$/);
  assert.match(lines[1], /^fail  ui  \d+\.\d{2}s$/);
  assert.equal(lines.length, 2);
});

test('all passing steps return zero', async () => {
  const lines = [];
  const code = await runSteps([{ name: 'typecheck' }, { name: 'private-terms' }], async () => 0, (line) => lines.push(line));
  assert.equal(code, 0);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^pass  typecheck  /);
  assert.match(lines[1], /^pass  private-terms  /);
});

test('a thrown command counts as a failure and stops the gate', async () => {
  const calls = [];
  const code = await runSteps(
    [{ name: 'typecheck' }, { name: 'private-terms' }],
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
  assert.equal(formatSummary('fail', 'private-terms', 0), 'fail  private-terms  0.00s');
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

test('the typecheck step checks every package that has a typecheck script, with that script\'s arguments', () => {
  assert.equal(selectSteps({ quick: true })[0].typecheck, typecheckPackages);
  const scripted = ['shared', ...readdirSync(path.join(repoRoot, 'apps')).map((name) => `apps/${name}`)].flatMap((cwd) => {
    let script;
    try {
      script = JSON.parse(readFileSync(path.join(repoRoot, cwd, 'package.json'), 'utf8')).scripts?.typecheck;
    } catch {
      return [];
    }
    return script ? [{ cwd, script }] : [];
  });
  assert.deepEqual(
    scripted.sort((a, b) => a.cwd.localeCompare(b.cwd)),
    typecheckPackages.map((pkg) => ({ cwd: pkg.cwd, script: ['node ../../scripts/tsc.mjs', ...pkg.args].join(' ') })),
  );
});

test('packages are typechecked side by side and each one\'s output is printed whole', async () => {
  const started = [];
  let release;
  const bothStarted = new Promise((resolve) => (release = resolve));
  const written = [];
  const code = await runTypecheck(
    [
      { name: 'one', cwd: 'apps/one', args: ['--noEmit'] },
      { name: 'two', cwd: 'apps/two', args: ['-p', 'x'] },
    ],
    async (args, { cwd, out }) => {
      started.push(path.basename(cwd));
      if (started.length === 2) release();
      await bothStarted;
      out(`${path.basename(cwd)} first\n`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      out(`${path.basename(cwd)} second ${args.join(' ')}\n`);
      return 0;
    },
    (text) => written.push(text),
  );
  assert.equal(code, 0);
  assert.deepEqual(started, ['one', 'two']);
  assert.deepEqual(written, ['one first\none second --noEmit\n', 'two first\ntwo second -p x\n']);
});

test('a type error in either package fails the typecheck, and the other package is still reported', async () => {
  for (const failing of ['one', 'two']) {
    const written = [];
    const code = await runTypecheck(
      [
        { name: 'one', cwd: 'apps/one', args: [] },
        { name: 'two', cwd: 'apps/two', args: [] },
      ],
      async (_args, { cwd, out }) => {
        const name = path.basename(cwd);
        if (name !== failing) return 0;
        out('src/a.ts(1,1): error TS2322: wrong');
        return 2;
      },
      (text) => written.push(text),
    );
    assert.equal(code, 2);
    assert.deepEqual(written, ['src/a.ts(1,1): error TS2322: wrong\n', `typecheck failed in apps/${failing}\n`]);
  }
});

test('a compiler run that throws or returns no exit code fails the typecheck', async () => {
  const pkg = [{ name: 'one', cwd: 'apps/one', args: [] }];
  const written = [];
  assert.equal(await runTypecheck(pkg, async () => { throw new Error('could not start'); }, (text) => written.push(text)), 1);
  assert.deepEqual(written, ['could not start\n', 'typecheck failed in apps/one\n']);
  assert.equal(await runTypecheck(pkg, async () => undefined, () => {}), 1);
});

const onePackage = [{ name: 'one', cwd: 'apps/one', args: ['--noEmit'] }];
const sameBuild = async () => ({ code: 0, text: '' });

test('the quick gate does not run the classic compiler', () => {
  assert.equal(selectSteps({ quick: true }).some((step) => step.classic), false);
});

test('the classic step typechecks with the classic compiler and passes when the builds match', async () => {
  const seen = [];
  const written = [];
  const code = await runClassicChecks(onePackage, {
    compile: async (args, { env }) => {
      seen.push([args, env.MERIDIAN_TSC]);
      return 0;
    },
    compareEmit: sameBuild,
    write: (text) => written.push(text),
  });
  assert.equal(code, 0);
  assert.deepEqual(seen, [[['--noEmit'], 'classic']]);
  assert.deepEqual(written, []);
});

test('an error only the classic compiler reports fails the classic step', async () => {
  const written = [];
  const code = await runClassicChecks(onePackage, {
    compile: async (_args, { out }) => {
      out('src/a.ts(1,1): error TS2322: wrong\n');
      return 2;
    },
    compareEmit: sameBuild,
    write: (text) => written.push(text),
  });
  assert.equal(code, 2);
  assert.deepEqual(written, [
    'src/a.ts(1,1): error TS2322: wrong\n',
    'typecheck failed in apps/one\n',
    'the classic compiler reports errors the native compiler did not\n',
  ]);
});

test('a build that differs between the compilers, or a comparison that breaks, fails the classic step', async () => {
  const written = [];
  const options = { compile: async () => 0, write: (text) => written.push(text) };
  assert.equal(await runClassicChecks(onePackage, { ...options, compareEmit: async () => ({ code: 1, text: 'index.js differs' }) }), 1);
  assert.deepEqual(written, ['index.js differs\n']);
  written.length = 0;
  assert.equal(await runClassicChecks(onePackage, { ...options, compareEmit: async () => { throw new Error('no temp folder'); } }), 1);
  assert.deepEqual(written, ['build comparison failed: no temp folder\n']);
  assert.equal(await runClassicChecks(onePackage, { ...options, compareEmit: async () => ({ text: '' }) }), 1);
});

// The two "compilers" here write the files they are told to, so the comparison itself is what is tested.
function fakeCompiler(outputs) {
  return async (args, { env }) => {
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const dir = args[args.indexOf('--outDir') + 1];
    const mine = outputs[env.MERIDIAN_TSC === 'classic' ? 'classic' : 'native'];
    if (typeof mine === 'number') return mine;
    mkdirSync(dir, { recursive: true });
    for (const [name, text] of Object.entries(mine)) writeFileSync(path.join(dir, name), text);
    return 0;
  };
}

test('the build comparison passes on the same JavaScript and ignores source maps', async () => {
  const result = await compareBridgeEmit({
    env: {},
    compile: fakeCompiler({ native: { 'a.js': 'x', 'a.js.map': '{}' }, classic: { 'a.js': 'x', 'a.js.map': '{"sourceRoot":""}' } }),
  });
  assert.deepEqual(result, { code: 0, text: '', files: ['a.js', 'a.js.map'] });
});

test('a shell override to classic cannot hide a difference in native output', async () => {
  const result = await compareBridgeEmit({
    env: Object.freeze({ MERIDIAN_TSC: 'classic' }),
    compile: fakeCompiler({ native: { 'a.js': 'x' }, classic: { 'a.js': 'y' } }),
  });
  assert.equal(result.code, 1);
  assert.match(result.text, /differently in 1 file\(s\):\n  a\.js\n$/);
});

test('the build comparison fails on one differing byte, a missing file, an extra file, a failed build and an empty build', async () => {
  const cases = [
    [{ native: { 'a.js': 'x ' }, classic: { 'a.js': 'x' } }, /differently in 1 file\(s\):\n  a\.js\n$/],
    [{ native: { 'a.js': 'x' }, classic: { 'a.js': 'x', 'b.js': 'y' } }, /b\.js \(written only by the classic compiler\)/],
    [{ native: { 'a.js': 'x', 'c.js': 'z' }, classic: { 'a.js': 'x' } }, /c\.js \(written only by the native compiler\)/],
    [{ native: 2, classic: { 'a.js': 'x' } }, /the native compiler could not build the Bridge/],
    [{ native: {}, classic: {} }, /nothing was built/],
  ];
  for (const [outputs, message] of cases) {
    const result = await compareBridgeEmit({ env: {}, compile: fakeCompiler(outputs) });
    assert.notEqual(result.code, 0);
    assert.match(result.text, message);
  }
});

test('the build comparison fails instead of comparing classic with itself when the native compiler cannot run', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'meridian-gate-classic-'));
  try {
    const classicJs = path.join(dir, 'classic.js');
    writeFileSync(
      classicJs,
      [
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        "const out = process.argv[process.argv.indexOf('--outDir') + 1];",
        "fs.mkdirSync(out, { recursive: true });",
        "fs.writeFileSync(path.join(out, 'a.js'), 'same');",
      ].join('\n'),
    );
    const result = await compareBridgeEmit({
      env: {},
      compile: (args, opts) =>
        runTsc(args, {
          ...opts,
          find: async () => ({ reason: 'native binary missing' }),
          findClassic: () => ({ js: classicJs }),
        }),
    });
    assert.notEqual(result.code, 0);
    assert.match(result.text, /native binary missing/);
    assert.match(result.text, /native compiler could not build the Bridge/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('split gate keeps Windows groups and local checks on this PC and sends UI and Bridge elsewhere', () => {
  const plan = selectSplitSteps({ runtimeChanged: false, platform: 'win32' });
  assert.deepEqual(names(plan.local), [
    'typecheck',
    'classic-compiler',
    'test-capacity',
    'ui-windows',
    'bridge-windows',
    'private-terms',
  ]);
  assert.deepEqual(names(plan.remote), ['ui', 'bridge']);
  assert.deepEqual(plan.local.find((s) => s.name === 'ui-windows').args, ['--filter', '@meridian/ui', 'exec', 'vitest', 'run', '--project', 'windows']);
  assert.deepEqual(plan.local.find((s) => s.name === 'bridge-windows').args, ['--filter', '@meridian/bridge', 'exec', 'vitest', 'run', '--project', 'windows']);
  assert.deepEqual(plan.remote.find((s) => s.name === 'ui').args, ['--filter', '@meridian/ui', 'exec', 'vitest', 'run', '--project', 'ui']);
  assert.deepEqual(plan.remote.find((s) => s.name === 'bridge').args, ['--filter', '@meridian/bridge', 'exec', 'vitest', 'run', '--project', 'bridge', '--project', 'slow']);
  assert.deepEqual(plan.remote.find((s) => s.name === 'bridge').env, { MERIDIAN_GATE_WORKERS: '2' });

  const withRust = selectSplitSteps({ runtimeChanged: true, platform: 'win32' });
  assert.deepEqual(names(withRust.local).slice(-2), ['cargo-test', 'cargo-clippy']);
});

test('split gate runs local and remote side by side without interleaving output', async () => {
  const events = [];
  const written = [];
  const logs = [];
  let releaseLocal;
  let releaseBridge;
  const localGate = new Promise((r) => (releaseLocal = r));
  const bridgeGate = new Promise((r) => (releaseBridge = r));

  const code = await runSplitGate({
    remoteSteps: [{ name: 'ui' }, { name: 'bridge' }],
    runLocalPart: async () => {
      events.push('local-start');
      await new Promise((r) => setTimeout(r, 20));
      written.push('local-output\n');
      releaseLocal();
      events.push('local-end');
      return 0;
    },
    runRemoteStep: async (step, { onOutput }) => {
      events.push(`${step.name}-start`);
      onOutput(`Running on tester@build-box\n${step.name}-line-1\n`);
      if (step.name === 'bridge') {
        await localGate;
        await new Promise((r) => setTimeout(r, 20));
        onOutput('bridge-live-line-2\n');
        releaseBridge();
      }
      await (step.name === 'bridge' ? bridgeGate : Promise.resolve());
      events.push(`${step.name}-end`);
      return 0;
    },
    write: (text) => written.push(text),
    log: (line) => logs.push(line),
  });

  assert.equal(code, 0);
  // Both sides started before local finished.
  assert.ok(events.indexOf('ui-start') < events.indexOf('local-end'));
  assert.ok(events.indexOf('bridge-start') < events.indexOf('local-end'));
  // Local output printed before any remote output; remote steps printed cleanly in order.
  assert.deepEqual(written, [
    'local-output\n',
    'Running on tester@build-box\nui-line-1\n',
    'Running on tester@build-box\nbridge-line-1\n',
    'bridge-live-line-2\n',
  ]);
  assert.equal(logs.length, 2);
  assert.match(logs[0], /^pass  ui  /);
  assert.match(logs[1], /^pass  bridge  /);
});

test('split gate fails and aborts the other side when either local or remote fails', async () => {
  // Remote fails first -> aborts local, flushes failing remote output and returns remote exit code.
  {
    let localAborted = false;
    const written = [];
    const logs = [];
    const code = await runSplitGate({
      remoteSteps: [{ name: 'ui' }, { name: 'bridge' }],
      runLocalPart: (signal) => new Promise((resolve) => {
        signal.addEventListener('abort', () => { localAborted = true; resolve(1); }, { once: true });
      }),
      runRemoteStep: async (step, { onOutput, signal }) => {
        if (step.name === 'ui') {
          onOutput('FAIL ui test\n');
          return 7;
        }
        return new Promise((resolve) => {
          signal.addEventListener('abort', () => resolve(1), { once: true });
        });
      },
      write: (text) => written.push(text),
      log: (line) => logs.push(line),
    });
    assert.equal(code, 7);
    assert.equal(localAborted, true);
    assert.deepEqual(written, ['FAIL ui test\n']);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /^fail  ui  /);
  }

  // Local fails first -> aborts remote, waits for cleanup, returns local exit code.
  {
    const remoteAborted = [];
    const written = [];
    const logs = [];
    const code = await runSplitGate({
      remoteSteps: [{ name: 'ui' }, { name: 'bridge' }],
      runLocalPart: async () => 5,
      runRemoteStep: (step, { onOutput, signal }) => new Promise((resolve) => {
        onOutput(`partial ${step.name}\n`);
        signal.addEventListener('abort', () => { remoteAborted.push(step.name); resolve(1); }, { once: true });
      }),
      write: (text) => written.push(text),
      log: (line) => logs.push(line),
    });
    assert.equal(code, 5);
    assert.deepEqual(remoteAborted.sort(), ['bridge', 'ui']);
    assert.deepEqual(written, []);
    assert.deepEqual(logs, []);
  }
});

test('split gate runs unreachable remote fallbacks sequentially after the local part, holding one local slot at a time', async () => {
  const events = [];
  const written = [];
  const logs = [];
  let fallbackOrder = [];

  const code = await runSplitGate({
    remoteSteps: [{ name: 'ui' }, { name: 'bridge' }],
    runLocalPart: async () => {
      events.push('local-start');
      await new Promise((r) => setTimeout(r, 30));
      events.push('local-end');
      return 0;
    },
    runRemoteStep: async (step, { onOutput, onFallback }) => {
      events.push(`${step.name}-remote-try`);
      onOutput(`Cannot reach tester@build-box; running here instead.\n`);
      onFallback();
      return 0;
    },
    runFallbackSteps: async (steps) => {
      events.push('fallback-start');
      fallbackOrder = steps.map((s) => s.name);
      return 0;
    },
    write: (text) => written.push(text),
    log: (line) => logs.push(line),
  });

  assert.equal(code, 0);
  assert.deepEqual(fallbackOrder, ['ui', 'bridge']);
  assert.ok(events.indexOf('local-end') < events.indexOf('fallback-start'), 'Fallbacks must run after the local slot is released');
  assert.equal(logs.length, 0, 'Fallback steps are timed by runFallbackSteps, not falsely logged as remote passes');
  assert.equal(written.filter((t) => t.includes('Cannot reach tester@build-box')).length, 2);

  // If the local part fails, unreachable fallbacks must not run at all.
  let fallbackCalledOnLocalFail = false;
  const failCode = await runSplitGate({
    remoteSteps: [{ name: 'ui' }, { name: 'bridge' }],
    runLocalPart: async () => 4,
    runRemoteStep: async (_step, { onFallback }) => {
      onFallback();
      return 0;
    },
    runFallbackSteps: async () => {
      fallbackCalledOnLocalFail = true;
      return 0;
    },
    write: () => {},
    log: () => {},
  });
  assert.equal(failCode, 4);
  assert.equal(fallbackCalledOnLocalFail, false);
});
