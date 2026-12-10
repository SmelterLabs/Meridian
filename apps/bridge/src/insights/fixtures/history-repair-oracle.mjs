/** PM-only preservation oracle. No writes or implicit live-data discovery. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const hash = (text) => crypto.createHash('sha256').update(text).digest('hex');
const canonical = (value) => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value)
    .sort(([a], [b]) => a.localeCompare(b)).map(([key, entry]) => [key, canonical(entry)])) : value;
const semantic = (row) => JSON.stringify(canonical(Object.fromEntries(Object.entries(row)
  .filter(([key]) => key !== 'projectKey' && key !== 'seatId'))));
const lines = (text) => text.split(/\r?\n/).filter((line) => line.trim().length > 0);
const parse = (line) => { try { const row = JSON.parse(line); return row && typeof row === 'object' && !Array.isArray(row) ? row : null; } catch { return null; } };

function trustedMatch(cwd, worktrees) {
  if (typeof cwd !== 'string' || !cwd) return null;
  const api = /^[A-Za-z]:[\\/]/.test(cwd) || cwd.startsWith('\\\\') ? path.win32 : path;
  if (!api.isAbsolute(cwd)) return null;
  const normalize = (value) => {
    const result = api.normalize(value).replace(/[\\/]+$/, '');
    return api === path.win32 || process.platform === 'darwin' ? result.toLowerCase() : result;
  };
  const value = normalize(cwd);
  const matches = worktrees.filter((row) => typeof row.folder === 'string' && api.isAbsolute(row.folder))
    .map((row) => ({ row, key: normalize(row.folder) }))
    .filter(({ key }) => value === key || value.startsWith(`${key}${api.sep}`))
    .sort((a, b) => b.key.length - a.key.length);
  if (matches.length > 1 && matches[0].key === matches[1].key
      && (matches[0].row.projectKey !== matches[1].row.projectKey || matches[0].row.seatId !== matches[1].row.seatId)) return null;
  return matches[0]?.row ?? null;
}

export function verifyHistoricalRepair({ before, after, worktrees, checkpointBefore, checkpointAfter }) {
  const original = lines(before);
  const candidate = lines(after);
  const errors = [];
  let enriched = 0;
  let unmappable = 0;
  let invalidPreserved = 0;
  if (original.length !== candidate.length) errors.push('row_count_changed');
  for (let index = 0; index < original.length; index++) {
    const a = parse(original[index]);
    const b = candidate[index] === undefined ? null : parse(candidate[index]);
    if (!a || typeof a.eventId !== 'string') {
      if (original[index] !== candidate[index]) errors.push(`invalid_row_changed:${index}`);
      else invalidPreserved++;
      continue;
    }
    if (!b || semantic(a) !== semantic(b)) { errors.push(`immutable_fact_changed:${index}`); continue; }
    const match = trustedMatch(a.cwd, worktrees);
    let changed = false;
    let hasUnknown = false;
    for (const key of ['projectKey', 'seatId']) {
      if (a[key] === b[key]) { if (a[key] === null) hasUnknown = true; continue; }
      changed = true;
      if (a[key] !== null) { errors.push(`known_attribution_changed:${index}`); continue; }
      if (!match || b[key] !== match[key]) errors.push(`unsupported_attribution:${index}`);
    }
    if (changed && match) {
      if (b.projectKey !== match.projectKey || b.seatId !== match.seatId) errors.push(`inconsistent_pair:${index}`);
      enriched++;
    } else if (hasUnknown && !match) unmappable++;
  }
  if ((checkpointBefore !== undefined || checkpointAfter !== undefined) && checkpointBefore !== checkpointAfter) {
    errors.push('checkpoint_changed_by_attribution_only_repair');
  }
  return { ok: errors.length === 0, errors, originalRows: original.length, candidateRows: candidate.length,
    enriched, unmappable, invalidPreserved, beforeSha256: hash(before), afterSha256: hash(after) };
}

function selfTest() {
  const worktrees = [
    { projectKey: 'meridian', seatId: 'w1', folder: 'C:\\Projects\\Meridian\\w1' },
    { projectKey: 'meridian', seatId: 'nested', folder: 'C:\\Projects\\Meridian\\w1\\nested' },
  ];
  const row = (eventId, cwd, extra = {}) => ({ eventId, cwd, projectKey: null, seatId: null,
    tokens: { input: 7, output: 3, total: 10 }, sourceFile: 'fixture-only', sourceOffset: 0, ...extra });
  const rows = [row('a', 'C:\\Projects\\Meridian\\w1\\nested\\src'),
    row('b', 'C:\\Projects\\Meridian-legacy\\w1'),
    row('c', 'C:\\Projects\\Meridian\\w1', { projectKey: 'old-project', seatId: 'old-seat' })];
  const pack = (value) => `${value.map((entry) => typeof entry === 'string' ? entry : JSON.stringify(entry)).join('\n')}\n`;
  const before = pack([...rows, '{torn']);
  const afterRows = [{ ...rows[0], projectKey: 'meridian', seatId: 'nested' }, rows[1], rows[2], '{torn'];
  const after = pack(afterRows);
  const run = (candidate, extra = {}) => verifyHistoricalRepair({ before, after: candidate, worktrees, ...extra });
  assert.equal(run(after).ok, true);
  assert.equal(run(after).unmappable, 1);
  assert.equal(run(after).invalidPreserved, 1);
  assert.equal(run(pack(afterRows.slice(1))).ok, false);
  assert.equal(run(pack([{ ...afterRows[0], tokens: { total: 999 } }, ...afterRows.slice(1)])).ok, false);
  assert.equal(run(pack([...afterRows.slice(0, 2), { ...rows[2], projectKey: 'meridian', seatId: 'w1' }, '{torn'])).ok, false);
  assert.equal(run(pack([{ ...afterRows[0], eventId: 'changed' }, ...afterRows.slice(1)])).ok, false);
  assert.equal(run(pack(afterRows.slice(0, 3))).ok, false);
  assert.equal(run(after, { checkpointBefore: 'original', checkpointAfter: 'reset' }).ok, false);
  assert.equal(run(pack([{ ...afterRows[0], seatId: 'w1' }, ...afterRows.slice(1)])).ok, false);
  assert.equal(verifyHistoricalRepair({ before: after, after, worktrees }).ok, true);
  return { selfTestPassed: true, checks: 11, sourceDataRead: false };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes('--self-test')) {
    process.stdout.write(`${JSON.stringify(selfTest(), null, 2)}\n`);
  } else {
    const value = (key) => args[args.indexOf(key) + 1];
    for (const key of ['--before', '--after', '--registry']) assert(args.includes(key) && value(key), `${key} is required`);
    // Explicit file inputs only. No appData/default discovery; public output is counts/hashes.
    const before = fs.readFileSync(path.resolve(value('--before')), 'utf8');
    const after = fs.readFileSync(path.resolve(value('--after')), 'utf8');
    const worktrees = JSON.parse(fs.readFileSync(path.resolve(value('--registry')), 'utf8'));
    assert(Array.isArray(worktrees), 'registry must be a trusted flat worktree array');
    const report = verifyHistoricalRepair({ before, after, worktrees });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (!report.ok) process.exitCode = 1;
  }
}
