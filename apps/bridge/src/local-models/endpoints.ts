/**
 * The model servers a user added: `local-endpoints.json` in the Bridge's data
 * folder, replaced atomically.
 *
 * A row holds an id, a name, a base URL and, when the server wants a key, the
 * name of the environment variable that holds it. The key itself is never
 * written here, returned by a route or logged: the Bridge reads the variable
 * only at the moment it sends a request to that server. Only variables with
 * Meridian's own prefix can be named, so a row can never point at another
 * secret of this computer.
 */
import { randomUUID } from "node:crypto";
import { copyFile, readFile } from "node:fs/promises";
import { join } from "node:path";

import { replaceFileAtomic } from "../atomic-file.js";
import { BlockedAddressError, EndpointUrlError, mayCarryKey, normalizeBaseUrl } from "./address.js";

export const LOCAL_ENDPOINTS_FILE = "local-endpoints.json";
export const MAX_LOCAL_ENDPOINTS = 32;

export interface StoredEndpoint {
  readonly id: string;
  readonly name: string;
  readonly baseUrl: string;
  readonly apiKeyEnv: string | null;
}

/** The file is there and could not be read. The message is shown to the user. */
export class LocalEndpointsUnreadableError extends Error {}

/** A `PUT /models/local/endpoints` body that cannot be saved. The message is shown to the user. */
export class LocalEndpointsInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LocalEndpointsInputError";
  }
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** How the name of a variable that holds a model server's key begins. */
export const LOCAL_MODEL_KEY_PREFIX = "MERIDIAN_LOCAL_MODEL_";
const KEY_VARIABLE_PATTERN = new RegExp(`^${LOCAL_MODEL_KEY_PREFIX}[A-Z0-9_]{1,107}$`);
const ROW_KEYS = new Set(["id", "name", "baseUrl", "apiKeyEnv"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** True for a variable a model server's key may be read from. Every place that reads or names one asks this. */
export function isLocalModelKeyVariable(name: string): boolean {
  return KEY_VARIABLE_PATTERN.test(name);
}

function parseName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim();
  return name.length > 0 && name.length <= 128 && !/[\u0000-\u001f\u007f]/.test(name) ? name : null;
}

/** The variable that holds a server's key, checked, or null when the row names none. The value is never repeated: it may be a key. */
function parseKeyVariable(value: unknown, baseUrl: string, where: string): string | null {
  if (value === undefined || value === null || value === "") return null;
  const name = typeof value === "string" ? value.trim() : "";
  if (!isLocalModelKeyVariable(name)) {
    throw new LocalEndpointsInputError(
      `${where}: the API key is given as the name of an environment variable that starts with ${LOCAL_MODEL_KEY_PREFIX} ` +
        "(then capital letters, digits and underscores), not the key itself.",
    );
  }
  if (!mayCarryKey(new URL(baseUrl))) {
    throw new LocalEndpointsInputError(
      `${where}: a server with an API key needs an https:// address, unless it is this computer or a private network address such as 192.168.1.20. ` +
        "Otherwise the key would be sent unencrypted.",
    );
  }
  return name;
}

/** One row, checked. `where` names it in the message when it is refused. */
function parseRow(raw: unknown, where: string): { id: string | null; name: string; baseUrl: string; apiKeyEnv: string | null } {
  if (!isRecord(raw)) throw new LocalEndpointsInputError(`${where} must be an object.`);
  const unknown = Object.keys(raw).find((key) => !ROW_KEYS.has(key));
  if (unknown !== undefined) throw new LocalEndpointsInputError(`${where} has an unknown field "${unknown}".`);
  let id: string | null = null;
  if (raw.id !== undefined && raw.id !== null) {
    if (typeof raw.id !== "string" || !ID_PATTERN.test(raw.id)) {
      throw new LocalEndpointsInputError(`${where} has an invalid id.`);
    }
    id = raw.id;
  }
  const name = parseName(raw.name);
  if (name === null) throw new LocalEndpointsInputError(`${where} needs a name of up to 128 characters.`);
  let baseUrl: string;
  try {
    baseUrl = normalizeBaseUrl(raw.baseUrl);
  } catch (error) {
    if (error instanceof EndpointUrlError || error instanceof BlockedAddressError) {
      throw new LocalEndpointsInputError(`${where}: ${error.message}`);
    }
    throw error;
  }
  return { id, name, baseUrl, apiKeyEnv: parseKeyVariable(raw.apiKeyEnv, baseUrl, where) };
}

/** Checks a whole replacement list. Rows without an id get a new one. */
export function parseEndpointsUpdate(body: unknown, newId: () => string = () => `ep-${randomUUID().slice(0, 8)}`): StoredEndpoint[] {
  if (!isRecord(body) || !Array.isArray(body.endpoints)) {
    throw new LocalEndpointsInputError('The body must be { "endpoints": [...] }.');
  }
  if (Object.keys(body).some((key) => key !== "endpoints")) {
    throw new LocalEndpointsInputError('The body must hold only "endpoints".');
  }
  if (body.endpoints.length > MAX_LOCAL_ENDPOINTS) {
    throw new LocalEndpointsInputError(`At most ${MAX_LOCAL_ENDPOINTS} endpoints can be saved.`);
  }
  const ids = new Set<string>();
  const urls = new Set<string>();
  const rows = body.endpoints.map((raw, index) => parseRow(raw, `Endpoint ${index + 1}`));
  for (const row of rows) {
    if (row.id !== null) {
      if (ids.has(row.id)) throw new LocalEndpointsInputError(`Two endpoints share the id "${row.id}".`);
      ids.add(row.id);
    }
    const key = row.baseUrl.toLowerCase();
    if (urls.has(key)) throw new LocalEndpointsInputError(`Two endpoints share the address ${row.baseUrl}.`);
    urls.add(key);
  }
  return rows.map((row) => {
    let id = row.id;
    while (id === null || (row.id === null && ids.has(id))) id = newId();
    ids.add(id);
    return { id, name: row.name, baseUrl: row.baseUrl, apiKeyEnv: row.apiKeyEnv };
  });
}

export interface LocalEndpointStoreOptions {
  readonly log?: (message: string) => void;
}

type InspectedEndpoints =
  | { readonly kind: "missing"; readonly endpoints: StoredEndpoint[] }
  | { readonly kind: "unreadable"; readonly code: string; readonly endpoints: StoredEndpoint[] }
  | { readonly kind: "damaged"; readonly endpoints: StoredEndpoint[] }
  | { readonly kind: "ok"; readonly endpoints: StoredEndpoint[]; readonly skipped: number };

export class LocalEndpointStore {
  readonly path: string;
  private readonly log: (message: string) => void;
  /** Writes run one after another, so two saves cannot interleave their temp files. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(appDataDir: string, options: LocalEndpointStoreOptions = {}) {
    this.path = join(appDataDir, LOCAL_ENDPOINTS_FILE);
    this.log = options.log ?? ((message) => console.warn(message));
  }

  private async inspect(options: { readonly quiet?: boolean } = {}): Promise<InspectedEndpoints> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "error";
      if (code === "ENOENT") return { kind: "missing", endpoints: [] };
      if (!options.quiet) this.log(`[bridge] local endpoints file could not be read (${code})`);
      return { kind: "unreadable", code, endpoints: [] };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.endpoints)) {
      if (!options.quiet) {
        this.log("[bridge] local endpoints file is not a list of endpoints; it is ignored until it is saved again");
      }
      return { kind: "damaged", endpoints: [] };
    }
    const kept: StoredEndpoint[] = [];
    const ids = new Set<string>();
    let skipped = 0;
    for (const raw of parsed.endpoints) {
      try {
        const row = parseRow(isRecord(raw) ? { ...raw, apiKeyEnv: null } : raw, "A saved endpoint");
        if (row.id === null || ids.has(row.id)) throw new LocalEndpointsInputError("A saved endpoint has no usable id.");
        ids.add(row.id);
        if (kept.length >= MAX_LOCAL_ENDPOINTS) {
          skipped += 1;
          if (!options.quiet) this.log("[bridge] a saved local endpoint was skipped because the list is full");
          continue;
        }
        kept.push({ id: row.id, name: row.name, baseUrl: row.baseUrl, apiKeyEnv: this.savedKeyVariable(raw, row.baseUrl, options.quiet) });
      } catch (error) {
        if (!(error instanceof LocalEndpointsInputError)) throw error;
        skipped += 1;
        if (!options.quiet) this.log("[bridge] a saved local endpoint was skipped because it is not valid");
      }
    }
    return { kind: "ok", endpoints: kept, skipped };
  }

  /**
   * The saved endpoints. A missing file is an empty list. A row that no longer
   * passes the checks is left out, and so is a file that cannot be read as a
   * list: detection of the default ports must not depend on this file. A row
   * whose key variable is not one that may be used (an earlier version took any
   * name) is kept without it: the server stays listed, and no key is sent.
   */
  async list(): Promise<StoredEndpoint[]> {
    return (await this.inspect()).endpoints;
  }

  private savedKeyVariable(raw: unknown, baseUrl: string, quiet = false): string | null {
    try {
      return parseKeyVariable((raw as Record<string, unknown>).apiKeyEnv, baseUrl, "A saved endpoint");
    } catch (error) {
      if (!(error instanceof LocalEndpointsInputError)) throw error;
      if (!quiet) {
        this.log("[bridge] a saved local endpoint is used without its API key: the variable's name or the address is not allowed for one");
      }
      return null;
    }
  }

  /** Replaces the whole list. Refuses to overwrite an unreadable file; backs up a damaged or partial one first. */
  replace(endpoints: readonly StoredEndpoint[]): Promise<void> {
    const run = this.queue.then(async () => {
      const existing = await this.inspect({ quiet: true });
      if (existing.kind === "unreadable") {
        throw new LocalEndpointsUnreadableError(
          `Meridian could not read ${LOCAL_ENDPOINTS_FILE} in its data folder, so it did not save over it. Try again in a moment.`,
        );
      }
      if (existing.kind === "damaged" || (existing.kind === "ok" && existing.skipped > 0)) {
        // Keep what was there: it may be a hand-edited file with a typo or an entry that failed validation.
        await copyFile(this.path, `${this.path}.bak`);
        this.log(`[bridge] kept a copy of ${LOCAL_ENDPOINTS_FILE} at ${LOCAL_ENDPOINTS_FILE}.bak before saving`);
      }
      await replaceFileAtomic(this.path, `${JSON.stringify({ version: 1, endpoints }, null, 2)}\n`, {
        ensureDir: true,
        description: "The local endpoints file",
      });
    });
    this.queue = run.catch(() => undefined);
    return run;
  }
}
