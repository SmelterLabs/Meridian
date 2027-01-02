// Builds the Bridge with the native compiler and with the classic one, into two temporary folders, and
// compares what they wrote. The full gate uses it so that every merged change is known to build to the same
// JavaScript from both; the parity test uses it and goes on to compare the source maps.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runTsc } from './tsc.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function filesUnder(dir, base = dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(full, base) : [path.relative(base, full).replaceAll('\\', '/')];
  });
}

/**
 * Resolves with `{ code, text, files }`: `code` 0 when both builds succeeded and every file other than a
 * source map is the same byte for byte, `text` what to print, `files` the names the classic build wrote.
 * `inspect({ native, classic, files })` is called with the two folders before they are removed.
 */
export async function compareBridgeEmit({ compile = runTsc, inspect, env = process.env } = {}) {
  const out = mkdtempSync(path.join(tmpdir(), 'meridian-emit-parity-'));
  try {
    const cwd = path.join(repoRoot, 'apps/bridge');
    const build = async (which) => {
      let text = '';
      const dir = path.join(out, which);
      const code = await compile(['-p', 'tsconfig.build.json', '--outDir', dir], {
        cwd,
        out: (chunk) => (text += chunk),
        // A shell override must never select the same compiler for both sides of the comparison.
        env: { ...env, MERIDIAN_TSC: which },
      });
      return { which, dir, code: typeof code === 'number' ? code : 1, text };
    };
    const builds = await Promise.all([build('native'), build('classic')]);
    let text = builds.map((one) => one.text).join('');
    const failed = builds.filter((one) => one.code !== 0);
    if (failed.length > 0) {
      for (const one of failed) text += `build comparison: the ${one.which} compiler could not build the Bridge\n`;
      return { code: failed[0].code, text, files: [] };
    }
    const [native, classic] = builds;
    if (/the native TypeScript compiler did not run/i.test(native.text)) {
      text += 'build comparison: the native compiler did not produce the native build\n';
      return { code: 1, text, files: [] };
    }
    const files = filesUnder(classic.dir).sort();
    const nativeFiles = new Set(filesUnder(native.dir));
    const differing = [];
    for (const name of files) {
      if (!nativeFiles.delete(name)) differing.push(`${name} (written only by the classic compiler)`);
      else if (!name.endsWith('.map') && !readFileSync(path.join(native.dir, name)).equals(readFileSync(path.join(classic.dir, name)))) differing.push(name);
    }
    for (const name of nativeFiles) differing.push(`${name} (written only by the native compiler)`);
    if (files.length === 0) differing.push('nothing was built');
    if (differing.length > 0) {
      text += `build comparison: the native and classic compilers built the Bridge differently in ${differing.length} file(s):\n`;
      text += differing.slice(0, 20).map((name) => `  ${name}\n`).join('');
      return { code: 1, text, files };
    }
    if (inspect) await inspect({ native: native.dir, classic: classic.dir, files });
    return { code: 0, text, files };
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}
