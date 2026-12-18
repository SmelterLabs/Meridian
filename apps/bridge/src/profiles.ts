import {
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { replaceFileAtomic } from "./atomic-file.js";

import {
  effortOptionsForModel,
  isModelSelectable,
  MODEL_DEFAULTS_BASELINE,
  MODEL_DEFAULTS_HARNESSES,
  normalizePersistedModel,
  type ModelDefaultsHarness,
} from "./model-defaults-policy.js";
import type { FleetInventory } from "./model-fleet-types.js";
import {
  OPENCODE_ZEN_FREE_QUOTA_GROUP,
  quotaGroupForCatalogModel,
} from "./models-catalog.js";

/**
 * Revisioned profile store.
 *
 * `%APPDATA%/com.smelterlabs.meridian/profiles.json` as `{ revision, profiles }`.
 * Seeded on first read from the model-defaults baseline. A PUT must carry the
 * current revision.
 */

export const PROFILES_FILENAME = "profiles.json";
export const PROFILE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

export { OPENCODE_ZEN_FREE_QUOTA_GROUP };

export interface ProfileLimits {
  readonly sharedQuotaGroup?: string;
}

export interface Profile {
  readonly id: string;
  readonly label: string;
  readonly harness: ModelDefaultsHarness;
  readonly model: string;
  readonly effort: string | null;
  readonly accountRef: string | null;
  readonly fallbackProfileId: string | null;
  readonly rank: number;
  readonly capabilities: readonly string[];
  readonly limits: ProfileLimits;
}

export interface ProfilesDocument {
  readonly revision: number;
  readonly profiles: readonly Profile[];
}

export class ProfilesRevisionConflictError extends Error {
  readonly current: ProfilesDocument;
  readonly expectedRevision: number;

  constructor(current: ProfilesDocument, expectedRevision: number) {
    super(
      `Revision conflict: expected revision ${expectedRevision}, but current revision is ${current.revision}`,
    );
    this.name = "ProfilesRevisionConflictError";
    this.current = current;
    this.expectedRevision = expectedRevision;
  }
}

export class ProfilesValidationError extends Error {
  readonly field: string;

  constructor(message: string, field: string) {
    super(message);
    this.name = "ProfilesValidationError";
    this.field = field;
  }
}

export const PROFILES_INVALID_JSON_MESSAGE = "Profiles file contains invalid JSON";
export const PROFILES_MALFORMED_DOCUMENT_MESSAGE =
  "Profiles document fails schema validation or is malformed";

export class MalformedProfilesError extends Error {
  readonly causeError?: unknown;

  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "MalformedProfilesError";
    this.causeError = cause;
  }
}

export interface ProfilesStoreIo {
  mkdir: typeof mkdir;
  readFile: typeof readFile;
  writeFile: typeof writeFile;
  rename: typeof rename;
  unlink: typeof unlink;
}

export interface ProfilesStoreOptions {
  now?: () => number;
  io?: Partial<ProfilesStoreIo>;
  log?: (message: string) => void;
  /** Current live inventory, called at each use; the Bridge's inventory changes while it runs. */
  inventory?: () => FleetInventory | null;
}

const DEFAULT_IO: ProfilesStoreIo = { mkdir, readFile, writeFile, rename, unlink };

const PROFILE_KEYS = [
  "id",
  "label",
  "harness",
  "model",
  "effort",
  "accountRef",
  "fallbackProfileId",
  "rank",
  "capabilities",
  "limits",
] as const;

const DOCUMENT_KEYS = ["revision", "profiles"] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOnlyKeys(value: object, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function isHarness(value: unknown): value is ModelDefaultsHarness {
  return (
    typeof value === "string" &&
    (MODEL_DEFAULTS_HARNESSES as readonly string[]).includes(value)
  );
}

export function isProfileModelAllowed(
  harness: ModelDefaultsHarness,
  model: string,
  inventory?: FleetInventory | null,
): boolean {
  if (isModelSelectable(harness, model, inventory ?? undefined)) return true;
  return harness === "opencode" && model.length > 0 && model.includes("/");
}

function fail(
  error: string,
  field: string,
): { ok: false; error: string; field: string } {
  return { ok: false, error, field };
}


function detectFallbackCycle(
  profiles: readonly { readonly id: string; readonly fallbackProfileId: string | null }[],
): string | null {
  const byId = new Map(profiles.map((p) => [p.id, p.fallbackProfileId]));
  for (const profile of profiles) {
    const seen = new Set<string>();
    let current: string | null = profile.id;
    while (current !== null) {
      if (seen.has(current)) return current;
      seen.add(current);
      const next = byId.get(current);
      current = next === undefined ? null : next;
    }
  }
  return null;
}

export function validateProfiles(
  value: unknown,
  inventory?: FleetInventory | null,
  options?: { allowUnselectable?: boolean },
):
  | { ok: true; profiles: Profile[] }
  | { ok: false; error: string; field: string } {
  if (!Array.isArray(value)) {
    return fail("profiles must be an array.", "profiles");
  }

  const parsed: Profile[] = [];
  const ids = new Set<string>();

  for (let i = 0; i < value.length; i++) {
    const prefix = `profiles[${i}]`;
    const raw = value[i];
    if (!isPlainObject(raw)) {
      return fail("Profile must be an object.", prefix);
    }
    if (!hasOnlyKeys(raw, PROFILE_KEYS)) {
      const unknown = Object.keys(raw).find((key) => !PROFILE_KEYS.includes(key as (typeof PROFILE_KEYS)[number]));
      return fail("Profile contains unsupported or extra fields.", `${prefix}.${unknown ?? "unknown"}`);
    }

    if (typeof raw.id !== "string" || !PROFILE_ID_PATTERN.test(raw.id)) {
      return fail("Profile id must be a slug [a-z0-9][a-z0-9-]{0,63}.", `${prefix}.id`);
    }
    if (ids.has(raw.id)) {
      return fail("Profile id must be unique.", `${prefix}.id`);
    }
    ids.add(raw.id);

    if (typeof raw.label !== "string" || raw.label.length === 0) {
      return fail("Profile label must be a non-empty string.", `${prefix}.label`);
    }
    if (!isHarness(raw.harness)) {
      return fail("Profile harness is not a known harness.", `${prefix}.harness`);
    }
    if (typeof raw.model !== "string" || raw.model.length === 0) {
      return fail("Profile model must be a non-empty string.", `${prefix}.model`);
    }
    if (options?.allowUnselectable !== true && !isProfileModelAllowed(raw.harness, raw.model, inventory)) {
      return fail("Model is not selectable for this harness.", `${prefix}.model`);
    }

    if (raw.effort !== null && typeof raw.effort !== "string") {
      return fail("Profile effort must be a string or null.", `${prefix}.effort`);
    }
    if (
      options?.allowUnselectable !== true &&
      raw.effort !== null &&
      !effortOptionsForModel(raw.harness, raw.model, inventory ?? undefined).includes(raw.effort)
    ) {
      return fail("Effort is not supported for this harness and model.", `${prefix}.effort`);
    }

    if (raw.accountRef !== null && typeof raw.accountRef !== "string") {
      return fail("accountRef must be a string or null.", `${prefix}.accountRef`);
    }
    if (raw.fallbackProfileId !== null && typeof raw.fallbackProfileId !== "string") {
      return fail("fallbackProfileId must be a string or null.", `${prefix}.fallbackProfileId`);
    }
    if (raw.fallbackProfileId === raw.id) {
      return fail("fallbackProfileId must not point at the profile itself.", `${prefix}.fallbackProfileId`);
    }

    if (
      typeof raw.rank !== "number" ||
      !Number.isSafeInteger(raw.rank) ||
      raw.rank < 1
    ) {
      return fail("rank must be an integer >= 1.", `${prefix}.rank`);
    }

    if (
      !Array.isArray(raw.capabilities) ||
      raw.capabilities.some((item) => typeof item !== "string")
    ) {
      return fail("capabilities must be an array of strings.", `${prefix}.capabilities`);
    }

    if (!isPlainObject(raw.limits) || !hasOnlyKeys(raw.limits, ["sharedQuotaGroup"])) {
      return fail("limits contains unsupported or extra fields.", `${prefix}.limits`);
    }
    if (
      raw.limits.sharedQuotaGroup !== undefined &&
      typeof raw.limits.sharedQuotaGroup !== "string"
    ) {
      return fail("sharedQuotaGroup must be a string.", `${prefix}.limits.sharedQuotaGroup`);
    }

    parsed.push({
      id: raw.id,
      label: raw.label,
      harness: raw.harness,
      model: raw.model,
      effort: raw.effort,
      accountRef: raw.accountRef,
      fallbackProfileId: raw.fallbackProfileId,
      rank: raw.rank,
      capabilities: [...raw.capabilities],
      limits:
        typeof raw.limits.sharedQuotaGroup === "string"
          ? { sharedQuotaGroup: raw.limits.sharedQuotaGroup }
          : {},
    });
  }

  for (let i = 0; i < parsed.length; i++) {
    const fb = parsed[i]!.fallbackProfileId;
    if (fb !== null && !ids.has(fb)) {
      return fail("fallbackProfileId must name an existing profile.", `profiles[${i}].fallbackProfileId`);
    }
  }

  const cycle = detectFallbackCycle(parsed);
  if (cycle !== null) {
    const index = parsed.findIndex((p) => p.id === cycle);
    return fail(
      "fallbackProfileId must not form a cycle.",
      `profiles[${index < 0 ? 0 : index}].fallbackProfileId`,
    );
  }

  const ranks = new Set<number>();
  for (let i = 0; i < parsed.length; i++) {
    const profile = parsed[i]!;
    if (ranks.has(profile.rank)) {
      return fail(
        "rank must be unique among profiles.",
        `profiles[${i}].rank`,
      );
    }
    ranks.add(profile.rank);
  }

  return { ok: true, profiles: parsed };
}

function validateDocument(
  value: unknown,
  inventory?: FleetInventory | null,
  allowUnselectable = false,
): ProfilesDocument | null {
  if (
    !isPlainObject(value) || !hasOnlyKeys(value, DOCUMENT_KEYS)
  ) return null;
  if (
    typeof value.revision !== "number" ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 1
  ) {
    return null;
  }
  const parsed = validateProfiles(value.profiles, inventory, { allowUnselectable });
  if (!parsed.ok) return null;
  return {
    revision: value.revision,
    profiles: parsed.profiles,
  };
}

function normalizePersistedProfilesDocument(value: unknown): {
  readonly value: unknown;
  readonly migrated: boolean;
  /** One line per profile whose retired model was replaced, for the log. */
  readonly modelNotes: readonly string[];
} {
  const modelNotes: string[] = [];
  if (!isPlainObject(value) || !Array.isArray(value.profiles)) {
    return { value, migrated: false, modelNotes };
  }
  const { defaultFleet: _retired, ...document } = value;
  let migrated = "defaultFleet" in value;
  // Older profiles outside the active list could share ranks. Keep all
  // account bindings and models, moving only conflicting ranks to the end.
  let lastRank = 0;
  const reserved = new Set<number>();
  for (const profile of value.profiles) {
    if (isPlainObject(profile) && profile.standby !== true && typeof profile.rank === "number") {
      lastRank = Math.max(lastRank, profile.rank);
      reserved.add(profile.rank);
    }
  }
  const dropped = new Set<string>();
  const kept: unknown[] = [];
  for (const profile of value.profiles) {
    if (!isPlainObject(profile)) {
      kept.push(profile);
      continue;
    }
    let next: Record<string, unknown> = profile;
    if ("role" in next) {
      migrated = true;
      if (next.role !== "worker") {
        if (typeof next.id === "string") dropped.add(next.id);
        continue;
      }
      const { role: _role, ...rest } = next;
      next = rest;
    }
    if ("standby" in next) {
      migrated = true;
      const { standby, ...rest } = next;
      if (standby === true && typeof rest.rank === "number" && Number.isSafeInteger(rest.rank) && rest.rank > 0) {
        const rank = reserved.has(rest.rank) ? ++lastRank : rest.rank;
        rest.rank = rank;
        reserved.add(rank);
        lastRank = Math.max(lastRank, rank);
      }
      next = rest;
    }
    if (isHarness(next.harness) && typeof next.model === "string") {
      const model = normalizePersistedModel(next.harness, next.model);
      if (model !== next.model) {
        migrated = true;
        modelNotes.push(
          `[bridge] profile "${String(next.id)}": retired ${next.harness} model "${next.model}" is no longer available; it now uses "${model}"`,
        );
        next = { ...next, model };
      }
    }
    kept.push(next);
  }
  const profiles = kept.map((profile) =>
    isPlainObject(profile) &&
    typeof profile.fallbackProfileId === "string" &&
    dropped.has(profile.fallbackProfileId)
      ? { ...profile, fallbackProfileId: null }
      : profile,
  );
  return migrated ? { value: { ...document, profiles }, migrated, modelNotes } : { value, migrated, modelNotes };
}

function capitalize(harness: string): string {
  if (harness.length === 0) return harness;
  return harness[0]!.toUpperCase() + harness.slice(1);
}

function uniqueId(base: string, used: Set<string>): string {
  if (!used.has(base)) return base;
  for (let n = 2; n < 1000; n++) {
    const candidate = `${base.slice(0, 62)}-${n}`.slice(0, 64);
    if (!used.has(candidate)) return candidate;
  }
  return `${base.slice(0, 60)}-x`;
}

function makeProfile(input: {
  id: string;
  label: string;
  harness: ModelDefaultsHarness;
  model: string;
  effort: string | null;
  fallbackProfileId?: string | null;
  rank: number;
}): Profile {
  return {
    id: input.id,
    label: input.label,
    harness: input.harness,
    model: input.model,
    effort: input.effort,
    accountRef: null,
    fallbackProfileId: input.fallbackProfileId ?? null,
    rank: input.rank,
    capabilities: ["code"],
    limits: {},
  };
}

/**
 * Shared quota group for a model id, derived from the id prefix + the free
 * suffix rule (see `quotaGroupForCatalogModel`) — never from a hardcoded id
 * list, so the Zen free rotation can turn over without a code change.
 */
export function quotaGroupForModel(model: string): string | undefined {
  return quotaGroupForCatalogModel(model);
}

/**
 * Quota-group membership is a property of the selected model, not caller
 * supplied profile state. Normalize it at the profile document write boundary
 * so every model change (including future callers of ProfilesStore.save)
 * updates or clears the persisted group together with the model.
 */
function withDerivedQuotaGroup(profile: Profile): Profile {
  const sharedQuotaGroup = quotaGroupForModel(profile.model);
  return {
    ...profile,
    limits:
      sharedQuotaGroup === undefined ? {} : { sharedQuotaGroup },
  };
}

export function seedProfilesFromBaseline(): Profile[] {
  return backfillBaselineHarnesses([]);
}

/** Highest `rank` already used, or 0 when there are no profiles. */
function maxRank(profiles: readonly Profile[]): number {
  let max = 0;
  for (const profile of profiles) {
    if (profile.rank > max) max = profile.rank;
  }
  return max;
}

/** Append missing harnesses after existing ranks without changing saved profiles. */
export function backfillBaselineHarnesses(
  profiles: readonly Profile[],
): Profile[] {
  const covered = new Set<ModelDefaultsHarness>();
  const used = new Set<string>();
  for (const profile of profiles) {
    used.add(profile.id);
    covered.add(profile.harness);
  }

  let nextRank = maxRank(profiles) + 1;
  const added: Profile[] = [];

  for (const harness of MODEL_DEFAULTS_HARNESSES) {
    const baseline = MODEL_DEFAULTS_BASELINE[harness];
    if (!covered.has(harness)) {
      const id = uniqueId(harness, used);
      used.add(id);
      added.push(
        makeProfile({
          id,
          label: capitalize(harness),
          harness,
          model: baseline.primary.model,
          effort: baseline.primary.effort,
          rank: nextRank,
        }),
      );
      nextRank += 1;
    }
  }

  return added.length === 0 ? [...profiles] : [...profiles, ...added];
}

function byRankThenId(a: Profile, b: Profile): number {
  return a.rank - b.rank || a.id.localeCompare(b.id);
}

/** Every profile in global `rank` order. */
export function resolveProfileOrder(profiles: readonly Profile[]): Profile[] {
  return [...profiles].sort(byRankThenId);
}

export class ProfilesStore {
  readonly filePath: string;

  private writer: Promise<unknown> = Promise.resolve();
  private tmpSeq = 0;
  private readonly now: () => number;
  private readonly io: ProfilesStoreIo;
  private readonly log: (message: string) => void;
  private readonly inventoryGetter: (() => FleetInventory | null) | undefined;

  constructor(appDataDir: string, options: ProfilesStoreOptions = {}) {
    this.filePath = join(appDataDir, PROFILES_FILENAME);
    this.now = options.now ?? Date.now;
    this.io = { ...DEFAULT_IO, ...options.io };
    this.log = options.log ?? ((message) => console.log(message));
    this.inventoryGetter = options.inventory;
  }

  private currentInventory(): FleetInventory | null {
    return this.inventoryGetter ? (this.inventoryGetter() ?? null) : null;
  }

  private writeAtomic(targetPath: string, content: string): Promise<void> {
    const tmpPath = `${targetPath}.tmp.${this.now()}.${this.tmpSeq++}`;
    return replaceFileAtomic(targetPath, content, { tmpPath, io: this.io, ensureDir: true });
  }

  private async readDirect(): Promise<{
    readonly doc: ProfilesDocument;
    readonly migrated: boolean;
    readonly modelNotes: readonly string[];
  } | null> {
    let raw: string;
    try {
      raw = await this.io.readFile(this.filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new MalformedProfilesError(PROFILES_INVALID_JSON_MESSAGE, err);
    }
    const normalized = normalizePersistedProfilesDocument(parsed);
    // With a live-inventory getter configured, a saved live-only selection
    // must never make the document unreadable when that inventory later
    // changes or is lost: the read path validates structure only. Saves
    // (below) stay strict.
    const doc = validateDocument(
      normalized.value,
      this.currentInventory(),
      this.inventoryGetter !== undefined,
    );
    if (doc === null) {
      throw new MalformedProfilesError(PROFILES_MALFORMED_DOCUMENT_MESSAGE);
    }
    return { doc, migrated: normalized.migrated, modelNotes: normalized.modelNotes };
  }

  private serialize<T>(run: () => Promise<T>): Promise<T> {
    const next = this.writer.then(run, run);
    this.writer = next.catch(() => {});
    return next;
  }

  /** Keep profile writes queued through the operation. The callback must not re-enter this store. */
  withSnapshot<T>(use: (doc: ProfilesDocument | null) => T | Promise<T>): Promise<T> {
    return this.serialize(async () => use((await this.readDirect())?.doc ?? null));
  }

  tryLoad(): Promise<ProfilesDocument | null> {
    return this.withSnapshot((doc) => doc);
  }

  async getDocument(): Promise<ProfilesDocument> {
    return this.serialize(async () => {
      const loaded = await this.readDirect();
      if (loaded !== null) {
        if (loaded.migrated) {
          await this.writeAtomic(this.filePath, `${JSON.stringify(loaded.doc, null, 2)}\n`);
          // Logged with the write, so each replaced model is said once.
          for (const note of loaded.modelNotes) this.log(note);
        }
        return this.backfill(loaded.doc);
      }
      const profiles = seedProfilesFromBaseline();
      const validated = validateProfiles(profiles.map(withDerivedQuotaGroup), this.currentInventory());
      if (!validated.ok) {
        throw new ProfilesValidationError(validated.error, validated.field);
      }
      const doc: ProfilesDocument = {
        revision: 1,
        profiles: validated.profiles,
      };
      await this.writeAtomic(
        this.filePath,
        `${JSON.stringify(doc, null, 2)}\n`,
      );
      this.log("[bridge] seeded profiles.json from model-defaults baseline");
      return doc;
    });
  }

  /**
   * Migrate an existing document onto the current baseline harness set, then
   * persist it. The migration is written rather than applied in memory so the
   * gained profiles survive the next write from ANY client: an in-memory-only
   * view would be silently dropped by the first PUT whose payload was read
   * before the backfill. Revision bumps once (the same optimistic-concurrency
   * contract as any other write) and never again, because the backfill is
   * idempotent.
   *
   * Fail-safe: if the backfilled list would not validate, the stored document
   * is returned untouched. A migration must never be able to break a working
   * store.
   */
  private async backfill(existing: ProfilesDocument): Promise<ProfilesDocument> {
    const backfilled = backfillBaselineHarnesses(existing.profiles);
    if (backfilled.length === existing.profiles.length) return existing;
    const validated = validateProfiles(backfilled.map(withDerivedQuotaGroup), this.currentInventory(), {
      allowUnselectable: this.inventoryGetter !== undefined,
    });
    if (!validated.ok) return existing;
    const added = backfilled
      .slice(existing.profiles.length)
      .map((profile) => profile.id)
      .join(", ");
    const doc: ProfilesDocument = {
      revision: existing.revision + 1,
      profiles: validated.profiles,
    };
    await this.writeAtomic(this.filePath, `${JSON.stringify(doc, null, 2)}
`);
    this.log(
      `[bridge] backfilled profiles.json with baseline harnesses: ${added}`,
    );
    return doc;
  }

  async save(
    profiles: unknown,
    expectedRevision: number,
    inventory?: FleetInventory | null,
  ): Promise<ProfilesDocument> {
    return this.serialize(async () => {
      const loaded = await this.readDirect();
      if (loaded?.migrated) {
        await this.writeAtomic(this.filePath, `${JSON.stringify(loaded.doc, null, 2)}\n`);
        for (const note of loaded.modelNotes) this.log(note);
      }
      const current = loaded?.doc ?? null;
      const currentRevision = current?.revision ?? 0;
      if (
        typeof expectedRevision !== "number" ||
        !Number.isSafeInteger(expectedRevision) ||
        expectedRevision < 0
      ) {
        throw new ProfilesValidationError(
          "revision is required and must be a non-negative integer.",
          "revision",
        );
      }
      if (currentRevision !== expectedRevision) {
        throw new ProfilesRevisionConflictError(
          current ?? { revision: 0, profiles: [] },
          expectedRevision,
        );
      }
      // Saves stay strict; an explicit inventory argument wins over the getter.
      const validated = validateProfiles(
        profiles,
        inventory !== undefined ? inventory : this.currentInventory(),
      );
      if (!validated.ok) {
        throw new ProfilesValidationError(validated.error, validated.field);
      }
      const doc: ProfilesDocument = {
        revision: currentRevision + 1,
        profiles: validated.profiles.map(withDerivedQuotaGroup),
      };
      await this.writeAtomic(
        this.filePath,
        `${JSON.stringify(doc, null, 2)}\n`,
      );
      return doc;
    });
  }
}
