/**
 * The one way the Bridge asks a model server anything: a bounded request that
 * connects only to an address checked beforehand. Reading is a GET; loading
 * and unloading a model are POSTs with a small JSON body.
 *
 * - The host name is resolved once per probe, every address it resolves to is
 *   checked, and each request of that probe connects to those addresses and no
 *   others. A name that answers differently a moment later cannot move a
 *   request somewhere unchecked.
 * - A redirect is an answer, never followed: a server must not be able to
 *   point the Bridge (and a key it sends) at another address.
 * - No proxy: each request gets its own agent, which reads no proxy settings.
 * - The whole exchange, not just an idle socket, has one deadline, and the
 *   body is read up to a fixed size.
 * - HTTPS uses the normal certificate checks against the host name.
 */
import { lookup as dnsLookup } from "node:dns";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";

import { BlockedAddressError, isAllowedAddress } from "./address.js";

export const PROBE_TIMEOUT_MS = 1500;
export const PROBE_MAX_BODY_BYTES = 1024 * 1024;

export interface PinnedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

/** Resolves a host name to every address it has. Replaced in tests. */
export type ResolveHost = (hostname: string) => Promise<readonly PinnedAddress[]>;

export const resolveHost: ResolveHost = (hostname) =>
  new Promise((resolve, reject) => {
    dnsLookup(hostname, { all: true }, (error, addresses) => {
      if (error) reject(error);
      else resolve(addresses.map((row) => ({ address: row.address, family: row.family === 6 ? 6 : 4 })));
    });
  });

/**
 * The addresses a probe of `url` may connect to. Null for a literal address,
 * which needs no lookup. Throws `BlockedAddressError` when the literal, or any
 * address the name resolves to, is in a refused range.
 */
export async function pinAddresses(
  url: URL,
  options: { readonly resolve?: ResolveHost; readonly timeoutMs?: number } = {},
): Promise<readonly PinnedAddress[] | null> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) !== 0) {
    if (!isAllowedAddress(host)) throw new BlockedAddressError();
    return null;
  }
  const resolve = options.resolve ?? resolveHost;
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  let timer: NodeJS.Timeout | undefined;
  const addresses = await Promise.race([
    resolve(host),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error("lookup timed out"), { code: "ETIMEDOUT" })), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
  if (addresses.length === 0) throw Object.assign(new Error("host has no address"), { code: "ENOTFOUND" });
  if (addresses.some((row) => !isAllowedAddress(row.address))) throw new BlockedAddressError();
  return addresses;
}

export type GetResult =
  /** 200 with a JSON body. */
  | { readonly kind: "ok"; readonly json: unknown }
  /** Nothing listens on the port. */
  | { readonly kind: "refused" }
  | { readonly kind: "timeout" }
  /** A 3xx answer. Never followed. */
  | { readonly kind: "redirect"; readonly status: number }
  /** 401 or 403. */
  | { readonly kind: "auth"; readonly status: number }
  /** Any other status. */
  | { readonly kind: "http"; readonly status: number }
  /** 200 whose body is not JSON, or is larger than the limit. */
  | { readonly kind: "invalid" }
  /** The connection failed another way (reset, TLS, no route). */
  | { readonly kind: "error"; readonly code: string };

export interface SafeGetOptions {
  /** From `pinAddresses`; null connects to the literal address in the URL. */
  readonly addresses: readonly PinnedAddress[] | null;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  /** Sent as `Authorization: Bearer`. Never logged, never part of a result. */
  readonly apiKey?: string;
}

export interface SafeRequestOptions extends SafeGetOptions {
  readonly method?: "GET" | "POST";
  /** Sent as the JSON body of a POST. */
  readonly body?: unknown;
  /** Ends the request early; the result is then `{ kind: "error", code: "ABORTED" }`. */
  readonly signal?: AbortSignal;
}

function pinnedLookup(addresses: readonly PinnedAddress[]): LookupFunction {
  return (_hostname, options, callback) => {
    if (typeof options === "object" && options !== null && options.all) {
      (callback as (error: null, rows: PinnedAddress[]) => void)(null, [...addresses]);
      return;
    }
    const first = addresses[0]!;
    callback(null, first.address, first.family);
  };
}

function errorCode(error: unknown): string {
  const direct = (error as NodeJS.ErrnoException | undefined)?.code;
  if (typeof direct === "string") return direct;
  // Trying several addresses of one name fails with an AggregateError.
  const nested = (error as { errors?: unknown[] } | undefined)?.errors;
  if (Array.isArray(nested)) {
    const codes = nested.map((item) => (item as NodeJS.ErrnoException | undefined)?.code);
    if (codes.length > 0 && codes.every((code) => code === "ECONNREFUSED")) return "ECONNREFUSED";
    const first = codes.find((code): code is string => typeof code === "string");
    if (first) return first;
  }
  return "EUNKNOWN";
}

/** One bounded GET. Never throws and never follows a redirect. */
export function safeGet(target: string, options: SafeGetOptions): Promise<GetResult> {
  return safeRequest(target, options);
}

/**
 * One bounded request. Never throws and never follows a redirect. A 200 whose
 * body is empty answers `{ kind: "ok", json: null }` for a POST: some servers
 * acknowledge a load or an unload with no body.
 */
export function safeRequest(target: string, options: SafeRequestOptions): Promise<GetResult> {
  const method = options.method ?? "GET";
  const payload = method === "POST" ? Buffer.from(JSON.stringify(options.body ?? {}), "utf8") : null;
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? PROBE_MAX_BODY_BYTES;
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const onAbort = (): void => {
      finish({ kind: "error", code: "ABORTED" });
      req?.destroy();
    };
    const finish = (result: GetResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    let req: ReturnType<typeof httpRequest> | undefined;
    if (options.signal?.aborted) {
      finish({ kind: "error", code: "ABORTED" });
      return;
    }

    let url: URL;
    try {
      url = new URL(target);
    } catch {
      finish({ kind: "error", code: "EINVAL" });
      return;
    }
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    const headers: Record<string, string> = { Accept: "application/json" };
    if (options.apiKey) headers.Authorization = `Bearer ${options.apiKey}`;
    if (payload) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(payload.length);
    }

    const request = send(url, {
      method,
      headers,
      // A fresh agent per request: no proxy settings, no connection reuse.
      agent: false,
      ...(options.addresses ? { lookup: pinnedLookup(options.addresses) } : {}),
    });
    req = request;
    options.signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      finish({ kind: "timeout" });
      request.destroy();
    }, timeoutMs);

    request.on("error", (error) => {
      const code = errorCode(error);
      finish(code === "ECONNREFUSED" ? { kind: "refused" } : code === "ETIMEDOUT" ? { kind: "timeout" } : { kind: "error", code });
    });
    request.on("response", (res: IncomingMessage) => {
      const status = res.statusCode ?? 0;
      if (status !== 200) {
        res.resume();
        request.destroy();
        if (status >= 300 && status < 400) finish({ kind: "redirect", status });
        else if (status === 401 || status === 403) finish({ kind: "auth", status });
        else finish({ kind: "http", status });
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > maxBytes) {
          finish({ kind: "invalid" });
          request.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.on("error", () => finish({ kind: "error", code: "EBODY" }));
      res.on("end", () => {
        if (payload && total === 0) {
          finish({ kind: "ok", json: null });
          return;
        }
        try {
          finish({ kind: "ok", json: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown });
        } catch {
          finish({ kind: "invalid" });
        }
      });
    });
    request.end(payload ?? undefined);
  });
}
