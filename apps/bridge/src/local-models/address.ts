/**
 * Which addresses a model-server probe may contact, and how a base URL is read.
 *
 * A base URL is typed by the user and then fetched by the Bridge, so it is
 * treated as untrusted: only plain HTTP(S) URLs without credentials, and never
 * an address in a range that exists to reach something other than a server the
 * user runs (link-local, where cloud metadata services live, multicast,
 * unspecified, broadcast and reserved space).
 */
import { BlockList, isIP } from "node:net";

export class EndpointUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EndpointUrlError";
  }
}

/** The address is in a range probes never contact. */
export class BlockedAddressError extends Error {
  constructor() {
    super("Endpoint address is not supported.");
    this.name = "BlockedAddressError";
  }
}

const BLOCKED_V4 = new BlockList();
BLOCKED_V4.addSubnet("0.0.0.0", 8, "ipv4"); // unspecified, "this network"
BLOCKED_V4.addSubnet("169.254.0.0", 16, "ipv4"); // link-local
BLOCKED_V4.addSubnet("224.0.0.0", 4, "ipv4"); // multicast
BLOCKED_V4.addSubnet("240.0.0.0", 4, "ipv4"); // reserved, broadcast included

const LOOPBACK_V4 = new BlockList();
LOOPBACK_V4.addSubnet("127.0.0.0", 8, "ipv4");

/** Networks a person runs themselves: the private ranges, and the shared range a tailnet gives its devices. */
const PRIVATE_V4 = new BlockList();
PRIVATE_V4.addSubnet("10.0.0.0", 8, "ipv4");
PRIVATE_V4.addSubnet("172.16.0.0", 12, "ipv4");
PRIVATE_V4.addSubnet("192.168.0.0", 16, "ipv4");
PRIVATE_V4.addSubnet("100.64.0.0", 10, "ipv4");

/** `[::1]` → `::1`; anything else unchanged. */
function unbracket(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

/** The canonical text of an IPv6 address, or null when it is not one. */
function canonicalV6(address: string): string | null {
  if (isIP(address) !== 6) return null;
  try {
    // A zone id (`fe80::1%eth0`) is not valid in a URL host; drop it for classification.
    return unbracket(new URL(`http://[${address.split("%")[0]}]/`).hostname).toLowerCase();
  } catch {
    return null;
  }
}

/** The IPv4 address inside an IPv4-mapped IPv6 address (`::ffff:a9fe:a9fe`), or null. */
function mappedV4(canonical: string): string | null {
  const match = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
  if (!match) return null;
  const high = Number.parseInt(match[1]!, 16);
  const low = Number.parseInt(match[2]!, 16);
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
}

/** False for link-local, multicast, unspecified, broadcast and reserved addresses, and for text that is no address. */
export function isAllowedAddress(address: string): boolean {
  const host = unbracket(address);
  if (isIP(host) === 4) return !BLOCKED_V4.check(host, "ipv4");
  const canonical = canonicalV6(host);
  if (canonical === null) return false;
  const v4 = mappedV4(canonical);
  if (v4 !== null) return !BLOCKED_V4.check(v4, "ipv4");
  if (canonical === "::") return false; // unspecified
  if (/^fe[89ab][0-9a-f](?::|$)/.test(canonical)) return false; // link-local fe80::/10
  if (/^ff[0-9a-f]{2}(?::|$)/.test(canonical)) return false; // multicast ff00::/8
  return true;
}

export function isLoopbackAddress(address: string): boolean {
  const host = unbracket(address);
  if (isIP(host) === 4) return LOOPBACK_V4.check(host, "ipv4");
  const canonical = canonicalV6(host);
  if (canonical === null) return false;
  const v4 = mappedV4(canonical);
  return v4 !== null ? LOOPBACK_V4.check(v4, "ipv4") : canonical === "::1";
}

/** True when the URL names this computer: `localhost` or a loopback address. */
export function isLoopbackUrl(url: URL): boolean {
  const host = unbracket(url.hostname).toLowerCase();
  return host === "localhost" || isLoopbackAddress(host);
}

/** True for an address on a private network or a tailnet, in IPv4 or IPv6 (`fc00::/7`). */
export function isPrivateAddress(address: string): boolean {
  const host = unbracket(address);
  if (isIP(host) === 4) return PRIVATE_V4.check(host, "ipv4");
  const canonical = canonicalV6(host);
  if (canonical === null) return false;
  const v4 = mappedV4(canonical);
  return v4 !== null ? PRIVATE_V4.check(v4, "ipv4") : /^f[cd][0-9a-f]{2}:/.test(canonical);
}

/**
 * Whether an API key may be sent to this URL: over HTTPS anywhere, over plain
 * HTTP only to this computer or to a literal private address. A host name says
 * nothing about where it leads, and may lead elsewhere later, so one other than
 * `localhost` needs HTTPS.
 */
export function mayCarryKey(url: URL): boolean {
  return url.protocol === "https:" || isLoopbackUrl(url) || isPrivateAddress(url.hostname);
}

const INVALID_URL = "Enter an HTTP(S) base URL without credentials, query or fragment.";

/**
 * Checks a base URL and returns it without a trailing slash. A literal address
 * is checked here, so an unsupported one is refused even while the server is
 * off; a host name is checked when it is resolved for a probe.
 */
export function normalizeBaseUrl(value: unknown): string {
  if (typeof value !== "string") throw new EndpointUrlError(INVALID_URL);
  const text = value.trim();
  if (text.length === 0 || text.length > 2048 || /[\s\\\u0000-\u001f\u007f]/.test(text)) {
    throw new EndpointUrlError(INVALID_URL);
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new EndpointUrlError(INVALID_URL);
  }
  const authority = text.split("://")[1]?.split("/")[0] ?? "";
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.hostname.length === 0 ||
    url.username !== "" || url.password !== "" || authority.includes("@") ||
    url.search !== "" || url.hash !== "" || text.includes("?") || text.includes("#") ||
    url.port === "0"
  ) {
    throw new EndpointUrlError(INVALID_URL);
  }
  const host = unbracket(url.hostname);
  if (isIP(host) !== 0 && !isAllowedAddress(host)) throw new BlockedAddressError();
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
}

export interface EndpointPaths {
  /** Scheme, host and port, plus any path prefix in front of `/v1`. Native APIs hang off this. */
  readonly root: string;
  /** The OpenAI-compatible base: the URL as given, or with `/v1` added to a bare host. */
  readonly openaiBase: string;
}

/** Splits a normalized base URL into the server's root and its OpenAI-compatible base. */
export function endpointPaths(baseUrl: string): EndpointPaths {
  const url = new URL(baseUrl);
  const origin = `${url.protocol}//${url.host}`;
  const path = url.pathname.replace(/\/+$/, "");
  if (path === "") return { root: origin, openaiBase: `${origin}/v1` };
  return { root: origin + path.replace(/\/v1$/i, ""), openaiBase: origin + path };
}
