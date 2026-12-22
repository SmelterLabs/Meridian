import type { ModelDefaultsHarness } from "./model-defaults-policy.js";
import type { ModelSupersession } from "./model-fleet-types.js";

export interface ParsedModelFamily {
  readonly family: string;
  readonly version: readonly number[];
}

const NUMERIC_VERSION_TOKEN_RE = /^\d+(?:\.\d+)*$/;

/**
 * Split a model id on `-`, taking the first run of purely numeric tokens
 * (digits with optional dots) as the version and joining every other token
 * with `-` as the family. Ids with no numeric token have no family.
 */
export function parseModelFamily(id: string): ParsedModelFamily | null {
  if (!id) return null;
  const tokens = id.split("-");
  const start = tokens.findIndex((token) => NUMERIC_VERSION_TOKEN_RE.test(token));
  if (start === -1) return null;

  let end = start + 1;
  while (end < tokens.length && NUMERIC_VERSION_TOKEN_RE.test(tokens[end]!)) {
    end += 1;
  }

  const version: number[] = [];
  for (let i = start; i < end; i += 1) {
    for (const part of tokens[i]!.split(".")) {
      version.push(Number(part));
    }
  }

  const familyTokens = [...tokens.slice(0, start), ...tokens.slice(end)];
  const family = familyTokens.join("-");
  if (familyTokens.length === 0 || family.length === 0) {
    return null;
  }

  return { family, version };
}

/**
 * Compare two numeric version tuples part by part, treating missing trailing
 * parts as 0 (so `6 < 6.1 < 6.2 < 6.10`).
 */
export function compareVersions(a: readonly number[], b: readonly number[]): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av < bv) return -1;
    if (av > bv) return 1;
  }
  return 0;
}

/** Keep the highest version of each family, in the given order. Ids with no version always stay. */
export function newestPerFamily<T extends { readonly id: string }>(models: readonly T[]): T[] {
  const newest = new Map<string, readonly number[]>();
  for (const { id } of models) {
    const parsed = parseModelFamily(id);
    if (!parsed) continue;
    const best = newest.get(parsed.family);
    if (!best || compareVersions(parsed.version, best) > 0) newest.set(parsed.family, parsed.version);
  }
  return models.filter(({ id }) => {
    const parsed = parseModelFamily(id);
    return !parsed || compareVersions(parsed.version, newest.get(parsed.family)!) === 0;
  });
}

/** Drop each id whose family has a later version in `current` (another CLI's list). A thinking level in the id is not part of the family. */
export function withoutOutdated<T extends { readonly id: string }>(models: readonly T[], current: readonly { readonly id: string }[]): T[] {
  const parse = (id: string) => parseModelFamily(id.replace(/-(?:none|minimal|low|medium|high|xhigh|max)$/, ""));
  const others = current.map(({ id }) => parse(id)).filter((entry) => entry !== null);
  return models.filter(({ id }) => {
    const own = parse(id);
    return !own || !others.some((other) => other.family === own.family && compareVersions(other.version, own.version) > 0);
  });
}

/**
 * Detect supersessions for one live-read harness:
 * - A successor is a current id not in `known` that has a family and is the
 *   highest version of that family in `current`.
 * - Each successor supersedes every id in `known ∪ current` of the same
 *   family with a strictly lower version.
 */
export function detectSupersessions(
  harness: ModelDefaultsHarness,
  known: readonly string[],
  current: readonly string[],
): ModelSupersession[] {
  const knownSet = new Set(known);
  const currentSet = new Set(current);
  const parsedById = new Map<string, ParsedModelFamily>();
  const highestByFamily = new Map<string, readonly number[]>();

  for (const id of currentSet) {
    const parsed = parseModelFamily(id);
    if (!parsed) continue;
    parsedById.set(id, parsed);
    const existing = highestByFamily.get(parsed.family);
    if (!existing || compareVersions(parsed.version, existing) > 0) {
      highestByFamily.set(parsed.family, parsed.version);
    }
  }

  for (const id of knownSet) {
    if (parsedById.has(id)) continue;
    const parsed = parseModelFamily(id);
    if (parsed) {
      parsedById.set(id, parsed);
    }
  }

  const allCandidates = new Set<string>([...knownSet, ...currentSet]);
  const supersessions: ModelSupersession[] = [];
  const emitted = new Set<string>();

  for (const successorId of currentSet) {
    if (knownSet.has(successorId)) continue;
    const successor = parsedById.get(successorId);
    if (!successor) continue;
    const highest = highestByFamily.get(successor.family);
    if (!highest || compareVersions(successor.version, highest) !== 0) continue;

    for (const olderId of allCandidates) {
      const older = parsedById.get(olderId);
      if (!older || older.family !== successor.family) continue;
      if (compareVersions(older.version, successor.version) >= 0) continue;

      const key = `${olderId}\0${successorId}`;
      if (emitted.has(key)) continue;
      emitted.add(key);
      supersessions.push({ harness, from: olderId, to: successorId });
    }
  }

  return supersessions;
}
