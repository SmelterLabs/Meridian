/**
 * Read-only store loader for project docs/model-performance.jsonl.
 * Bounds file size, prevents path traversal, reports malformed rows and resolves supersessions.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  type ModelPerformanceRecord,
  parseRecordLine,
} from './records.js';

export const DEFAULT_MAX_FILE_BYTES = 20 * 1024 * 1024; // 20 MB

export interface MalformedRow {
  lineNumber: number;
  line: string;
  error: string;
  tornTail?: boolean;
}

export interface SupersessionConflict {
  targetId: string;
  supersedingIds: string[];
  message: string;
}

export interface PerformanceStoreResult {
  filePath: string;
  totalLines: number;
  records: ModelPerformanceRecord[];
  resolvedRecords: ModelPerformanceRecord[];
  malformedRows: MalformedRow[];
  conflicts: SupersessionConflict[];
  errors: string[];
}

export interface LoadOptions {
  projectRoot: string;
  maxBytes?: number;
}

/**
 * Resolve supersessions:
 * Applies supersedes chains, detects cycles, and surfaces concurrent conflicts.
 */
export function resolveSupersessions(records: ModelPerformanceRecord[]): {
  resolvedRecords: ModelPerformanceRecord[];
  conflicts: SupersessionConflict[];
  errors: string[];
} {
  const byId = new Map<string, ModelPerformanceRecord>();
  const supersededBy = new Map<string, string[]>();
  const errors: string[] = [];
  const conflicts: SupersessionConflict[] = [];

  for (const r of records) {
    byId.set(r.recordId, r);
  }

  for (const r of records) {
    const target = r.supersedes;
    if (target) {
      if (!byId.has(target)) {
        errors.push(`Correction ${r.recordId} supersedes unknown record ${target}`);
      }
      const existing = supersededBy.get(target) || [];
      existing.push(r.recordId);
      supersededBy.set(target, existing);
    }
  }

  // Detect concurrent conflicts
  for (const [targetId, supersedingIds] of supersededBy.entries()) {
    if (supersedingIds.length > 1) {
      conflicts.push({
        targetId,
        supersedingIds,
        message: `Conflicting concurrent corrections ${JSON.stringify(supersedingIds)} supersede record ${targetId}`,
      });
    }
  }

  // Detect cycles
  for (const r of records) {
    const visited = new Set<string>();
    let curr = r.recordId;
    const chain: string[] = [curr];

    while (byId.has(curr) && byId.get(curr)?.supersedes) {
      visited.add(curr);
      curr = byId.get(curr)!.supersedes!;
      chain.push(curr);
      if (visited.has(curr)) {
        errors.push(`Cycle detected in supersession chain: ${chain.join(' -> ')}`);
        break;
      }
    }
  }

  if (errors.length > 0) {
    return { resolvedRecords: [], conflicts, errors };
  }

  // Active resolved records are those whose recordId is NOT in supersededBy
  const resolvedRecords = records.filter((r) => !supersededBy.has(r.recordId));
  return { resolvedRecords, conflicts, errors: [] };
}

/**
 * Resolves safe path to model-performance.jsonl ensuring no directory escape or symlink escape.
 */
export function resolveSafePath(inputPath: string, projectRoot: string): string {
  if (!projectRoot || typeof projectRoot !== 'string' || projectRoot.trim() === '') {
    throw new Error('projectRoot is required for path containment check');
  }

  let realRoot = path.resolve(projectRoot);
  try {
    realRoot = fs.realpathSync(realRoot);
  } catch {
    // Keep resolved if realpath fails
  }

  const resolved = path.resolve(inputPath);
  let curr = resolved;
  while (!fs.existsSync(curr) && path.dirname(curr) !== curr) {
    curr = path.dirname(curr);
  }

  let realAncestor = curr;
  try {
    realAncestor = fs.realpathSync(curr);
  } catch {
    realAncestor = curr;
  }

  const relAncestor = path.relative(realRoot, realAncestor);
  if (relAncestor.startsWith('..') || path.isAbsolute(relAncestor)) {
    throw new Error(`Path escape rejected: '${inputPath}' resolves to '${realAncestor}', outside project root '${projectRoot}'`);
  }

  const remaining = path.relative(curr, resolved);
  const simulatedTarget = remaining ? path.join(realAncestor, remaining) : realAncestor;
  const relTarget = path.relative(realRoot, simulatedTarget);
  if (relTarget.startsWith('..') || path.isAbsolute(relTarget)) {
    throw new Error(`Path escape rejected: '${inputPath}' resolves to '${simulatedTarget}', outside project root '${projectRoot}'`);
  }

  return fs.existsSync(resolved) ? fs.realpathSync(resolved) : simulatedTarget;
}

/**
 * Read-only loader for model-performance.jsonl.
 */
export function loadPerformanceRecords(
  filePathOrProjectDir: string,
  options: LoadOptions
): PerformanceStoreResult {
  if (!options || typeof options.projectRoot !== 'string' || options.projectRoot.trim() === '') {
    throw new Error('projectRoot is required in LoadOptions for loadPerformanceRecords');
  }
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_FILE_BYTES;

  let targetPath = filePathOrProjectDir;
  try {
    const stat = fs.statSync(targetPath);
    if (stat.isDirectory()) {
      targetPath = path.join(targetPath, 'docs', 'model-performance.jsonl');
    }
  } catch {
    // If not found directly, check if target was a project dir
    if (!targetPath.endsWith('.jsonl')) {
      targetPath = path.join(targetPath, 'docs', 'model-performance.jsonl');
    }
  }

  const safePath = resolveSafePath(targetPath, options.projectRoot);

  if (!fs.existsSync(safePath)) {
    return {
      filePath: safePath,
      totalLines: 0,
      records: [],
      resolvedRecords: [],
      malformedRows: [],
      conflicts: [],
      errors: [`File not found: ${safePath}`],
    };
  }

  const stat = fs.statSync(safePath);
  if (stat.size > maxBytes) {
    throw new Error(`File size ${stat.size} exceeds maximum bounded size of ${maxBytes} bytes`);
  }

  const rawContent = fs.readFileSync(safePath, 'utf-8');
  const lines = rawContent.split(/\r?\n/);

  let lastNonEmptyIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (l && l.trim()) {
      lastNonEmptyIdx = i;
      break;
    }
  }

  const records: ModelPerformanceRecord[] = [];
  const malformedRows: MalformedRow[] = [];
  const errors: string[] = [];
  const seenIds = new Map<string, number>();

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNum = idx + 1;
    const lineStr = lines[idx];
    if (!lineStr || !lineStr.trim()) {
      continue;
    }
    const isLastLine = idx === lastNonEmptyIdx;

    const res = parseRecordLine(lineStr, lineNum, isLastLine);
    if (res.errors && res.errors.length > 0) {
      for (const err of res.errors) {
        malformedRows.push({
          lineNumber: lineNum,
          line: lineStr,
          error: err,
          ...(res.tornTail !== undefined ? { tornTail: res.tornTail } : {}),
        });
      }
      continue;
    }

    if (res.record) {
      const rid = res.record.recordId;
      if (seenIds.has(rid)) {
        const firstLine = seenIds.get(rid)!;
        const dupErr = `Line ${lineNum}: Duplicate recordId '${rid}' (first seen at line ${firstLine})`;
        malformedRows.push({
          lineNumber: lineNum,
          line: lineStr,
          error: dupErr,
        });
        errors.push(dupErr);
      } else {
        seenIds.set(rid, lineNum);
        records.push(res.record);
      }
    }
  }

  const { resolvedRecords, conflicts, errors: resErrors } = resolveSupersessions(records);
  for (const c of conflicts) {
    errors.push(`Validation failure: ${c.message}`);
  }
  for (const err of resErrors) {
    errors.push(`Validation failure: ${err}`);
  }

  return {
    filePath: safePath,
    totalLines: lines.length,
    records,
    resolvedRecords,
    malformedRows,
    conflicts,
    errors,
  };
}

/**
 * Validates a performance records file: checks row-level schema, duplicate IDs,
 * cycles, and conflicting concurrent corrections.
 */
export function validatePerformanceRecords(
  filePathOrProjectDir: string,
  options: LoadOptions
): { valid: boolean; errors: string[]; totalRecords: number } {
  if (!options || typeof options.projectRoot !== 'string' || options.projectRoot.trim() === '') {
    throw new Error('projectRoot is required in LoadOptions for validatePerformanceRecords');
  }
  const res = loadPerformanceRecords(filePathOrProjectDir, options);
  const allErrors: string[] = [...res.errors];
  for (const mal of res.malformedRows) {
    allErrors.push(mal.error);
  }
  return {
    valid: allErrors.length === 0,
    errors: allErrors,
    totalRecords: res.records.length,
  };
}
