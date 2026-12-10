/**
 * Canonical PM Model Performance Record types and validation.
 * Schema: meridian-model-performance/v1
 */

export type RecordType = 'assessment' | 'correction';
export type Role = 'implementer' | 'reviewer' | 'pm';
export type Category = 'bugfix' | 'feature' | 'refactor' | 'tests' | 'docs' | 'investigation' | 'integration';
export type Difficulty = 'small' | 'medium' | 'large';
export type ModelConfidence = 'observed' | 'launch-only' | 'requested-only' | 'unknown' | 'mixed';
export type Outcome = 'clean' | 'accepted' | 're-kicked' | 'parked' | 'salvaged' | 'good-judgment' | 'failed' | 'spec-error';
export type FailureAttribution = 'model' | 'pm-spec' | 'pm-review' | 'provider' | 'infrastructure' | 'mixed' | 'none' | 'unknown';
export type EvidenceKind = 'test' | 'diff' | 'behavior' | 'commit' | 'review' | 'provider' | 'other';

export const RECORD_TYPES: ReadonlySet<string> = new Set<RecordType>(['assessment', 'correction']);
export const ROLES: ReadonlySet<string> = new Set<Role>(['implementer', 'reviewer', 'pm']);
export const CATEGORIES: ReadonlySet<string> = new Set<Category>([
  'bugfix', 'feature', 'refactor', 'tests', 'docs', 'investigation', 'integration'
]);
export const DIFFICULTIES: ReadonlySet<string> = new Set<Difficulty>(['small', 'medium', 'large']);
export const CONFIDENCES: ReadonlySet<string> = new Set<ModelConfidence>([
  'observed', 'launch-only', 'requested-only', 'unknown', 'mixed'
]);
export const OUTCOMES: ReadonlySet<string> = new Set<Outcome>([
  'clean', 'accepted', 're-kicked', 'parked', 'salvaged', 'good-judgment', 'failed', 'spec-error'
]);
export const ATTRIBUTIONS: ReadonlySet<string> = new Set<FailureAttribution>([
  'model', 'pm-spec', 'pm-review', 'provider', 'infrastructure', 'mixed', 'none', 'unknown'
]);
export const EVIDENCE_KINDS: ReadonlySet<string> = new Set<EvidenceKind>([
  'test', 'diff', 'behavior', 'commit', 'review', 'provider', 'other'
]);
export const DIMENSIONS = ['correctness', 'validation', 'maintainability', 'scope', 'reporting'] as const;
export type DimensionName = typeof DIMENSIONS[number];

export const DIMENSION_WEIGHTS: Record<DimensionName, number> = {
  correctness: 0.4,
  validation: 0.2,
  maintainability: 0.2,
  scope: 0.1,
  reporting: 0.1,
};

export const UUID_REGEX = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export interface ModelEvidenceItem {
  kind: string;
  ref: string;
  note?: string;
}

export interface DimensionScores {
  correctness: number | null;
  validation: number | null;
  maintainability: number | null;
  scope: number | null;
  reporting: number | null;
}

export interface ScoreRationale {
  correctness: string | null;
  validation: string | null;
  maintainability: string | null;
  scope: string | null;
  reporting: string | null;
}

export interface Reviewer {
  agent: string | null;
  harness: string | null;
  model: string | null;
}

export interface EvidenceItem {
  kind: EvidenceKind;
  ref: string;
  summary: string;
}

export interface ModelPerformanceRecord {
  schemaVersion: 1;
  recordId: string;
  recordType: RecordType;
  recordedAt: string;
  supersedes: string | null;
  projectKey: string;
  plan: string;
  sliceId: string;
  attempt: number;
  role: Role;
  category: Category;
  difficulty: Difficulty;
  seatId: string | null;
  sessionId: string | null;
  taskId: string | null;
  harness: string | null;
  requestedModel: string | null;
  launchedModel: string | null;
  observedModel: string | null;
  modelEvidence: ModelEvidenceItem[];
  modelConfidence: ModelConfidence;
  baseSha: string | null;
  candidateShas: string[];
  mergeSha: string | null;
  startedAt: string | null;
  submittedAt: string | null;
  reviewedAt: string | null;
  acceptedAt: string | null;
  outcome: Outcome;
  accepted: boolean | null;
  firstPass: boolean | null;
  sendBacks: number;
  pmTakeover: boolean;
  failureAttribution: FailureAttribution;
  rubricVersion: 1;
  scores: DimensionScores;
  scoreRationale: ScoreRationale;
  reviewer: Reviewer;
  evidence: EvidenceItem[];
  summary: string;
  limitations: string[];
  usageRefs: unknown[];
  contributionRefs: unknown[];
  humanMinutes?: number | null;
}

export interface ValidationResult {
  valid: boolean;
  errors: string[];
  record?: ModelPerformanceRecord;
}

export const ISO_UTC_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}(?::?\d{2})?)$/;

export function isIsoTimestamp(val: unknown): boolean {
  if (typeof val !== 'string' || !ISO_UTC_REGEX.test(val)) return false;
  const match = val.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/);
  if (!match) return false;

  const year = parseInt(match[1]!, 10);
  const month = parseInt(match[2]!, 10);
  const day = parseInt(match[3]!, 10);
  const hour = parseInt(match[4]!, 10);
  const min = parseInt(match[5]!, 10);
  const sec = parseInt(match[6]!, 10);

  if (month < 1 || month > 12) return false;
  if (hour < 0 || hour > 23 || min < 0 || min > 59 || sec < 0 || sec > 59) return false;

  // Date.UTC remaps years 0-99 onto 1900-1999; setUTCFullYear does not, so the
  // round-trip below stays honest for every four-digit year.
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  d.setUTCHours(hour, min, sec, 0);
  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() + 1 !== month ||
    d.getUTCDate() !== day ||
    d.getUTCHours() !== hour ||
    d.getUTCMinutes() !== min ||
    d.getUTCSeconds() !== sec
  ) {
    return false;
  }

  const parsed = new Date(val);
  return !isNaN(parsed.getTime());
}

export function validateRecord(obj: unknown, lineNumber?: number): ValidationResult {
  const prefix = lineNumber !== undefined ? `Line ${lineNumber}: ` : '';
  const errors: string[] = [];

  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { valid: false, errors: [`${prefix}Record must be a JSON object`] };
  }

  const r = obj as Record<string, unknown>;

  // schemaVersion
  if (r.schemaVersion !== 1 || typeof r.schemaVersion !== 'number') {
    errors.push(`${prefix}schemaVersion must be integer 1`);
  }

  // recordId
  if (typeof r.recordId !== 'string' || !UUID_REGEX.test(r.recordId)) {
    errors.push(`${prefix}recordId must be a valid UUID string`);
  }

  // recordType
  if (typeof r.recordType !== 'string' || !RECORD_TYPES.has(r.recordType)) {
    errors.push(`${prefix}recordType must be 'assessment' or 'correction'`);
  }

  // recordedAt
  if (!isIsoTimestamp(r.recordedAt)) {
    errors.push(`${prefix}recordedAt must be a valid ISO-8601 timestamp string with explicit timezone`);
  }

  // supersedes
  if (r.recordType === 'assessment') {
    if (r.supersedes !== null) {
      errors.push(`${prefix}supersedes must be null for assessment records`);
    }
  } else if (r.recordType === 'correction') {
    if (typeof r.supersedes !== 'string' || !UUID_REGEX.test(r.supersedes)) {
      errors.push(`${prefix}supersedes must be a valid UUID string for correction records`);
    }
  }

  // projectKey, plan, sliceId
  for (const k of ['projectKey', 'plan', 'sliceId'] as const) {
    if (typeof r[k] !== 'string' || !r[k]) {
      errors.push(`${prefix}${k} must be a non-empty string`);
    }
  }

  // attempt
  if (typeof r.attempt !== 'number' || !Number.isInteger(r.attempt) || r.attempt < 1) {
    errors.push(`${prefix}attempt must be a positive integer (>= 1)`);
  }

  // role, category, difficulty
  if (typeof r.role !== 'string' || !ROLES.has(r.role)) {
    errors.push(`${prefix}role must be one of ${Array.from(ROLES).sort().join(', ')}`);
  }
  if (typeof r.category !== 'string' || !CATEGORIES.has(r.category)) {
    errors.push(`${prefix}category must be one of ${Array.from(CATEGORIES).sort().join(', ')}`);
  }
  if (typeof r.difficulty !== 'string' || !DIFFICULTIES.has(r.difficulty)) {
    errors.push(`${prefix}difficulty must be one of ${Array.from(DIFFICULTIES).sort().join(', ')}`);
  }

  // seatId, sessionId, taskId
  for (const k of ['seatId', 'sessionId', 'taskId'] as const) {
    if (r[k] !== null && typeof r[k] !== 'string') {
      errors.push(`${prefix}${k} must be string or null`);
    }
  }

  // harness, requestedModel, launchedModel, observedModel
  for (const k of ['harness', 'requestedModel', 'launchedModel', 'observedModel'] as const) {
    if (r[k] !== null && typeof r[k] !== 'string') {
      errors.push(`${prefix}${k} must be string or null`);
    }
  }

  // modelEvidence
  if (!Array.isArray(r.modelEvidence)) {
    errors.push(`${prefix}modelEvidence must be a list`);
  } else {
    r.modelEvidence.forEach((item, idx) => {
      if (!item || typeof item !== 'object' || typeof item.kind !== 'string' || typeof item.ref !== 'string') {
        errors.push(`${prefix}modelEvidence[${idx}] must be an object with string 'kind' and 'ref'`);
      }
    });
  }

  // modelConfidence
  if (typeof r.modelConfidence !== 'string' || !CONFIDENCES.has(r.modelConfidence)) {
    errors.push(`${prefix}modelConfidence must be one of ${Array.from(CONFIDENCES).sort().join(', ')}`);
  }

  // baseSha, mergeSha
  for (const k of ['baseSha', 'mergeSha'] as const) {
    if (r[k] !== null && typeof r[k] !== 'string') {
      errors.push(`${prefix}${k} must be string or null`);
    }
  }

  // candidateShas
  if (!Array.isArray(r.candidateShas) || !r.candidateShas.every((s) => typeof s === 'string')) {
    errors.push(`${prefix}candidateShas must be a list of strings`);
  }

  // startedAt, submittedAt, reviewedAt, acceptedAt
  for (const k of ['startedAt', 'submittedAt', 'reviewedAt', 'acceptedAt'] as const) {
    if (r[k] !== null && !isIsoTimestamp(r[k])) {
      errors.push(`${prefix}${k} must be a valid ISO-8601 timestamp string or null`);
    }
  }

  // outcome
  if (typeof r.outcome !== 'string' || !OUTCOMES.has(r.outcome)) {
    errors.push(`${prefix}outcome must be one of ${Array.from(OUTCOMES).sort().join(', ')}`);
  }

  // accepted, firstPass
  for (const k of ['accepted', 'firstPass'] as const) {
    if (r[k] !== null && typeof r[k] !== 'boolean') {
      errors.push(`${prefix}${k} must be boolean or null`);
    }
  }

  // sendBacks
  if (typeof r.sendBacks !== 'number' || !Number.isInteger(r.sendBacks) || r.sendBacks < 0) {
    errors.push(`${prefix}sendBacks must be a non-negative integer (>= 0)`);
  }

  // pmTakeover
  if (typeof r.pmTakeover !== 'boolean') {
    errors.push(`${prefix}pmTakeover must be a boolean`);
  }

  // failureAttribution
  if (typeof r.failureAttribution !== 'string' || !ATTRIBUTIONS.has(r.failureAttribution)) {
    errors.push(`${prefix}failureAttribution must be one of ${Array.from(ATTRIBUTIONS).sort().join(', ')}`);
  }

  // rubricVersion
  if (r.rubricVersion !== 1 || typeof r.rubricVersion !== 'number') {
    errors.push(`${prefix}rubricVersion must be integer 1`);
  }

  // scores
  if (!r.scores || typeof r.scores !== 'object' || Array.isArray(r.scores)) {
    errors.push(`${prefix}scores must be an object with keys ${DIMENSIONS.join(', ')}`);
  } else {
    const scores = r.scores as Record<string, unknown>;
    for (const dim of DIMENSIONS) {
      if (!(dim in scores)) {
        errors.push(`${prefix}scores.${dim} is missing (must be integer 1-5 or null)`);
      } else {
        const val = scores[dim];
        if (val !== null) {
          if (typeof val !== 'number' || !Number.isInteger(val) || val < 1 || val > 5) {
            errors.push(`${prefix}scores.${dim} must be integer 1-5 or null`);
          }
        }
      }
    }
  }

  // scoreRationale
  if (!r.scoreRationale || typeof r.scoreRationale !== 'object' || Array.isArray(r.scoreRationale)) {
    errors.push(`${prefix}scoreRationale must be an object with keys ${DIMENSIONS.join(', ')}`);
  } else {
    const sr = r.scoreRationale as Record<string, unknown>;
    for (const dim of DIMENSIONS) {
      if (!(dim in sr)) {
        errors.push(`${prefix}scoreRationale.${dim} is missing (must be string or null)`);
      } else {
        const val = sr[dim];
        if (val !== null && typeof val !== 'string') {
          errors.push(`${prefix}scoreRationale.${dim} must be string or null`);
        }
      }
    }
  }

  // reviewer
  if (!r.reviewer || typeof r.reviewer !== 'object' || Array.isArray(r.reviewer)) {
    errors.push(`${prefix}reviewer must be an object with agent, harness, model`);
  } else {
    const rev = r.reviewer as Record<string, unknown>;
    for (const k of ['agent', 'harness', 'model'] as const) {
      if (rev[k] !== null && typeof rev[k] !== 'string') {
        errors.push(`${prefix}reviewer.${k} must be string or null`);
      }
    }
  }

  // evidence
  if (!Array.isArray(r.evidence)) {
    errors.push(`${prefix}evidence must be a list`);
  } else {
    r.evidence.forEach((item, idx) => {
      if (!item || typeof item !== 'object') {
        errors.push(`${prefix}evidence[${idx}] must be an object`);
        return;
      }
      if (typeof item.kind !== 'string' || !EVIDENCE_KINDS.has(item.kind)) {
        errors.push(`${prefix}evidence[${idx}].kind must be one of ${Array.from(EVIDENCE_KINDS).sort().join(', ')}`);
      }
      if (typeof item.ref !== 'string' || typeof item.summary !== 'string') {
        errors.push(`${prefix}evidence[${idx}] must have string 'ref' and 'summary'`);
      }
    });
  }

  // summary
  if (typeof r.summary !== 'string') {
    errors.push(`${prefix}summary must be a string`);
  }

  // limitations
  if (!Array.isArray(r.limitations) || !r.limitations.every((s) => typeof s === 'string')) {
    errors.push(`${prefix}limitations must be a list of strings`);
  }

  // usageRefs, contributionRefs
  for (const k of ['usageRefs', 'contributionRefs'] as const) {
    if (!Array.isArray(r[k])) {
      errors.push(`${prefix}${k} must be a list`);
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return { valid: true, errors: [], record: obj as unknown as ModelPerformanceRecord };
}

export interface ParsedLineResult {
  record?: ModelPerformanceRecord | undefined;
  errors?: string[] | undefined;
  tornTail?: boolean | undefined;
}

export function parseRecordLine(
  rawLine: string,
  lineNumber: number,
  isLastLine = false
): ParsedLineResult {
  const line = rawLine.trim();
  if (!line) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (err) {
    const msg = isLastLine
      ? `Line ${lineNumber}: Torn tail / incomplete JSON record: ${err instanceof Error ? err.message : String(err)}`
      : `Line ${lineNumber}: Invalid JSON syntax: ${err instanceof Error ? err.message : String(err)}`;
    return { errors: [msg], tornTail: isLastLine };
  }

  const res = validateRecord(parsed, lineNumber);
  if (!res.valid) {
    return { errors: res.errors };
  }
  return { record: res.record! };
}
