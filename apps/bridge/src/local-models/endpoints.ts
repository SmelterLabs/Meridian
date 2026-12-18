/**
 * The model servers a user added: `local-endpoints.json` in the Bridge's data
 * folder, replaced atomically.
 *
 * A row holds an id, a name, a base URL and, when the server wants a key, the
 * name of the environment variable that holds it. The key itself is never
 * written here, returned by a route or logged: the Bridge reads the variable
 * only at the moment it sends a request to that server.
 */
import { randomUUID } from "node:crypto";
import { copyFile, readFile } from "node:fs/promises";
import { join } from "node:path";

import { replaceFileAtomic } from "../atomic-file.js";
import { BlockedAddressError, EndpointUrlError, normalizeBaseUrl } from "./address.js";

export const LOCAL_ENDPOINTS_FILE = "local-endpoints.json";
export const MAX_LOCAL_ENDPOINTS = 32;

export interface StoredEndpoint {
  readonly id: string;
  readonly name: string;
  readonly baseUrl: string;
  readonly apiKeyEnv: string | null;
}

/** A `PUT /models/local/endpoints` body that cannot be saved. The message is shown to the user. */
export class LocalEndpointsInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LocalEndpointsInputError";
  }
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const ROW_KEYS = new Set(["id", "name", "baseUrl", "apiKeyEnv"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim();
  return name.length > 0 && name.length <= 128 && !/[\u0000-\u001f\u007f]/.test(name) ? name : null;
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
  let apiKeyEnv: string | null = null;
  if (raw.apiKeyEnv !== undefined && raw.apiKeyEnv !== null && raw.apiKeyEnv !== "") {
    if (typeof raw.apiKeyEnv !== "string" || !ENV_NAME_PATTERN.test(raw.apiKeyEnv.trim())) {
      throw new LocalEndpointsInputError(
        `${where}: the API key is given as the name of an environment variable (letters, digits and underscores), not the key itself.`,
      );
    }
    apiKeyEnv = raw.apiKeyEnv.trim();
  }
  return { id, name, baseUrl, apiKeyEnv };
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
  // Ids are compared without case: an endpoint's OpenCode provider id is its id in lower case.
  const ids = new Set<string>();
  const urls = new Set<string>();
  const rows = body.endpoints.map((raw, index) => parseRow(raw, `Endpoint ${index + 1}`));
  for (const row of rows) {
    if (row.id !== null) {
      if (ids.has(row.id.toLowerCase())) throw new LocalEndpointsInputError(`Two endpoints share the id "${row.id}".`);
      ids.add(row.id.toLowerCase());
    }
    const key = row.baseUrl.toLowerCase();
    if (urls.has(key)) throw new LocalEndpointsInputError(`Two endpoints share the address ${row.baseUrl}.`);
    urls.add(key);
  }
  return rows.map((row) => {
    let id = row.id;
    while (id === null || (row.id === null && ids.has(id.toLowerCase()))) id = newId();
    ids.add(id.toLowerCase());
    return { id, name: row.name, baseUrl: row.baseUrl, apiKeyEnv: row.apiKeyEnv };
  });
}

export interface LocalEndpointStoreOptions {
  readonly log?: (message: string) => void;
}

export class LocalEndpointStore {
  readonly path: string;
  private readonly log: (message: string) => void;
  /** Writes run one after another, so two saves cannot interleave their temp files. */
  private queue: Promise<unknown> = Promise.resolve();
  /** The live file could not be read as a list; the next save keeps a copy of it first. */
  private unreadable = false;

  constructor(appDataDir: string, options: LocalEndpointStoreOptions = {}) {
    this.path = join(appDataDir, LOCAL_ENDPOINTS_FILE);
    this.log = options.log ?? ((message) => console.warn(message));
  }

  /**
   * The saved endpoints. A missing file is an empty list. A row that no longer
   * passes the checks is left out, and so is a file that cannot be read as a
   * list: detection of the default ports must not depend on this file.
   */
  async list(): Promise<StoredEndpoint[]> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.unreadable = false;
        return [];
      }
      this.log(`[bridge] local endpoints file could not be read (${(error as NodeJS.ErrnoException).code ?? "error"})`);
      return [];
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.endpoints)) {
      this.unreadable = true;
      this.log("[bridge] local endpoints file is not a list of endpoints; it is ignored until it is saved again");
      return [];
    }
    this.unreadable = false;
    const kept: StoredEndpoint[] = [];
    const ids = new Set<string>();
    for (const raw of parsed.endpoints.slice(0, MAX_LOCAL_ENDPOINTS)) {
      try {
        const row = parseRow(raw, "A saved endpoint");
        if (row.id === null || ids.has(row.id.toLowerCase())) throw new LocalEndpointsInputError("A saved endpoint has no usable id.");
        ids.add(row.id.toLowerCase());
        kept.push({ id: row.id, name: row.name, baseUrl: row.baseUrl, apiKeyEnv: row.apiKeyEnv });
      } catch (error) {
        if (!(error instanceof LocalEndpointsInputError)) throw error;
        this.log("[bridge] a saved local endpoint was skipped because it is not valid");
      }
    }
    return kept;
  }

  /** Replaces the whole list. */
  replace(endpoints: readonly StoredEndpoint[]): Promise<void> {
    const run = this.queue.then(async () => {
      if (this.unreadable) {
        // Keep what was there: it may be a hand-edited file with one typo in it.
        await copyFile(this.path, `${this.path}.bak`).catch(() => undefined);
        this.unreadable = false;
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
