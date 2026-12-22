import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { withRegistryLock } from "./registry-lock.js";
import { migrateRegistryRow, readRegistryFile, replaceRegistry } from "./registry-writer.js";

/** `%USERPROFILE%\.meridian\projects.json`, shared with the runtime. */
export function defaultProjectRegistryPath(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const home = env.USERPROFILE?.trim() || env.HOME?.trim();
  return home ? join(home, ".meridian", "projects.json") : undefined;
}

/**
 * Why the registry could not be served. There is deliberately no member for
 * "served something else instead": every one of these fails closed.
 */
export type ProjectRegistryFailure =
  | "no-registry-path"
  | "missing"
  | "unreadable"
  | "unparseable"
  | "not-an-array"
  | "row-not-an-object";

/** Machine-readable discriminator on the fail-closed error body. */
export const PROJECT_REGISTRY_ERROR_CODE = "project_registry_unavailable";

/**
 * A registry read that could not produce the real rows. A registry the Bridge
 * cannot read is reported, never replaced by an invented list.
 */
export class ProjectRegistryUnavailableError extends Error {
  readonly failure: ProjectRegistryFailure;
  /** Undefined only for `no-registry-path`, where there was nothing to read. */
  readonly registryPath: string | undefined;

  constructor(
    failure: ProjectRegistryFailure,
    registryPath: string | undefined,
    message: string,
  ) {
    super(message);
    this.name = "ProjectRegistryUnavailableError";
    this.failure = failure;
    this.registryPath = registryPath;
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * Give a new install its empty project list, once, when the Bridge starts. Returns true when the
 * file was created.
 *
 * A missing registry is only ever read as "no projects yet" here, and only when nothing shows the
 * install has been used: no backup of an earlier registry beside it, and `hasProjectData` (the
 * Bridge's saved chats and tasks) says there is none. Otherwise the file is left missing and every
 * read keeps failing closed, because a registry that has gone from a used install was moved,
 * deleted or belongs to another user, and showing that as an empty workspace would invite
 * registering everything again over the top of it. The file is created exclusively, so a registry
 * that appears in the meantime is never replaced. Anything that cannot be checked counts as used.
 */
export async function createRegistryOnFirstRun(
  registryPath: string,
  hasProjectData: () => boolean | Promise<boolean>,
): Promise<boolean> {
  if (await fileExists(registryPath) || await fileExists(`${registryPath}.bak`)) return false;
  if (await hasProjectData()) return false;
  await mkdir(dirname(registryPath), { recursive: true });
  try {
    await writeFile(registryPath, "[]\n", { encoding: "utf8", flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
  return true;
}

/**
 * What the Bridge learns about the install from its project list when it starts. `existingInstall`
 * decides whether settings that changed their default keep the earlier behaviour: it is true for a
 * list with projects, and for a list that is there (or should be) but cannot be served, because
 * only an install that was used can have one. A new install's empty list is false.
 */
export async function readInstallAtStart(
  registryPath: string,
  hasProjectData: () => boolean | Promise<boolean>,
): Promise<{ created: boolean; existingInstall: boolean; error?: unknown }> {
  let created = false;
  try {
    created = await createRegistryOnFirstRun(registryPath, hasProjectData);
    return { created, existingInstall: (await readProjectRegistryRows(registryPath)).length > 0 };
  } catch (error) {
    return { created, existingInstall: error instanceof ProjectRegistryUnavailableError, error };
  }
}

/**
 * True when the Bridge's data folder holds any saved chat or task, which only a registered project
 * can have. A chat index that is missing or an empty object is a new install; one that cannot be
 * read or understood counts as data.
 */
export async function hasSavedProjectData(appDataDir: string): Promise<boolean> {
  const indexPath = join(appDataDir, "project-chat.json");
  try {
    // An index too large to be empty is not worth parsing to find out.
    if ((await stat(indexPath)).size > 64 * 1024) return true;
    const parsed: unknown = JSON.parse(await readFile(indexPath, "utf8"));
    const empty = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) &&
      Object.keys(parsed).length === 0;
    return !empty;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/** One registry row, passed through as the JSON object the file holds. */
export type ProjectRegistryRow = Record<string, unknown>;

/**
 * Read the project registry for the rail, fail-closed. Fresh `readFile` on
 * every call — no cache, because the rail must not keep answering from memory
 * after the file moves out from under it. Validation stops at "a JSON array of
 * JSON objects"; only retired fields are removed.
 */
export async function readProjectRegistryRows(
  registryPath: string | undefined,
): Promise<ProjectRegistryRow[]> {
  if (!registryPath) {
    throw new ProjectRegistryUnavailableError(
      "no-registry-path",
      undefined,
      "Project registry path is unresolved: neither USERPROFILE nor HOME is set.",
    );
  }

  let snapshot = await loadRows(registryPath);
  if (!snapshot.changed) return snapshot.rows;

  // A concurrent pin, reorder or scaffold could have won since our read.
  // Re-read under the same lock as mutations, and never replace an invalid document.
  try {
    await withRegistryLock(registryPath, async () => {
      snapshot = await loadRows(registryPath);
      if (snapshot.changed) {
        await replaceRegistry(registryPath, snapshot.raw, JSON.stringify(snapshot.rows, null, 2));
      }
    }, { waitMs: 0 });
  } catch (error) {
    // A failed read still fails closed. A busy lock or failed write can wait
    // for the next load since the latest validated rows are already clean.
    if (error instanceof ProjectRegistryUnavailableError) throw error;
    console.warn("[bridge] project registry cleanup deferred", error);
  }
  return snapshot.rows;
}

async function loadRows(registryPath: string) {
  let raw: string;
  try {
    raw = await readRegistryFile(registryPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new ProjectRegistryUnavailableError(
        "missing",
        registryPath,
        `Project registry not found at ${registryPath}.`,
      );
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new ProjectRegistryUnavailableError(
      "unreadable",
      registryPath,
      `Project registry at ${registryPath} could not be read: ${detail}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ProjectRegistryUnavailableError(
      "unparseable",
      registryPath,
      `Project registry at ${registryPath} is not valid JSON.`,
    );
  }

  if (!Array.isArray(parsed)) {
    throw new ProjectRegistryUnavailableError(
      "not-an-array",
      registryPath,
      `Project registry at ${registryPath} is not a JSON array.`,
    );
  }

  const rows: ProjectRegistryRow[] = [];
  let changed = false;
  for (const [index, entry] of parsed.entries()) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw new ProjectRegistryUnavailableError(
        "row-not-an-object",
        registryPath,
        `Project registry at ${registryPath} has a non-object row at index ${index}.`,
      );
    }
    const row = entry as Record<string, unknown>;
    if (migrateRegistryRow(row)) changed = true;
    rows.push(row);
  }
  return { raw, rows, changed };
}

/** The row field holding a project's saved preview command. Absent means "detect it from `package.json`". */
export const PREVIEW_COMMAND_FIELD = "preview_command";

/** A project's saved preview command, or undefined when none is set. */
export function projectPreviewCommand(row: ProjectRegistryRow): string | undefined {
  const value = row[PREVIEW_COMMAND_FIELD];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * The two optional booleans the runtime materialises via serde struct
 * defaults when the registry omits them.
 */
export const PROJECT_ROW_DAEMON_DEFAULTS: ProjectRegistryRow = {
  permanent: false,
  pinned: false,
};

/** Recursively order object keys the way Rust's BTreeMap serialiser does. */
function sortJsonKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortJsonKeys);
  }
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      out[key] = sortJsonKeys(source[key]);
    }
    return out;
  }
  return value;
}

/**
 * Reshape a registry row into the bytes the runtime's `/projects` serves: the
 * file's values verbatim plus the `permanent`/`pinned` defaults and BTreeMap
 * key ordering, so the rail parses exactly what it parsed through the proxy.
 */
export function toDaemonProjectRow(row: ProjectRegistryRow): ProjectRegistryRow {
  return sortJsonKeys({ ...PROJECT_ROW_DAEMON_DEFAULTS, ...row }) as ProjectRegistryRow;
}
