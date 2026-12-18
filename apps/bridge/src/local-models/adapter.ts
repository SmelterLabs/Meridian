/**
 * What every runtime adapter implements, the per-probe request cache they
 * share, and the parsing rules for anything a server says.
 *
 * A server's answer is untrusted text. Only model ids, display names, a
 * version string and token counts survive, each checked for type, length and
 * control characters; nothing else in a body is kept or returned.
 */
import type {
  LocalModel,
  LocalRuntimeCapabilities,
  LocalRuntimeKind,
} from "../../../../shared/contracts/local-models.js";
import type { GetResult } from "./http.js";

export type { LocalModel, LocalRuntimeCapabilities, LocalRuntimeKind };

export interface RuntimeIdentity {
  /** The runtime's own name, as shown to the user. */
  readonly runtime: string;
  readonly version: string | null;
  readonly capabilities: LocalRuntimeCapabilities;
}

export interface RuntimeAdapter {
  readonly kind: LocalRuntimeKind;
  /** Recognise the server from what it answers. Null when it is not this runtime. */
  identify(client: ProbeClient): Promise<RuntimeIdentity | null>;
  /** The server's models. Null when its model list could not be read. */
  listModels(client: ProbeClient): Promise<LocalModel[] | null>;
}

export const NO_CAPABILITIES: LocalRuntimeCapabilities = { canLoad: false, canUnload: false, loadsOnRequest: false };

/** The requests of one probe of one server. Each path is fetched at most once. */
export class ProbeClient {
  private readonly cache = new Map<string, Promise<GetResult>>();
  private readonly outcomes: GetResult[] = [];

  constructor(
    /** Scheme, host, port and any path prefix in front of `/v1`. */
    private readonly root: string,
    /** The OpenAI-compatible base URL. */
    private readonly openaiBase: string,
    private readonly fetch: (url: string) => Promise<GetResult>,
  ) {}

  /** A path on the server's root, such as `/api/version`. */
  get(path: string): Promise<GetResult> {
    return this.fetchOnce(this.root + path);
  }

  /** A path under the OpenAI-compatible base, such as `/models`. */
  openai(path: string): Promise<GetResult> {
    return this.fetchOnce(this.openaiBase + path);
  }

  /** Every answer this probe has had so far. */
  results(): readonly GetResult[] {
    return this.outcomes;
  }

  private fetchOnce(url: string): Promise<GetResult> {
    let pending = this.cache.get(url);
    if (!pending) {
      pending = this.fetch(url).then((result) => {
        this.outcomes.push(result);
        return result;
      });
      this.cache.set(url, pending);
    }
    return pending;
  }
}

export const MAX_MODELS = 500;
const MAX_ID_LENGTH = 512;
const MAX_NAME_LENGTH = 256;
const MAX_VERSION_LENGTH = 64;
const MAX_CONTEXT_TOKENS = 100_000_000;

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function cleanText(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (text.length === 0 || text.length > maxLength || hasControlCharacter(text)) return null;
  return text;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The JSON object of a 200 answer, else null. */
export function okRecord(result: GetResult): Record<string, unknown> | null {
  return result.kind === "ok" && isRecord(result.json) ? result.json : null;
}

/** The records of an array field; anything that is not a record is dropped. Null when the field is not an array. */
export function recordList(value: unknown): Record<string, unknown>[] | null {
  return Array.isArray(value) ? value.filter(isRecord) : null;
}

export const cleanModelId = (value: unknown): string | null => cleanText(value, MAX_ID_LENGTH);
export const cleanName = (value: unknown): string | null => cleanText(value, MAX_NAME_LENGTH);
export const cleanVersion = (value: unknown): string | null => cleanText(value, MAX_VERSION_LENGTH);

/** A token count, when the value is a believable positive whole number. */
export function cleanContext(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= MAX_CONTEXT_TOKENS
    ? value
    : null;
}

/** Collects models by id: the first row with an id wins, and the list stops at `MAX_MODELS`. */
export function collectModels(rows: Iterable<LocalModel | null>): LocalModel[] {
  const byId = new Map<string, LocalModel>();
  for (const row of rows) {
    if (row === null || byId.has(row.id)) continue;
    byId.set(row.id, row);
    if (byId.size >= MAX_MODELS) break;
  }
  return [...byId.values()];
}
