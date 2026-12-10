import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { isIsoTimestamp, parseRecordLine, validateRecord } from './records.js';

describe('PM Model Performance Records', () => {
  const fixturesDir = path.resolve(__dirname, 'fixtures');
  // The maintainer's own record is not in the repository: checked where it exists, skipped elsewhere.
  const realFile = process.env['MERIDIAN_MODEL_PERFORMANCE_JSONL'] || path.resolve(__dirname, '../../../../docs/model-performance.jsonl');

  it.skipIf(!fs.existsSync(realFile))('validates every row in the real docs/model-performance.jsonl', () => {
    const content = fs.readFileSync(realFile, 'utf-8');
    const lines = content.split(/\r?\n/).filter((l) => l.trim().length > 0);
    expect(lines.length).toBeGreaterThan(0);

    for (let i = 0; i < lines.length; i++) {
      const lineNum = i + 1;
      const res = parseRecordLine(lines[i]!, lineNum);
      expect(res.errors).toBeUndefined();
      expect(res.record).toBeDefined();
      expect(res.record?.schemaVersion).toBe(1);
    }
  });

  it('validates valid.jsonl fixture', () => {
    const content = fs.readFileSync(path.join(fixturesDir, 'valid.jsonl'), 'utf-8');
    const lines = content.split(/\r?\n/).filter((l) => l.trim().length > 0);
    expect(lines.length).toBe(3);

    for (let i = 0; i < lines.length; i++) {
      const res = parseRecordLine(lines[i]!, i + 1);
      expect(res.errors).toBeUndefined();
      expect(res.record).toBeDefined();
    }
  });

  it('detects torn tail in torn-tail.jsonl', () => {
    const content = fs.readFileSync(path.join(fixturesDir, 'torn-tail.jsonl'), 'utf-8');
    const lines = content.split(/\r?\n/).filter((l) => l.trim().length > 0);
    expect(lines.length).toBe(2);

    const line1Res = parseRecordLine(lines[0]!, 1, false);
    expect(line1Res.record).toBeDefined();

    const line2Res = parseRecordLine(lines[1]!, 2, true);
    expect(line2Res.tornTail).toBe(true);
    expect(line2Res.errors?.[0]).toMatch(/Torn tail/);
  });

  it('rejects assessment with non-null supersedes', () => {
    const raw = fs.readFileSync(path.join(fixturesDir, 'valid.jsonl'), 'utf-8').split('\n')[0]!;
    const rec = JSON.parse(raw);
    rec.supersedes = '00000000-0000-0000-0000-000000000099';
    const res = validateRecord(rec);
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.includes('supersedes must be null for assessment'))).toBe(true);
  });

  it('rejects correction with null supersedes', () => {
    const raw = fs.readFileSync(path.join(fixturesDir, 'valid.jsonl'), 'utf-8').split('\n')[2]!;
    const rec = JSON.parse(raw);
    rec.supersedes = null;
    const res = validateRecord(rec);
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.includes('supersedes must be a valid UUID string for correction'))).toBe(true);
  });

  it('rejects out-of-range scores', () => {
    const raw = fs.readFileSync(path.join(fixturesDir, 'valid.jsonl'), 'utf-8').split('\n')[0]!;
    const rec = JSON.parse(raw);
    rec.scores.correctness = 6;
    const res = validateRecord(rec);
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.includes('scores.correctness must be integer 1-5'))).toBe(true);
  });

  it('rejects missing score dimension', () => {
    const raw = fs.readFileSync(path.join(fixturesDir, 'valid.jsonl'), 'utf-8').split('\n')[0]!;
    const rec = JSON.parse(raw);
    delete rec.scores.reporting;
    const res = validateRecord(rec);
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.includes('scores.reporting is missing'))).toBe(true);
  });

  it('rejects missing scoreRationale dimension', () => {
    const raw = fs.readFileSync(path.join(fixturesDir, 'valid.jsonl'), 'utf-8').split('\n')[0]!;
    const rec = JSON.parse(raw);
    delete rec.scoreRationale.maintainability;
    const res = validateRecord(rec);
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.includes('scoreRationale.maintainability is missing'))).toBe(true);
  });

  it('rejects malformed enum types without throwing', () => {
    const raw = fs.readFileSync(path.join(fixturesDir, 'valid.jsonl'), 'utf-8').split('\n')[0]!;
    const rec = JSON.parse(raw);
    rec.recordType = [];
    rec.category = {};
    rec.role = 123;
    rec.difficulty = ['small'];
    rec.outcome = null;
    rec.modelConfidence = [];
    rec.failureAttribution = false;
    const res = validateRecord(rec);
    expect(res.valid).toBe(false);
    expect(res.errors.length).toBeGreaterThan(0);
  });

  it('enforces strict ISO-8601 UTC timestamps', () => {
    const raw = fs.readFileSync(path.join(fixturesDir, 'valid.jsonl'), 'utf-8').split('\n')[0]!;
    const rec = JSON.parse(raw);

    rec.recordedAt = '10/03/2026';
    expect(validateRecord(rec).valid).toBe(false);

    rec.recordedAt = '2026-10-03T12:00:00';
    expect(validateRecord(rec).valid).toBe(false);

    rec.recordedAt = '2026-10-03T12:00:00Z';
    expect(validateRecord(rec).valid).toBe(true);

    rec.recordedAt = '2026-10-03T12:00:00+00:00';
    expect(validateRecord(rec).valid).toBe(true);

    rec.recordedAt = '2026-10-03T12:00:00+05:30';
    expect(validateRecord(rec).valid).toBe(true);

    rec.recordedAt = '2026-10-03T12:00:00-08:00';
    expect(validateRecord(rec).valid).toBe(true);
  });

  it('rejects non-integer attempt count', () => {
    const raw = fs.readFileSync(path.join(fixturesDir, 'valid.jsonl'), 'utf-8').split('\n')[0]!;
    const rec = JSON.parse(raw);
    rec.attempt = 0;
    const res = validateRecord(rec);
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.includes('attempt must be a positive integer'))).toBe(true);
  });

  it('rejects calendar-invalid timestamps in shared invalid-timestamps.jsonl fixture', () => {
    const content = fs.readFileSync(path.join(fixturesDir, 'invalid-timestamps.jsonl'), 'utf-8');
    const lines = content.split(/\r?\n/).filter((l) => l.trim().length > 0);
    expect(lines.length).toBe(2);

    for (let i = 0; i < lines.length; i++) {
      const res = parseRecordLine(lines[i]!, i + 1);
      expect(res.record).toBeUndefined();
      expect(res.errors).toBeDefined();
      expect(res.errors!.some((e) => e.includes('recordedAt must be a valid ISO-8601 timestamp string with explicit timezone'))).toBe(true);
    }
  });

  it('accepts valid timestamps in every four-digit year, including 0001-0099', () => {
    // Date.UTC maps years 0-99 onto 1900-1999, so a naive round-trip rejected these.
    for (const ts of ['0001-01-01T00:00:00Z', '0099-12-31T23:59:59Z', '0100-02-28T12:00:00+02:00']) {
      expect(isIsoTimestamp(ts)).toBe(true);
    }
    expect(isIsoTimestamp('0099-02-29T00:00:00Z')).toBe(false);
  });
});

