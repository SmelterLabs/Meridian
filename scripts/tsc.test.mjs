import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { findClassicTsc, findNativeTsc, runTsc } from './tsc.mjs';

// Stand-ins for the two compilers: Node itself plays the native one (the arguments are a script to run),
// and a small file that prints its name and exits with a chosen code plays the classic one.
function scratch(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'meridian-tsc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function classicStub(t, code) {
  const js = path.join(scratch(t), 'classic.js');
  writeFileSync(js, `console.log('classic ran'); process.exit(${code});`);
  return () => ({ js });
}

async function run(args, options) {
  let text = '';
  const code = await runTsc(args, { env: {}, out: (chunk) => (text += chunk), ...options });
  return { code, text };
}

const nativeIsNode = async () => ({ exe: process.execPath });

test('a clean native run is the result, and the classic compiler is not started', async (t) => {
  const result = await run(['-e', 'process.exit(0)'], { find: nativeIsNode, findClassic: classicStub(t, 5) });
  assert.deepEqual(result, { code: 0, text: '' });
});

test('errors the native compiler reports fail the run without a second opinion', async (t) => {
  const result = await run(['-e', 'console.log("a.ts(1,1): error TS2322: wrong"); process.exit(2)'], {
    find: nativeIsNode,
    findClassic: classicStub(t, 0),
  });
  assert.equal(result.code, 2);
  assert.equal(result.text, 'a.ts(1,1): error TS2322: wrong\n');
});

test('pretty diagnostics retain their colours and fail without a classic retry', async (t) => {
  const diagnostic = '\x1b[91merror\x1b[0m\x1b[90m TS2322: \x1b[0mwrong';
  const result = await run(['-e', `console.log(${JSON.stringify(diagnostic)}); process.exit(2)`], {
    find: nativeIsNode,
    findClassic: classicStub(t, 0),
  });
  assert.deepEqual(result, { code: 2, text: diagnostic + '\n' });
});

test('a native compiler that is not installed is said so, and the classic compiler decides', async (t) => {
  for (const classicCode of [0, 2]) {
    const result = await run(['--noEmit'], {
      find: async () => ({ reason: 'Unable to resolve the platform package' }),
      findClassic: classicStub(t, classicCode),
    });
    assert.equal(result.code, classicCode);
    assert.match(result.text, /^tsc: the native TypeScript compiler did not run: Unable to resolve the platform package\. Running the classic compiler\.\nclassic ran\n$/);
  }
});

test('a native compiler that cannot be started falls back to the classic compiler', async (t) => {
  const result = await run(['--noEmit'], {
    find: async () => ({ exe: path.join(scratch(t), 'no-such-compiler.exe') }),
    findClassic: classicStub(t, 2),
  });
  assert.equal(result.code, 2);
  assert.match(result.text, /did not run: it could not be started/);
  assert.match(result.text, /classic ran/);
});

test('a native compiler that fails without naming an error falls back to the classic compiler', async (t) => {
  for (const script of ['process.exit(2)', 'console.error("panic: runtime error"); process.exit(2)', 'process.kill(process.pid)']) {
    const result = await run(['-e', script], { find: nativeIsNode, findClassic: classicStub(t, 0) });
    assert.equal(result.code, 0, script);
    assert.match(result.text, /did not run: it stopped with .* and reported no error\. Running the classic compiler\.\nclassic ran\n$/);
  }
});

test('with neither compiler the run fails and says what to do', async () => {
  const result = await run(['--noEmit'], {
    find: async () => ({ reason: 'not installed' }),
    findClassic: () => ({ reason: "Cannot find module 'typescript/lib/tsc.js'" }),
  });
  assert.equal(result.code, 1);
  assert.match(result.text, /no TypeScript compiler could be run: Cannot find module .*pnpm install --frozen-lockfile/);
});

test('MERIDIAN_TSC=classic runs the classic compiler and does not look for the native one', async (t) => {
  const result = await run(['--noEmit'], {
    env: { MERIDIAN_TSC: 'classic' },
    find: async () => assert.fail('the native compiler must not be looked for'),
    findClassic: classicStub(t, 0),
  });
  assert.deepEqual(result, { code: 0, text: 'classic ran\n' });
});

test('MERIDIAN_TSC=native fails and does not fall back to the classic compiler when native cannot run', async (t) => {
  const classicMustNotRun = () => assert.fail('classic compiler must not run when MERIDIAN_TSC=native');
  const missing = await run(['--noEmit'], {
    env: { MERIDIAN_TSC: 'native' },
    find: async () => ({ reason: 'Unable to resolve the platform package' }),
    findClassic: classicMustNotRun,
  });
  assert.equal(missing.code, 1);
  assert.match(missing.text, /native TypeScript compiler did not run: Unable to resolve the platform package/);
  assert.doesNotMatch(missing.text, /Running the classic compiler/);

  const crashed = await run(['-e', 'process.exit(2)'], {
    env: { MERIDIAN_TSC: 'native' },
    find: nativeIsNode,
    findClassic: classicMustNotRun,
  });
  assert.equal(crashed.code, 1);
  assert.match(crashed.text, /native TypeScript compiler did not run/);
});

test('both compilers are found in an installed checkout, each in its own package', async () => {
  const native = await findNativeTsc();
  assert.ok(native.exe, native.reason);
  assert.match(native.exe.replaceAll('\\', '/'), /@typescript\/typescript-[a-z0-9]+-[a-z0-9]+\/lib\/tsc(\.exe)?$/);
  for (const dir of ['apps/bridge', 'apps/ui']) {
    const classic = findClassicTsc(path.resolve(import.meta.dirname, '..', dir));
    assert.ok(classic.js, classic.reason);
    assert.match(classic.js.replaceAll('\\', '/'), /\/typescript\/lib\/tsc\.js$/);
  }
});
