/**
 * Derived aggregates per (observed_model, harness, role).
 * Matches scripts/pm/score.py summary calculations.
 */
import {
  DIMENSIONS,
  DIMENSION_WEIGHTS,
  type DimensionName,
  type ModelPerformanceRecord,
} from './records.js';

export interface DimensionMeans {
  correctness: number;
  validation: number;
  maintainability: number;
  scope: number;
  reporting: number;
  overall: number;
}

export interface ModelSummaryGroup {
  model: string;
  harness: string;
  role: string;
  attempts: number;
  accepted: number;
  firstPass: number;
  firstPassKnown: number;
  firstPassRate: number | null;
  sendBacks: number;
  takeovers: number;
  ratedAttempts: number;
  smallSample: boolean;
  dimensionMeans: DimensionMeans | null;
}

/**
 * Banker's rounding (round-half-even) matching Python's built-in round().
 */
export function roundHalfEven(val: number, decimals: number): number {
  const factor = 10 ** decimals;
  const shifted = val * factor;
  const floor = Math.floor(shifted);
  const diff = shifted - floor;

  const epsilon = 1e-12;
  if (Math.abs(diff - 0.5) < epsilon) {
    return (floor % 2 === 0 ? floor : floor + 1) / factor;
  }
  return Math.round(shifted) / factor;
}

export function computeSummary(records: ModelPerformanceRecord[]): ModelSummaryGroup[] {
  const groups = new Map<string, { key: [string, string, string]; rows: ModelPerformanceRecord[] }>();

  for (const r of records) {
    // Aggregate by OBSERVED model only; unobserved/null records go to 'unattributed'
    const obs = r.observedModel;
    const model = obs && typeof obs === 'string' && obs.trim() ? obs : 'unattributed';
    const harness = r.harness || 'unknown';
    const role = r.role || 'unknown';
    // Group key uses JSON array to avoid delimiter collision
    const groupKey = JSON.stringify([model, harness, role]);

    let entry = groups.get(groupKey);
    if (!entry) {
      entry = { key: [model, harness, role], rows: [] };
      groups.set(groupKey, entry);
    }
    entry.rows.push(r);
  }

  // Sort groups by [model, harness, role]
  const sortedEntries = Array.from(groups.values()).sort((a, b) => {
    const [m1, h1, r1] = a.key;
    const [m2, h2, r2] = b.key;
    if (m1 !== m2) return m1.localeCompare(m2);
    if (h1 !== h2) return h1.localeCompare(h2);
    return r1.localeCompare(r2);
  });

  const results: ModelSummaryGroup[] = [];

  for (const { key: [model, harness, role], rows } of sortedEntries) {
    const attempts = rows.length;
    const accepted = rows.filter((r) => r.accepted === true).length;

    // Exclude nulls from firstPassRate denominator
    const knownFirstPass = rows.filter((r) => r.firstPass !== null && r.firstPass !== undefined);
    const firstPassKnown = knownFirstPass.length;
    const firstPass = knownFirstPass.filter((r) => r.firstPass === true).length;
    const firstPassRate = firstPassKnown > 0 ? roundHalfEven(firstPass / firstPassKnown, 4) : null;

    const sendBacks = rows.reduce((acc, r) => acc + (r.sendBacks || 0), 0);
    const takeovers = rows.filter((r) => r.pmTakeover === true).length;

    // Dimension means only when ALL 5 dimensions are present (non-null)
    const rated = rows.filter((r) => {
      if (!r.scores) return false;
      return DIMENSIONS.every((d) => r.scores[d] !== null && r.scores[d] !== undefined);
    });

    // smallSample is based on fully rated records (< 5), not attempts
    const smallSample = rated.length < 5;

    let dimensionMeans: DimensionMeans | null = null;
    if (rated.length > 0) {
      const n = rated.length;
      const means: Partial<DimensionMeans> = {};

      for (const dim of DIMENSIONS) {
        const sum = rated.reduce((acc, r) => acc + (r.scores[dim] as number), 0);
        means[dim] = roundHalfEven(sum / n, 2);
      }

      const overallSum = rated.reduce((acc, r) => {
        let weightedScore = 0;
        for (const dim of DIMENSIONS) {
          weightedScore += (r.scores[dim] as number) * DIMENSION_WEIGHTS[dim];
        }
        return acc + weightedScore;
      }, 0);
      means.overall = roundHalfEven(overallSum / n, 2);

      dimensionMeans = means as DimensionMeans;
    }

    results.push({
      model,
      harness,
      role,
      attempts,
      accepted,
      firstPass,
      firstPassKnown,
      firstPassRate,
      sendBacks,
      takeovers,
      ratedAttempts: rated.length,
      smallSample,
      dimensionMeans,
    });
  }

  return results;
}
