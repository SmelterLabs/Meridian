/**
 * Single declarative route table for the Bridge.
 * Drives `allowedMethodsFor`, the termhost proxy allowlist/deny-list, and the
 * static-UI reserved API path list so adding a route happens in one place.
 */

/** The upgrade listener owns this path. A plain GET must never get the SPA shell. */
export const LIVE_STREAM_WS_PATH = "/live-ws";

export interface BridgeRouteSpec {
  readonly path: string;
  readonly methods: readonly string[];
  /** When true, subpaths under `<path>/...` also match this entry's methods. */
  readonly prefix?: boolean;
  /** Match an API route with a dynamic path segment. */
  readonly pattern?: RegExp;
  /** When true, the termhost proxy must refuse this exact path (Bridge-native). */
  readonly proxyDenied?: boolean;
}

export const ACCOUNT_ACTION_PATHS = [
  "/accounts/add", "/accounts/rename", "/accounts/remove", "/accounts/sign-in", "/accounts/verify",
] as const;

export const PROJECT_MUTATION_PATHS = [
  "/projects/scaffold", "/projects/pinned", "/projects/order", "/projects/delete", "/projects/touch",
  "/projects/preview-command",
] as const;

export const PROJECT_CHAT_PATHS = [
  "/project-chat/stream", "/project-chat/send", "/project-chat/permission",
  "/project-chat/model", "/project-chat/cancel", "/project-chat/new", "/project-chat/earlier", "/project-chat/image",
  "/project-chat/sessions", "/project-chat/status", "/project-chat/context", "/project-chat/session/create",
  "/project-chat/session/draft", "/project-chat/session/start",
  "/project-chat/session/rename", "/project-chat/session/done", "/project-chat/session/close",
  "/project-chat/plan/start", "/project-chat/plan/pause", "/project-chat/plan/retry", "/project-chat/plan/skip", "/project-chat/plan/done",
  "/project-chat/plan/step",
  "/project-chat/pr", "/project-chat/pr/revert", "/project-chat/pr/checks/send", "/project-chat/pr/merge/cancel", "/project-chat/branch/return", "/project-chat/commit/send", "/project-chat/checks/allow", "/project-chat/checks/diff",
  "/project-chat/automation", "/project-chat/automation/pause",
] as const;
const PROJECT_CHAT_GET_PATHS: readonly string[] = ["/project-chat/stream", "/project-chat/sessions", "/project-chat/status", "/project-chat/context", "/project-chat/plan/step", "/project-chat/earlier", "/project-chat/image"];

export const DEPLOY_PATHS = [
  "/deploy/status", "/deploy/restart-bridge", "/deploy/restart-runtime", "/deploy/ui-loaded", "/deploy/clear",
  "/deploy/retry",
] as const;

export const APP_UPDATE_PATHS = [
  "/app-update/status", "/app-update/check", "/app-update/channel", "/app-update/apply",
  "/app-update/switch-back",
] as const;

export const GITHUB_PATHS = [
  "/github/status", "/github/repos", "/github/clone", "/github/remote", "/github/link-remote",
] as const;
const GITHUB_GET_PATHS: readonly string[] = ["/github/status", "/github/repos", "/github/remote"];

export const REVIEW_PATHS = [
  "/review/settings",
  "/project-chat/review",
  "/project-chat/review/stream",
  "/project-chat/review/transcript",
  "/project-chat/review/start",
  "/project-chat/review/cancel",
  "/project-chat/review/reply",
  "/project-chat/review/post-pr",
  "/project-chat/review/send-back",
  "/project-chat/review/lane",
] as const;

/** A task's live web-app preview: one status read and the two clicks that start and stop it. */
export const PREVIEW_PATHS = [
  "/project-chat/preview/status", "/project-chat/preview/start", "/project-chat/preview/stop",
] as const;

/** A task's visual proof: the status read and one screenshot by name. */
export const VISUAL_PROOF_PATHS = [
  "/project-chat/visual-proof", "/project-chat/visual-proof/image",
] as const;

/** Notifications for tasks that need the person: the devices, and what each tells the Bridge. */
export const NOTIFICATION_PATHS = [
  "/notifications", "/notifications/devices", "/notifications/devices/remove", "/notifications/test", "/notifications/presence",
] as const;

/** Model servers on the user's own computer: what is running, and the servers the user added. */
export const LOCAL_MODELS_PATHS = [
  "/models/local", "/models/local/endpoints", "/models/local/plan", "/models/local/apply", "/models/local/cancel",
  "/models/local/operations", "/models/local/settings", "/models/local/commands",
] as const;

export const BRIDGE_NATIVE_ROUTES: readonly BridgeRouteSpec[] = [
  { path: "/health", methods: ["GET"] },
  { path: "/token-bootstrap", methods: ["GET"] },
  { path: "/sign-in", methods: ["POST"] },
  { path: "/sign-in/code", methods: ["GET"] },
  { path: "/ws-ticket", methods: ["POST"] },
  { path: "/sessions", methods: ["GET"] },
  { path: "/sessions/revoke", methods: ["POST"] },
  { path: "/sign-out", methods: ["POST"] },
  { path: "/accounts", methods: ["GET"] },
  { path: "/accounts/policy", methods: ["PUT"] },
  ...ACCOUNT_ACTION_PATHS.map((path) => ({ path, methods: ["POST"] })),
  { path: "/models/policy", methods: ["GET", "PUT"] },
  { path: "/models/catalog", methods: ["GET"] },
  { path: "/models/codex", methods: ["GET"] },
  { path: "/models/inventory", methods: ["GET"] },
  { path: "/models/inventory/refresh", methods: ["POST"] },
  { path: "/models/defaults", methods: ["PUT"] },
  { path: "/models/new", methods: ["GET"] },
  { path: "/models/new/seen", methods: ["POST"] },
  { path: "/models/local", methods: ["GET"] },
  { path: "/models/local/endpoints", methods: ["PUT"] },
  { path: "/models/local/plan", methods: ["POST"] },
  { path: "/models/local/apply", methods: ["POST"] },
  { path: "/models/local/cancel", methods: ["POST"] },
  { path: "/models/local/operations", methods: ["GET"] },
  { path: "/models/local/settings", methods: ["GET", "PUT"] },
  { path: "/models/local/commands", methods: ["GET", "PUT"] },
  { path: "/profiles", methods: ["GET", "PUT"] },
  { path: "/usage", methods: ["GET"] },
  { path: "/usage/refresh", methods: ["POST"] },
  { path: "/projects", methods: ["GET"], proxyDenied: true },
  { path: "/projects/settings", methods: ["GET", "PATCH"], proxyDenied: true },
  { path: "/projects/folder", methods: ["GET", "PUT"], proxyDenied: true },
  { path: "/projects/starter-docs", methods: ["GET", "PUT"], proxyDenied: true },
  { path: "/tools/settings", methods: ["GET", "PUT"] },
  { path: "/test-capacity", methods: ["GET", "POST"] },
  { path: "/clock/settings", methods: ["GET", "PUT"] },
  { path: "/projects/reload", methods: ["POST"], proxyDenied: true },
  ...PROJECT_MUTATION_PATHS.map((path) => ({ path, methods: ["POST"], proxyDenied: true })),
  { path: "/diagnostics", methods: ["GET"] },
  { path: "/diagnostics/token-usage", methods: ["GET"] },
  { path: "/diagnostics/task-disk", methods: ["GET"] },
  { path: "/diagnostics/sweep-tasks", methods: ["POST"] },
  { path: "/cli-updates", methods: ["GET"] },
  { path: "/cli-updates/refresh", methods: ["POST"] },
  { path: "/cli-updates/run", methods: ["POST"] },
  { path: "/cli-updates/cancel", methods: ["POST"] },
  ...PROJECT_CHAT_PATHS.map((path) => ({ path, methods: [PROJECT_CHAT_GET_PATHS.includes(path) ? "GET" : "POST"] })),
  ...DEPLOY_PATHS.map((path) => ({ path, methods: [path === "/deploy/status" ? "GET" : "POST"] })),
  { path: "/app-update/status", methods: ["GET"] },
  { path: "/app-update/check", methods: ["POST"] },
  { path: "/app-update/channel", methods: ["PUT"] },
  { path: "/app-update/apply", methods: ["POST"] },
  { path: "/app-update/switch-back", methods: ["POST"] },
  ...GITHUB_PATHS.map((path) => ({ path, methods: [GITHUB_GET_PATHS.includes(path) ? "GET" : "POST"] })),
  { path: "/review/settings", methods: ["GET", "PUT"] },
  { path: "/project-chat/review", methods: ["GET"] },
  { path: "/project-chat/review/stream", methods: ["GET"] },
  { path: "/project-chat/review/transcript", methods: ["GET"] },
  { path: "/project-chat/review/start", methods: ["POST"] },
  { path: "/project-chat/review/cancel", methods: ["POST"] },
  { path: "/project-chat/review/reply", methods: ["POST"] },
  { path: "/project-chat/review/post-pr", methods: ["POST"] },
  { path: "/project-chat/review/send-back", methods: ["POST"] },
  { path: "/project-chat/review/lane", methods: ["POST"] },
  ...PREVIEW_PATHS.map((path) => ({ path, methods: [path === "/project-chat/preview/status" ? "GET" : "POST"] })),
  ...VISUAL_PROOF_PATHS.map((path) => ({ path, methods: ["GET"] })),
  ...NOTIFICATION_PATHS.map((path) => ({ path, methods: [path === "/notifications" ? "GET" : "POST"] })),
] as const;

/**
 * Termhost-owned prefixes the Bridge forwards verbatim to the runtime.
 * The browser never talks to 8750 directly: the Bridge adds the runtime token
 * server-side so the runtime's CORS/Origin rules stay untouched.
 */
export const TERMHOST_PROXY_PREFIXES = [
  "/projects",
  "/pty",
  "/opencode",
  "/dialog",
  "/external-apps",
] as const;

/** Paths the Bridge serves natively under a proxied prefix (defense in depth). */
export const TERMHOST_PROXY_DENIED_PATHS: readonly string[] = [
  ...BRIDGE_NATIVE_ROUTES.filter((route) => route.proxyDenied).map((route) => route.path),
  // Pre-cleanup Runtime builds can still expose these retired registry writers.
  "/projects/fleet",
  "/projects/upsert",
];

/** True when a path enters the authenticated Runtime proxy. */
export function isTermhostProxyPath(path: string): boolean {
  return TERMHOST_PROXY_PREFIXES.some(
    (prefix) => path === prefix || path.startsWith(prefix + "/"),
  );
}

/** True when a path is on the Bridge-native deny list (exact match). */
export function isTermhostProxyDenied(path: string): boolean {
  return TERMHOST_PROXY_DENIED_PATHS.includes(path);
}

/** Allowed methods for CORS preflight, derived from `BRIDGE_NATIVE_ROUTES`. */
export function allowedMethodsFor(path: string): string {
  const exact = BRIDGE_NATIVE_ROUTES.find((route) => route.pattern ? route.pattern.test(path) : route.path === path);
  if (exact) return exact.methods.join(", ");
  const prefix = BRIDGE_NATIVE_ROUTES.find(
    (route) => route.prefix && path.startsWith(route.path + "/"),
  );
  if (prefix) return prefix.methods.join(", ");
  return "GET, POST";
}

/**
 * Paths the SPA fallback must never shadow: every native Bridge API route (and
 * subpaths under any native API namespace), plus every termhost-proxied prefix.
 */
export function isBridgeApiPath(path: string): boolean {
  if (path === LIVE_STREAM_WS_PATH) return true;
  if (path === "/project-chat" || path.startsWith("/project-chat/")) return true;
  for (const route of BRIDGE_NATIVE_ROUTES) {
    if (path === route.path || path.startsWith(route.path + "/")) {
      return true;
    }
  }
  return isTermhostProxyPath(path);
}
