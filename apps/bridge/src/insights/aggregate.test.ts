import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { computeSummary } from './aggregate.js';
import { loadPerformanceRecords } from './store.js';

describe('PM Model Performance Aggregates', () => {
  const fixturesDir = path.resolve(__dirname, 'fixtures');
  const projectRoot = path.resolve(__dirname, '../../../..');

  it('computes aggregates for valid.jsonl with unattributed bucket for unobserved models', () => {
    const store = loadPerformanceRecords(path.join(fixturesDir, 'valid.jsonl'), { projectRoot });
    const summaries = computeSummary(store.resolvedRecords);

    // 2 active records:
    // Record 1: gemini-3.8-flash-high / antigravity / implementer (observed)
    // Record 3: unattributed / codex / implementer (observedModel is null)
    expect(summaries.length).toBe(2);

    const gemini = summaries.find((s) => s.model === 'gemini-3.8-flash-high');
    expect(gemini).toBeDefined();
    expect(gemini?.attempts).toBe(1);
    expect(gemini?.accepted).toBe(1);
    expect(gemini?.firstPass).toBe(1);
    expect(gemini?.firstPassKnown).toBe(1);
    expect(gemini?.firstPassRate).toBe(1.0);
    expect(gemini?.sendBacks).toBe(0);
    expect(gemini?.takeovers).toBe(0);
    expect(gemini?.smallSample).toBe(true);
    expect(gemini?.dimensionMeans).toEqual({
      correctness: 5,
      validation: 5,
      maintainability: 5,
      scope: 5,
      reporting: 5,
      overall: 5,
    });

    const unattr = summaries.find((s) => s.model === 'unattributed');
    expect(unattr).toBeDefined();
    expect(unattr?.attempts).toBe(1);
    expect(unattr?.accepted).toBe(1);
    expect(unattr?.firstPass).toBe(0);
    expect(unattr?.firstPassKnown).toBe(1);
    expect(unattr?.firstPassRate).toBe(0.0);
    expect(unattr?.sendBacks).toBe(1);
    expect(unattr?.smallSample).toBe(true);
    expect(unattr?.dimensionMeans).toEqual({
      correctness: 4,
      validation: 4,
      maintainability: 4,
      scope: 5,
      reporting: 4,
      overall: 4.1,
    });
  });

  it('preserves null dimensionMeans when scores are null', () => {
    const store = loadPerformanceRecords(path.join(fixturesDir, 'null-scores.jsonl'), { projectRoot });
    const summaries = computeSummary(store.resolvedRecords);
    expect(summaries.length).toBe(1);
    expect(summaries[0]!.dimensionMeans).toBeNull();
    expect(summaries[0]!.smallSample).toBe(true);
    expect(summaries[0]!.firstPassKnown).toBe(0);
    expect(summaries[0]!.firstPassRate).toBeNull();
  });

  it('handles mixed and unknown model confidence records', () => {
    const store = loadPerformanceRecords(path.join(fixturesDir, 'mixed-unknown-model.jsonl'), { projectRoot });
    const summaries = computeSummary(store.resolvedRecords);

    // Records without observedModel go to 'unattributed'
    const unattrGroups = summaries.filter((s) => s.model === 'unattributed');
    const totalUnattr = unattrGroups.reduce((acc, g) => acc + g.attempts, 0);
    expect(totalUnattr).toBe(2);

    // Launched model 'gpt-6.1-sol' must NEVER be used as a group key
    expect(summaries.some((s) => s.model === 'gpt-6.1-sol')).toBe(false);

    const geminiGroup = summaries.find((s) => s.model === 'gemini-3.8-flash-high');
    expect(geminiGroup).toBeDefined();
    expect(geminiGroup?.attempts).toBe(1);
  });

  it('matches round-half-even banker rounding parity on 4.125 and 1/32', () => {
    const store = loadPerformanceRecords(path.join(fixturesDir, 'rounding-parity.jsonl'), { projectRoot });
    const summaries = computeSummary(store.resolvedRecords);
    expect(summaries.length).toBe(1);
    const s = summaries[0]!;
    expect(s.attempts).toBe(32);
    expect(s.firstPassKnown).toBe(32);
    expect(s.firstPassRate).toBe(0.0312); // 1/32 = 0.03125 rounded half even to 4 places
    expect(s.ratedAttempts).toBe(8);
    expect(s.smallSample).toBe(false);
    expect(s.dimensionMeans?.correctness).toBe(4.12); // 33/8 = 4.125 rounded half even to 2 places
    expect(s.dimensionMeans?.overall).toBe(4.05);
  });

  it('excludes null firstPass from rate denominator', () => {
    const records = [
      {
        schemaVersion: 1 as const,
        recordId: '00000000-0000-0000-0000-000000000001',
        recordType: 'assessment' as const,
        recordedAt: '2026-10-03T12:00:00Z',
        supersedes: null,
        projectKey: 'meridian',
        plan: 'p',
        sliceId: 's1',
        attempt: 1,
        role: 'implementer' as const,
        category: 'feature' as const,
        difficulty: 'small' as const,
        seatId: null,
        sessionId: null,
        taskId: null,
        harness: 'test',
        requestedModel: null,
        launchedModel: null,
        observedModel: 'm1',
        modelEvidence: [],
        modelConfidence: 'observed' as const,
        baseSha: null,
        candidateShas: [],
        mergeSha: null,
        startedAt: null,
        submittedAt: null,
        reviewedAt: null,
        acceptedAt: null,
        outcome: 'clean' as const,
        accepted: true,
        firstPass: true,
        sendBacks: 0,
        pmTakeover: false,
        failureAttribution: 'none' as const,
        rubricVersion: 1 as const,
        scores: { correctness: 5, validation: 5, maintainability: 5, scope: 5, reporting: 5 },
        scoreRationale: { correctness: null, validation: null, maintainability: null, scope: null, reporting: null },
        reviewer: { agent: null, harness: null, model: null },
        evidence: [],
        summary: 'rec 1',
        limitations: [],
        usageRefs: [],
        contributionRefs: [],
      },
      {
        schemaVersion: 1 as const,
        recordId: '00000000-0000-0000-0000-000000000002',
        recordType: 'assessment' as const,
        recordedAt: '2026-10-03T12:00:00Z',
        supersedes: null,
        projectKey: 'meridian',
        plan: 'p',
        sliceId: 's2',
        attempt: 1,
        role: 'implementer' as const,
        category: 'feature' as const,
        difficulty: 'small' as const,
        seatId: null,
        sessionId: null,
        taskId: null,
        harness: 'test',
        requestedModel: null,
        launchedModel: null,
        observedModel: 'm1',
        modelEvidence: [],
        modelConfidence: 'observed' as const,
        baseSha: null,
        candidateShas: [],
        mergeSha: null,
        startedAt: null,
        submittedAt: null,
        reviewedAt: null,
        acceptedAt: null,
        outcome: 'failed' as const,
        accepted: null,
        firstPass: null, // unknown
        sendBacks: 0,
        pmTakeover: false,
        failureAttribution: 'provider' as const,
        rubricVersion: 1 as const,
        scores: { correctness: null, validation: null, maintainability: null, scope: null, reporting: null },
        scoreRationale: { correctness: null, validation: null, maintainability: null, scope: null, reporting: null },
        reviewer: { agent: null, harness: null, model: null },
        evidence: [],
        summary: 'rec 2',
        limitations: [],
        usageRefs: [],
        contributionRefs: [],
      },
    ];

    const summaries = computeSummary(records);
    expect(summaries.length).toBe(1);
    expect(summaries[0]!.attempts).toBe(2);
    expect(summaries[0]!.firstPass).toBe(1);
    expect(summaries[0]!.firstPassKnown).toBe(1);
    expect(summaries[0]!.firstPassRate).toBe(1.0); // 1 / 1, not 1 / 2!
  });

  it('handles two projects with same seat number without conflating', () => {
    const store = loadPerformanceRecords(path.join(fixturesDir, 'two-projects-same-seat.jsonl'), { projectRoot });
    const summaries = computeSummary(store.resolvedRecords);
    // Record 1 has observedModel 'gemini-3.8-flash-high', Record 2 has observedModel null ('unattributed')
    expect(summaries.length).toBe(2);
    expect(summaries.map((s) => s.model).sort()).toEqual(['gemini-3.8-flash-high', 'unattributed']);
  });
});
