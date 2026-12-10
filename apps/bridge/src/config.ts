import { isAbsolute, join, resolve } from "node:path";

export const SERVICE_NAME = "meridian-bridge";
export const SERVICE_VERSION = "0.2.0";
declare const __MERIDIAN_BRIDGE_BUILD__:
  | { buildSha: string; buildDate: string; dirty: boolean; uiSourceSha: string; bridgeSourceSha: string }
  | undefined;
/**
 * Replaced by the build command (`scripts/stamp-build.mjs`); source/dev runs
 * report missing provenance. `uiSourceSha` and `bridgeSourceSha` are the last
 * commits that changed `apps/ui` and `apps/bridge` as of the build's commit;
 * the title bar uses them to tell a stale Bridge from a UI-only release.
 */
export const BUILD_IDENTITY = typeof __MERIDIAN_BRIDGE_BUILD__ !== "undefined" ? __MERIDIAN_BRIDGE_BUILD__ :
  { buildSha: "unstamped", buildDate: "unstamped", dirty: "unstamped", uiSourceSha: "unstamped", bridgeSourceSha: "unstamped" };

/** Default bind: loopback only. Override host/port via env without widening the default. */
export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 8740;

/** Browser origins allowed to call the Bridge cross-origin (the vite dev server and the runtime's own page). */
export const DEFAULT_ALLOWED_ORIGINS = [
  "http://127.0.0.1:8740", "http://localhost:8740",
  "http://127.0.0.1:8750", "http://localhost:8750",
  "http://localhost:1420", "http://127.0.0.1:1420",
] as const;

/** Max JSON request body size (bytes) for Bridge-owned routes. */
export const DEFAULT_MAX_BODY_BYTES = 64 * 1024;

export const DAEMON_TOKEN_FILENAME = "daemon-token";

/**
 * The one public origin a loopback reverse proxy (Tailscale Serve) presents the
 * cockpit under, e.g. `https://cockpit.example.ts.net`. Unset means no
 * served origin is trusted; the Bridge only answers its direct loopback cockpit.
 */
export const SERVED_ORIGIN_ENV = "MERIDIAN_BRIDGE_SERVED_ORIGIN";

export interface BridgeConfig {
  readonly host: string;
  readonly port: number;
  readonly appDataDir: string;
  readonly tokenFile: string;
  readonly maxBodyBytes: number;
  /** Exact served cockpit origin (scheme://host[:port]); absent when not configured. */
  readonly servedOrigin?: string;
  /** The one folder every task's copy of a project is made under (`MERIDIAN_TASK_HOME`); absent when not
   *  configured, and the chat then keeps them in `tasks` beside its store. */
  readonly taskHome?: string;
}

/**
 * Validate a served origin: http(s), a host, an optional port, and nothing else
 * (no credentials, path, query or fragment). Returns the canonical origin.
 */
export function parseServedOrigin(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid ${SERVED_ORIGIN_ENV}: not a URL.`);
  }
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.hostname === "" ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== "" ||
    !/^https?:\/\/[^/?#\\]+\/?$/i.test(raw)
  ) {
    throw new Error(`Invalid ${SERVED_ORIGIN_ENV}: must be exactly scheme://host[:port].`);
  }
  return url.origin;
}

export function defaultAppDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const appData = env.APPDATA;
  if (!appData) {
    throw new Error("APPDATA is not set; cannot resolve Meridian app-data directory.");
  }
  return join(appData, "com.smelterlabs.meridian");
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): BridgeConfig {
  const host = env.MERIDIAN_BRIDGE_HOST?.trim() || DEFAULT_HOST;
  const portRaw = env.MERIDIAN_BRIDGE_PORT?.trim();
  const port = portRaw ? Number.parseInt(portRaw, 10) : DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid MERIDIAN_BRIDGE_PORT: ${portRaw}`);
  }

  const appDataDir = env.MERIDIAN_APP_DATA?.trim() || defaultAppDataDir(env);
  const maxBodyRaw = env.MERIDIAN_BRIDGE_MAX_BODY_BYTES?.trim();
  const maxBodyBytes = maxBodyRaw
    ? Number.parseInt(maxBodyRaw, 10)
    : DEFAULT_MAX_BODY_BYTES;
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 256) {
    throw new Error(`Invalid MERIDIAN_BRIDGE_MAX_BODY_BYTES: ${maxBodyRaw}`);
  }

  const servedRaw = env[SERVED_ORIGIN_ENV]?.trim();
  const servedOrigin = servedRaw ? parseServedOrigin(servedRaw) : undefined;
  const taskHome = env.MERIDIAN_TASK_HOME?.trim();
  if (taskHome && !isAbsolute(taskHome)) throw new Error(`Invalid MERIDIAN_TASK_HOME (not an absolute path): ${taskHome}`);

  return {
    host,
    port,
    appDataDir,
    tokenFile: join(appDataDir, DAEMON_TOKEN_FILENAME),
    maxBodyBytes,
    ...(servedOrigin !== undefined ? { servedOrigin } : {}),
    // Resolved once: a path rooted on "the current drive" would mean different places to different processes.
    ...(taskHome ? { taskHome: resolve(taskHome) } : {}),
  };
}
