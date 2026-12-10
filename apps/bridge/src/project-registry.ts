import { readFile } from "node:fs/promises";
import { join } from "node:path";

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
  | "row-not-an-object"
  | "corrupt-schema";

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

/** One registry row, passed through as the JSON object the file holds. */
export type ProjectRegistryRow = Record<string, unknown>;

/**
 * Read the project registry for the rail, fail-closed. Fresh `readFile` on
 * every call — no cache, because the rail must not keep answering from memory
 * after the file moves out from under it. Validation stops at "a JSON array of
 * JSON objects"; rows travel verbatim.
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

  let raw: string;
  try {
    raw = await readFile(registryPath, "utf8");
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
  for (const [index, entry] of parsed.entries()) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw new ProjectRegistryUnavailableError(
        "row-not-an-object",
        registryPath,
        `Project registry at ${registryPath} has a non-object row at index ${index}.`,
      );
    }
    const row = entry as Record<string, unknown>;
    if ("workers" in row && row.workers !== undefined) {
      if (!Array.isArray(row.workers)) {
        throw new ProjectRegistryUnavailableError(
          "corrupt-schema",
          registryPath,
          `Project registry at ${registryPath} has corrupt workers at index ${index}: expected array or omitted, got ${row.workers === null ? "null" : typeof row.workers}.`,
        );
      }
      for (const [wIndex, worker] of row.workers.entries()) {
        if (worker === null || typeof worker !== "object" || Array.isArray(worker)) {
          throw new ProjectRegistryUnavailableError(
            "corrupt-schema",
            registryPath,
            `Project registry at ${registryPath} has non-object worker at index ${index}.${wIndex}.`,
          );
        }
      }
    }
    if ("fleet_order" in row && row.fleet_order !== undefined && !Array.isArray(row.fleet_order)) {
      throw new ProjectRegistryUnavailableError(
        "corrupt-schema",
        registryPath,
        `Project registry at ${registryPath} has corrupt fleet_order at index ${index}: expected array or omitted.`,
      );
    }
    if ("fleet_disabled" in row && row.fleet_disabled !== undefined && !Array.isArray(row.fleet_disabled)) {
      throw new ProjectRegistryUnavailableError(
        "corrupt-schema",
        registryPath,
        `Project registry at ${registryPath} has corrupt fleet_disabled at index ${index}: expected array or omitted.`,
      );
    }
    if ("seat_eligibility" in row && row.seat_eligibility !== undefined && !Array.isArray(row.seat_eligibility)) {
      throw new ProjectRegistryUnavailableError(
        "corrupt-schema",
        registryPath,
        `Project registry at ${registryPath} has corrupt seat_eligibility at index ${index}: expected array or omitted.`,
      );
    }
    rows.push(row as ProjectRegistryRow);
  }
  return rows;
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
