import type { WorkerSeatLite } from "./builderFolders";
import { legacyModelTarget } from "../models/sharedModels";

export interface Project {
  /** Stable Phone Bridge registry key. Missing on legacy rows. */
  key?: string;
  name: string;
  folder: string;
  createdAt: string;
  lastActiveAt: string;
  permanent?: boolean;
  pinned?: boolean;
  order?: number;
  /** "sibling" (`folder-suffix`) or "nested" (`folder/suffix`). Missing → sibling. */
  layout?: string;
  /**
   * Global worker harness priority (same value on every project after a rail save).
   * Empty/missing = default order.
   */
  fleetOrder?: string[];
  /**
   * Global harness ids unchecked in the rail (skipped by ⚡ Fleet).
   * Empty = all enabled. Same value on every project after a rail save.
   */
  fleetDisabled?: string[];
  /**
   * Per-seat eligibility (order = rank, `standby` = held out of the walk),
   * superseding the per-harness `fleetOrder`/`fleetDisabled` keying. Rust
   * serializes snake_case; read both. Resolved into rows by `eligibleSeats`.
   */
  seatEligibility?: { id: string; standby?: boolean; reviewer?: "primary" | "backup" }[];
  seat_eligibility?: { id: string; standby?: boolean; reviewer?: "primary" | "backup" }[];
  /** Project-specific profile walk used by generic-seat Reopen. */
  profileOrder?: string[];
  profile_order?: string[];
  /** Project-specific standby overrides used by generic-seat Reopen. */
  profileStandby?: string[];
  profile_standby?: string[];
  workers?: WorkerSeatLite[];
}

/**
 * The fail-closed answer to a projects_list read the Bridge could not serve.
 * Deliberately NOT a list: an empty registry answers 200 [] (a real answer),
 * a failed read answers this, and the rail renders the two differently.
 */
export interface ProjectsLoadError {
  /** The Bridge's own sentence about what failed. */
  message: string;
  /** The Bridge's failure discriminator (missing / unparseable / ...). */
  failure?: string;
  /** The registry file the Bridge consulted. Absent when there was none. */
  registryPath?: string;
}

/**
 * Turn a thrown projects_list error into the rail's load error. The Bridge's
 * fail-closed 503 carries { error, code, failure, registryPath } and the
 * transport keeps that body on the error it throws; a plain Error (network,
 * unavailable transport) carries only its message. Nothing here invents a
 * value the response did not carry — no names, folders or timestamps.
 */
export function describeProjectsLoadError(error: unknown): ProjectsLoadError {
  const body = (error as { body?: unknown } | null | undefined)?.body;
  const envelope =
    body !== null && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : undefined;
  const message =
    (typeof envelope?.error === "string" && envelope.error) ||
    (error instanceof Error && error.message) ||
    String(error ?? "Unknown error");
  return {
    message,
    ...(typeof envelope?.failure === "string" ? { failure: envelope.failure } : {}),
    ...(typeof envelope?.registryPath === "string"
      ? { registryPath: envelope.registryPath }
      : {}),
  };
}

const PROJECT_KEY_PATTERN = /^[a-z][a-z0-9-]*$/;
const PROJECT_KEY_MAX_LENGTH = 64;

function validRoutingKey(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= PROJECT_KEY_MAX_LENGTH &&
    PROJECT_KEY_PATTERN.test(value) &&
    !value.includes("..")
  );
}

/**
 * Return the registry's exact durable routing key, or undefined for a legacy or
 * malformed row. Never trims, normalizes, or derives a key from a folder.
 */
export function projectRoutingKey(project?: Project | null): string | undefined {
  const key = project?.key;
  return validRoutingKey(key) ? key : undefined;
}

/** Explicit registry protection applies equally to every product. */
export function isProtectedProject(project?: Project | null): boolean {
  return project?.permanent === true;
}

interface RoutingNamespaceEntry {
  /** Normalized folder that owns this routing identity. */
  folder: string;
  /** Valid durable routing key, or undefined when the row cannot route. */
  key: string | undefined;
}

/**
 * Enumerate every folder→routing-key claim in a project's registry namespace: the
 * canonical project and each registered worker seat. Keys are validated in place
 * (never trimmed, normalized, or derived from harness/folder names); a row that
 * cannot produce a valid key still occupies its folder with `key: undefined`, so
 * a folder collision with a routable role stays detectable.
 */
function routingNamespace(project: Project): RoutingNamespaceEntry[] {
  const parentKey = projectRoutingKey(project);

  const entries: RoutingNamespaceEntry[] = [
    { folder: normPath(project.folder), key: parentKey },
  ];

  for (const worker of project.workers ?? []) {
    if (typeof worker?.folder !== "string" || worker.folder.length === 0) continue;
    entries.push({
      folder: normPath(worker.folder),
      key: validRoutingKey(worker.id) ? worker.id : undefined,
    });
  }

  return entries;
}

/**
 * Resolve the exact Bridge registry identity for one tile folder.
 * Registry membership is authoritative: only the canonical project folder or an
 * exact registered worker folder can resolve. The whole routing namespace is
 * validated first so no two distinct folders ever route into one identity:
 * - the requested folder must own exactly one role (a folder shared by two roles —
 *   worker == canonical, or two worker rows on one folder — is ambiguous);
 * - its resolved key must be valid and claimed by that folder alone (a worker id
 *   equal to the parent key or another worker's id is an ambiguity, not shared
 *   identity).
 * Any ambiguity relevant to the requested folder fails closed to `undefined`.
 */
export function projectRoutingKeyForFolder(
  project: Project | null | undefined,
  folder: string | null | undefined,
): string | undefined {
  if (!project || typeof project.folder !== "string" || project.folder.length === 0) {
    return undefined;
  }
  if (typeof folder !== "string" || folder.length === 0) return undefined;

  const target = normPath(folder);
  const namespace = routingNamespace(project);

  const owners = namespace.filter((entry) => entry.folder === target);
  if (owners.length !== 1) return undefined;

  const key = owners[0].key;
  if (!key) return undefined;

  const claimants = namespace.filter((entry) => entry.key === key);
  if (claimants.length !== 1) return undefined;

  return key;
}

/** Default priority order for worker seats. */
export const DEFAULT_FLEET_ORDER = ["codex", "grok", "antigravity", "claude"] as const;

/**
 * Resolve a persisted seat-row model to the id the seat launches today, through
 * the shared legacy table (`shared/models.json`) — the same table the Bridge
 * applies on `/pty/start`, so the picker, roster, tile and launch read one
 * identity (e.g. `grok-4.6` → `grok-4.7`, `gpt-5.6-terra-900k` →
 * `gpt-5.6-sol-900k`). A seat on a harness uses that harness's table; a
 * harness-less generic seat uses whichever table names the id. Every other
 * model passes through byte-identical, so provider-catalog rows (86akm8tcg),
 * unknown profiles, unrelated models and another harness's legacy id keep
 * their existing fail-safe behavior.
 */
export function normalizePersistedSeatModel(
  harness: string | null | undefined,
  model: string | null | undefined,
): string | null | undefined {
  if (typeof model !== "string") return model;
  return legacyModelTarget(harness, model) ?? model;
}

const WORKTREE_SUFFIXES = ["codex", "grok", "antigravity", "claude"] as const;

type WorktreeKind = (typeof WORKTREE_SUFFIXES)[number];

export function normPath(path: string): string {
  return path.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
}

function cleanFolder(folder: string): string {
  return folder.replace(/[\\/]+$/, "");
}

/**
 * Resolve the legacy global per-harness fleet prefs. No UI surface reads this any
 * more (the rail and ⚡ Fleet walk the seat registry); kept because the fields
 * still live in the data model and the backend.
 * Stored on every project entry identically (one write fans to all); read from
 * the active project. Wire reality note (same pattern as orderProjects): Rust
 * serializes snake_case (`fleet_order`, `fleet_disabled`); TS interface declares
 * camelCase. Read both. Empty/missing order → DEFAULT_FLEET_ORDER. Stale saved
 * orders get any missing default harness appended so a future 5th harness
 * still spawns.
 */
export function fleetPrefs(project: Project): { order: string[]; disabled: Set<string> } {
  const raw = project as Project & {
    fleet_order?: string[];
    fleet_disabled?: string[];
  };
  const defaults = [...DEFAULT_FLEET_ORDER];
  const known = new Set<string>(defaults);
  const orderRaw = Array.isArray(raw.fleetOrder)
    ? raw.fleetOrder
    : Array.isArray(raw.fleet_order)
      ? raw.fleet_order
      : [];
  const disabledRaw = Array.isArray(raw.fleetDisabled)
    ? raw.fleetDisabled
    : Array.isArray(raw.fleet_disabled)
      ? raw.fleet_disabled
      : [];

  const order =
    orderRaw.length > 0
      ? orderRaw.filter((h): h is string => typeof h === "string" && known.has(h))
      : [...defaults];
  for (const h of defaults) {
    if (!order.includes(h)) order.push(h);
  }

  const disabled = new Set(
    disabledRaw.filter((h): h is string => typeof h === "string" && known.has(h)),
  );
  return { order, disabled };
}

export function orderProjects(list: Project[]): Project[] {
  // Wire reality note (latent oddity): Rust ProjectEntry uses snake_case for *At fields (no rename),
  // so runtime objects from projects_list carry created_at/last_active_at; TS interface declares camel.
  // We access defensively so pinned ordering + date sort work on the wire without changing contracts.
  // permanent and pinned (new) use same key name either side.
  return [...list].sort((a: any, b: any) => {
    const aPerm = Boolean(a.permanent);
    const bPerm = Boolean(b.permanent);
    if (aPerm !== bPerm) return aPerm ? -1 : 1;

    const aPin = Boolean(a.pinned);
    const bPin = Boolean(b.pinned);
    if (aPin !== bPin) return aPin ? -1 : 1;

    const aOrder = typeof a.order === "number" ? a.order : undefined;
    const bOrder = typeof b.order === "number" ? b.order : undefined;

    if (aOrder !== undefined && bOrder !== undefined) {
      if (aOrder !== bOrder) return aOrder - bOrder;
    } else if (aOrder !== undefined && bOrder === undefined) {
      return 1;
    } else if (aOrder === undefined && bOrder !== undefined) {
      return -1;
    }

    const aTime = Date.parse(a.lastActiveAt ?? a.last_active_at ?? "0");
    const bTime = Date.parse(b.lastActiveAt ?? b.last_active_at ?? "0");
    return bTime - aTime;
  });
}

export function projectForCwd(cwd: string, projects: Project[]): Project | null {
  const normalizedCwd = normPath(cwd);
  for (const project of projects) {
    const workerFolders = (project.workers ?? [])
      .map((w) => (w?.folder ? normPath(w.folder) : ""))
      .filter(Boolean);
    const candidates = [
      normPath(project.folder),
      ...Object.values(worktreePaths(project.folder, project.layout)).map(normPath),
      ...workerFolders,
    ];
    if (candidates.includes(normalizedCwd)) return project;
  }
  return null;
}

export function worktreePaths(
  folder: string,
  layout?: string,
): {
  codex: string;
  grok: string;
  antigravity: string;
  claude: string;
} {
  const root = cleanFolder(folder);
  const nested = layout === "nested";
  return Object.fromEntries(
    WORKTREE_SUFFIXES.map((suffix) => [
      suffix,
      nested ? `${root}\\${suffix}` : `${root}-${suffix}`,
    ]),
  ) as Record<WorktreeKind, string>;
}
