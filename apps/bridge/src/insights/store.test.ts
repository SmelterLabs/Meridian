import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadPerformanceRecords, resolveSafePath, validatePerformanceRecords } from './store.js';

describe('PM Model Performance Store', () => {
  const fixturesDir = path.resolve(__dirname, 'fixtures');
  const projectRoot = path.resolve(__dirname, '../../../..');

  // The maintainer's own record is not in the repository: checked where it exists, skipped elsewhere.
  const canonicalFile = process.env['MERIDIAN_MODEL_PERFORMANCE_JSONL'] || path.join(projectRoot, 'docs', 'model-performance.jsonl');
  const canonicalRoot = path.dirname(path.dirname(canonicalFile));

  it.skipIf(!fs.existsSync(canonicalFile))('loads real dataset without malformed rows', () => {
    const res = loadPerformanceRecords(canonicalFile, { projectRoot: canonicalRoot });
    expect(res.records.length).toBeGreaterThan(0);
    expect(res.malformedRows.length).toBe(0);
    expect(res.errors.length).toBe(0);
    expect(res.resolvedRecords.length).toBeGreaterThan(0);
  });

  it.skipIf(!fs.existsSync(canonicalFile))('validates real dataset cleanly with validatePerformanceRecords', () => {
    const val = validatePerformanceRecords(canonicalFile, { projectRoot: canonicalRoot });
    expect(val.valid).toBe(true);
    expect(val.errors.length).toBe(0);
    expect(val.totalRecords).toBeGreaterThan(0);
  });

  it('loads valid fixture and resolves supersession', () => {
    const res = loadPerformanceRecords(path.join(fixturesDir, 'valid.jsonl'), { projectRoot });
    expect(res.records.length).toBe(3);
    expect(res.malformedRows.length).toBe(0);
    expect(res.resolvedRecords.length).toBe(2);
    const activeIds = res.resolvedRecords.map((r) => r.recordId);
    expect(activeIds).toEqual([
      '00000000-0000-0000-0000-000000000001',
      '00000000-0000-0000-0000-000000000003',
    ]);
  });

  it('reports duplicate ID in duplicate-id.jsonl', () => {
    const res = loadPerformanceRecords(path.join(fixturesDir, 'duplicate-id.jsonl'), { projectRoot });
    expect(res.records.length).toBe(1);
    expect(res.malformedRows.length).toBe(1);
    expect(res.malformedRows[0]!.error).toMatch(/Duplicate recordId/);
    expect(res.malformedRows[0]!.lineNumber).toBe(2);
  });

  it('reports torn tail in torn-tail.jsonl', () => {
    const res = loadPerformanceRecords(path.join(fixturesDir, 'torn-tail.jsonl'), { projectRoot });
    expect(res.records.length).toBe(1);
    expect(res.malformedRows.length).toBe(1);
    expect(res.malformedRows[0]!.tornTail).toBe(true);
    expect(res.malformedRows[0]!.lineNumber).toBe(2);
  });

  it('resolves chain supersession in chain-supersession.jsonl', () => {
    const res = loadPerformanceRecords(path.join(fixturesDir, 'chain-supersession.jsonl'), { projectRoot });
    expect(res.records.length).toBe(3);
    expect(res.resolvedRecords.length).toBe(1);
    expect(res.resolvedRecords[0]!.recordId).toBe('00000000-0000-0000-0000-000000000003');
  });

  it('detects cycles in cycle.jsonl and fails validation', () => {
    const res = loadPerformanceRecords(path.join(fixturesDir, 'cycle.jsonl'), { projectRoot });
    expect(res.errors.some((e) => e.includes('Cycle detected'))).toBe(true);
    expect(res.resolvedRecords.length).toBe(0);

    const val = validatePerformanceRecords(path.join(fixturesDir, 'cycle.jsonl'), { projectRoot });
    expect(val.valid).toBe(false);
    expect(val.errors.some((e) => e.includes('Cycle detected'))).toBe(true);
  });

  it('surfaces conflicting concurrent corrections in concurrent-conflict.jsonl and fails validation', () => {
    const res = loadPerformanceRecords(path.join(fixturesDir, 'concurrent-conflict.jsonl'), { projectRoot });
    expect(res.conflicts.length).toBe(1);
    expect(res.conflicts[0]!.targetId).toBe('00000000-0000-0000-0000-000000000001');
    expect(res.conflicts[0]!.supersedingIds.length).toBe(2);
    expect(res.resolvedRecords.length).toBe(2);

    const val = validatePerformanceRecords(path.join(fixturesDir, 'concurrent-conflict.jsonl'), { projectRoot });
    expect(val.valid).toBe(false);
    expect(val.errors.some((e) => e.includes('Conflicting concurrent corrections'))).toBe(true);
  });

  it('rejects path escape outside project root with realpath resolution', () => {
    expect(() => {
      resolveSafePath(path.join(projectRoot, '../some-other-file.jsonl'), projectRoot);
    }).toThrow(/Path escape rejected/);
  });

  it('enforces maximum file size bound', () => {
    expect(() => {
      loadPerformanceRecords(path.join(fixturesDir, 'valid.jsonl'), { projectRoot, maxBytes: 100 });
    }).toThrow(/exceeds maximum bounded size/);
  });

  it('throws if projectRoot is omitted in resolveSafePath or loadPerformanceRecords', () => {
    expect(() => {
      // @ts-expect-error projectRoot is required
      resolveSafePath(path.join(fixturesDir, 'valid.jsonl'));
    }).toThrow(/projectRoot is required/);

    expect(() => {
      // @ts-expect-error projectRoot is required in LoadOptions
      loadPerformanceRecords(path.join(fixturesDir, 'valid.jsonl'), {});
    }).toThrow(/projectRoot is required/);
  });

  it('rejects symlink escape pointing outside project root', (ctx) => {
    const os = require('node:os');
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'meridian-symlink-test-'));
    try {
      const outsideDir = path.join(tmpBase, 'outside');
      const rootDir = path.join(tmpBase, 'project_root');
      fs.mkdirSync(outsideDir);
      fs.mkdirSync(rootDir);

      const outsideFile = path.join(outsideDir, 'model-performance.jsonl');
      fs.writeFileSync(outsideFile, '{"test": 1}\n');

      const symlinkFile = path.join(rootDir, 'escaped.jsonl');
      try {
        fs.symlinkSync(outsideFile, symlinkFile, 'file');
      } catch (err: any) {
        if (err.code === 'EPERM' || err.code === 'EACCES') {
          // An explicit skip, never a silent pass: the escape is unverified here.
          ctx.skip();
          return;
        }
        throw err;
      }

      expect(() => {
        resolveSafePath(symlinkFile, rootDir);
      }).toThrow(/Path escape rejected/);

      expect(() => {
        loadPerformanceRecords(symlinkFile, { projectRoot: rootDir });
      }).toThrow(/Path escape rejected/);
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });
});
