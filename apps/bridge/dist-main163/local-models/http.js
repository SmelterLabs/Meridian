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
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { BlockedAddressError, isAllowedAddress } from "./address.js";
export const PROBE_TIMEOUT_MS = 1500;
export const PROBE_MAX_BODY_BYTES = 1024 * 1024;
export const resolveHost = (hostname) => new Promise((resolve, reject) => {
    dnsLookup(hostname, { all: true }, (error, addresses) => {
        if (error)
            reject(error);
        else
            resolve(addresses.map((row) => ({ address: row.address, family: row.family === 6 ? 6 : 4 })));
    });
});
/**
 * The addresses a probe of `url` may connect to. Null for a literal address,
 * which needs no lookup. Throws `BlockedAddressError` when the literal, or any
 * address the name resolves to, is in a refused range.
 */
export async function pinAddresses(url, options = {}) {
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (isIP(host) !== 0) {
        if (!isAllowedAddress(host))
            throw new BlockedAddressError();
        return null;
    }
    const resolve = options.resolve ?? resolveHost;
    const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
    let timer;
    const addresses = await Promise.race([
        resolve(host),
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(Object.assign(new Error("lookup timed out"), { code: "ETIMEDOUT" })), timeoutMs);
        }),
    ]).finally(() => clearTimeout(timer));
    if (addresses.length === 0)
        throw Object.assign(new Error("host has no address"), { code: "ENOTFOUND" });
    if (addresses.some((row) => !isAllowedAddress(row.address)))
        throw new BlockedAddressError();
    return addresses;
}
function pinnedLookup(addresses) {
    return (_hostname, options, callback) => {
        if (typeof options === "object" && options !== null && options.all) {
            callback(null, [...addresses]);
            return;
        }
        const first = addresses[0];
        callback(null, first.address, first.family);
    };
}
function errorCode(error) {
    const direct = error?.code;
    if (typeof direct === "string")
        return direct;
    // Trying several addresses of one name fails with an AggregateError.
    const nested = error?.errors;
    if (Array.isArray(nested)) {
        const codes = nested.map((item) => item?.code);
        if (codes.length > 0 && codes.every((code) => code === "ECONNREFUSED"))
            return "ECONNREFUSED";
        const first = codes.find((code) => typeof code === "string");
        if (first)
            return first;
    }
    return "EUNKNOWN";
}
/** One bounded GET. Never throws and never follows a redirect. */
export function safeGet(target, options) {
    return safeRequest(target, options);
}
/**
 * One bounded request. Never throws and never follows a redirect. A 200 whose
 * body is empty answers `{ kind: "ok", json: null }` for a POST: some servers
 * acknowledge a load or an unload with no body.
 */
export function safeRequest(target, options) {
    const method = options.method ?? "GET";
    const payload = method === "POST" ? Buffer.from(JSON.stringify(options.body ?? {}), "utf8") : null;
    const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
    const maxBytes = options.maxBytes ?? PROBE_MAX_BODY_BYTES;
    return new Promise((resolve) => {
        let settled = false;
        let timer;
        const onAbort = () => {
            finish({ kind: "error", code: "ABORTED" });
            req?.destroy();
        };
        const finish = (result) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            options.signal?.removeEventListener("abort", onAbort);
            resolve(result);
        };
        let req;
        if (options.signal?.aborted) {
            finish({ kind: "error", code: "ABORTED" });
            return;
        }
        let url;
        try {
            url = new URL(target);
        }
        catch {
            finish({ kind: "error", code: "EINVAL" });
            return;
        }
        const send = url.protocol === "https:" ? httpsRequest : httpRequest;
        const headers = { Accept: "application/json" };
        if (options.apiKey)
            headers.Authorization = `Bearer ${options.apiKey}`;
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
        request.on("response", (res) => {
            const status = res.statusCode ?? 0;
            if (status !== 200) {
                res.resume();
                request.destroy();
                if (status >= 300 && status < 400)
                    finish({ kind: "redirect", status });
                else if (status === 401 || status === 403)
                    finish({ kind: "auth", status });
                else
                    finish({ kind: "http", status });
                return;
            }
            const chunks = [];
            let total = 0;
            res.on("data", (chunk) => {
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
                    finish({ kind: "ok", json: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
                }
                catch {
                    finish({ kind: "invalid" });
                }
            });
        });
        request.end(payload ?? undefined);
    });
}
//# sourceMappingURL=http.js.map