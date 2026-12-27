// Holds the native compiler to the classic one: the same verdict on the real code, the same errors on
// planted mistakes of each kind the two packages' settings catch, and the same Bridge build output.
// It runs the classic compiler several times, so it takes a minute or so and is run by hand:
//
//   node --test scripts/tsc-parity.test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compareBridgeEmit } from './emit-parity.mjs';
import { findClassicTsc, findNativeTsc, runTsc } from './tsc.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const slash = (file) => file.replaceAll('\\', '/');

async function compile(which, args, packageDir, cwd = packageDir) {
  let text = '';
  const code = await runTsc(args, {
    cwd,
    findClassic: () => findClassicTsc(packageDir),
    out: (chunk) => (text += chunk),
    env: which === 'classic' ? { MERIDIAN_TSC: 'classic' } : {},
  });
  assert.doesNotMatch(text, /did not run/, 'the native compiler must be the one that ran');
  return { code, text };
}

// "file(line,col): error TS1234: message" lines, as `file(line,col) TS1234`, sorted.
function errors(text) {
  return [...text.matchAll(/^(.+?)\((\d+),(\d+)\): error (TS\d+): /gm)]
    .map((m) => `${slash(m[1])}(${m[2]},${m[3]}) ${m[4]}`)
    .sort();
}

async function both(args, packageDir, cwd = packageDir) {
  const [native, classic] = await Promise.all([compile('native', args, packageDir, cwd), compile('classic', args, packageDir, cwd)]);
  return { native, classic };
}

function scratch(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'meridian-tsc-parity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the native compiler is installed', async () => {
  const native = await findNativeTsc();
  assert.ok(native.exe, native.reason);
});

for (const pkg of [
  { dir: 'apps/bridge', args: ['-p', 'tsconfig.json', '--noEmit'] },
  { dir: 'apps/ui', args: ['--noEmit'] },
]) {
  test(`both compilers pass ${pkg.dir} with nothing to report`, async () => {
    const { native, classic } = await both(pkg.args, path.join(repoRoot, pkg.dir));
    assert.equal(classic.code, 0, classic.text);
    assert.equal(native.code, 0, native.text);
    assert.equal(native.text, classic.text);
  });
}

// One mistake per file, so a file an error is missing from is easy to name. Each list is a kind of mistake
// and the error it must raise under that package's settings; `null` means the settings allow it.
const planted = {
  'wrong-type.ts': 'export const count: number = "three";\n',
  'unused-local.ts': 'export function f(): number {\n  const unused = 1;\n  return 2;\n}\n',
  'unused-parameter.ts': 'export function f(a: number, b: number): number {\n  return a;\n}\n',
  'missing-property.ts': 'const point = { x: 1 };\nexport const y = point.y;\n',
  'missing-required.ts': 'interface Point { x: number; y: number }\nexport const p: Point = { x: 1 };\n',
  'implicit-any.ts': 'export function f(value) {\n  return value;\n}\n',
  'bad-import.ts': 'import { nothing } from "./no-such-file.js";\nexport const n = nothing;\n',
  'null-check.ts': 'export function f(s: string | null): number {\n  return s.length;\n}\n',
  'unchecked-index.ts': 'export function f(list: string[]): number {\n  return list[0].length;\n}\n',
  'exact-optional.ts': 'interface Options { name?: string }\nexport const o: Options = { name: undefined };\n',
  'fallthrough.ts':
    'export function f(n: number): number {\n  let r = 0;\n  switch (n) {\n    case 1:\n      r = 1;\n    case 2:\n      r = 2;\n  }\n  return r;\n}\n',
  'extensionless-import.ts': 'import { count } from "./helper";\nexport const c = count;\n',
  'type-reexport.ts': 'import { Shape } from "./helper.js";\nexport { Shape };\n',
  'helper.ts': 'export const count = 1;\nexport interface Shape { side: number }\n',
};

const expected = {
  'apps/bridge': {
    'wrong-type.ts': 'TS2322',
    'unused-local.ts': null,
    'unused-parameter.ts': null,
    'missing-property.ts': 'TS2339',
    'missing-required.ts': 'TS2741',
    'implicit-any.ts': 'TS7006',
    'bad-import.ts': 'TS2307',
    'null-check.ts': 'TS18047',
    'unchecked-index.ts': 'TS2532',
    'exact-optional.ts': 'TS2375',
    'fallthrough.ts': null,
    'extensionless-import.ts': 'TS2835',
    'type-reexport.ts': null,
  },
  'apps/ui': {
    'wrong-type.ts': 'TS2322',
    'unused-local.ts': 'TS6133',
    'unused-parameter.ts': 'TS6133',
    'missing-property.ts': 'TS2339',
    'missing-required.ts': 'TS2741',
    'implicit-any.ts': 'TS7006',
    'bad-import.ts': 'TS2307',
    'null-check.ts': 'TS18047',
    'unchecked-index.ts': null,
    'exact-optional.ts': null,
    'fallthrough.ts': 'TS7029',
    'extensionless-import.ts': null,
    'type-reexport.ts': 'TS1205',
  },
};

for (const dir of Object.keys(expected)) {
  test(`both compilers report the same planted errors under the settings of ${dir}`, async (t) => {
    const project = scratch(t);
    for (const [name, source] of Object.entries(planted)) writeFileSync(path.join(project, name), source);
    writeFileSync(path.join(project, 'package.json'), '{"type":"module"}');
    // The package's own settings, pointed at the planted files and at the package's installed types.
    writeFileSync(
      path.join(project, 'tsconfig.json'),
      JSON.stringify({
        extends: slash(path.join(repoRoot, dir, 'tsconfig.json')),
        compilerOptions: { rootDir: '.', typeRoots: [slash(path.join(repoRoot, dir, 'node_modules/@types'))] },
        include: ['*.ts'],
        references: [],
      }),
    );
    // Catch accidental resolution from the scratch project even if the machine's other compiler agrees.
    const decoy = path.join(project, 'node_modules/typescript/lib');
    mkdirSync(decoy, { recursive: true });
    writeFileSync(path.join(decoy, 'tsc.js'), 'throw new Error("Resolved TypeScript from the scratch project");');
    const { native, classic } = await both(['-p', 'tsconfig.json', '--noEmit'], path.join(repoRoot, dir), project);
    assert.notEqual(classic.code, 0);
    assert.ok(errors(classic.text).length > 0, classic.text);
    assert.equal(native.code, classic.code);
    assert.deepEqual(errors(native.text), errors(classic.text));
    for (const [name, code] of Object.entries(expected[dir])) {
      const found = errors(native.text).filter((line) => line.startsWith(`${name}(`));
      if (code) assert.ok(found.some((line) => line.endsWith(code)), `${name} must raise ${code}, got ${found.join(', ') || 'nothing'}`);
      else assert.deepEqual(found, [], `${name} is allowed by the settings of ${dir}`);
    }
  });
}

// A source map's "mappings" as, per generated line, [generated column, source line, source column] entries.
function decodeMappings(mappings) {
  const digits = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const state = [0, 0, 0, 0, 0];
  return mappings.split(';').map((line) => {
    state[0] = 0;
    const entries = [];
    for (const segment of line.split(',')) {
      if (!segment) continue;
      let value = 0;
      let shift = 0;
      let field = 0;
      for (const char of segment) {
        const digit = digits.indexOf(char);
        value |= (digit & 31) << shift;
        if (digit & 32) {
          shift += 5;
        } else {
          state[field] += value & 1 ? -(value >> 1) : value >> 1;
          field += 1;
          value = 0;
          shift = 0;
        }
      }
      entries.push([state[0], state[2], state[3]]);
    }
    return entries;
  });
}

function sourceLineAt(entries, column) {
  let found = null;
  for (const entry of entries) {
    if (entry[0] > column) break;
    found = entry;
  }
  return found ? found[1] : null;
}

test('the Bridge build is the same from both compilers', async () => {
  let compared = 0;
  const result = await compareBridgeEmit({ inspect: ({ native, classic, files }) => {
    assert.ok(files.filter((name) => name.endsWith('.js')).length > 100);
    for (const name of files.filter((file) => file.endsWith('.map'))) {
      compared += 1;
      const a = readFileSync(path.join(native, name));
      const b = readFileSync(path.join(classic, name));
      // Source maps: the same files and names; the classic compiler also writes an empty "sourceRoot", which
      // means the same as none. The mappings differ in which column of a line a few constructs point to, so
      // they are compared on what a stack trace shows: every character of the built file must point to the
      // same source line. The one exception is the `this.x = x;` line written for a constructor parameter
      // property, which only the classic compiler maps; that line cannot throw.
      const nativeMap = JSON.parse(a.toString());
      const classicMap = JSON.parse(b.toString());
      assert.equal(classicMap.sourceRoot, '');
      for (const key of ['version', 'file', 'sources', 'names']) assert.deepEqual(nativeMap[key], classicMap[key], `${name}: ${key}`);
      const nativeLines = decodeMappings(nativeMap.mappings);
      const classicLines = decodeMappings(classicMap.mappings);
      assert.equal(nativeLines.length, classicLines.length, name);
      const built = readFileSync(path.join(native, name.slice(0, -4)), 'utf8').split('\n');
      for (let line = 0; line < classicLines.length; line += 1) {
        for (let column = 0; column < (built[line] ?? '').length; column += 1) {
          const fromNative = sourceLineAt(nativeLines[line], column);
          const fromClassic = sourceLineAt(classicLines[line], column);
          if (fromNative === fromClassic) continue;
          assert.ok(
            fromNative === null && /^\s*this\.(\w+) = \1;\s*$/.test(built[line]),
            `${name.slice(0, -4)}:${line + 1}:${column} points to source line ${fromNative} natively and ${fromClassic} classically`,
          );
        }
      }
    }
  } });
  // The JavaScript that runs is the same, byte for byte: the comparison the full gate makes.
  assert.equal(result.code, 0, result.text);
  assert.doesNotMatch(result.text, /did not run/);
  assert.ok(compared > 100);
});

test('a stack trace from natively built code names the TypeScript line', async (t) => {
  const project = scratch(t);
  writeFileSync(path.join(project, 'package.json'), '{"type":"module"}');
  writeFileSync(path.join(project, 'thrower.ts'), 'export function fail(): never {\n\n\n  throw new Error("planted");\n}\nfail();\n');
  writeFileSync(
    path.join(project, 'tsconfig.json'),
    JSON.stringify({
      extends: slash(path.join(repoRoot, 'apps/bridge/tsconfig.build.json')),
      compilerOptions: { rootDir: '.', outDir: 'dist', types: [] },
      include: ['*.ts'],
      exclude: [],
    }),
  );
  const built = await compile('native', ['-p', 'tsconfig.json'], path.join(repoRoot, 'apps/bridge'), project);
  assert.equal(built.code, 0, built.text);
  let stack = '';
  try {
    execFileSync(process.execPath, ['--enable-source-maps', path.join(project, 'dist', 'thrower.js')], { stdio: 'pipe', windowsHide: true });
  } catch (error) {
    stack = String(error.stderr);
  }
  assert.match(stack, /thrower\.ts:4:9/);
});
