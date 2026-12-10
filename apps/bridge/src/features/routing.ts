import { APP_UPDATE_PATHS, BRIDGE_NATIVE_ROUTES, DEPLOY_PATHS, GITHUB_PATHS, PROJECT_CHAT_PATHS, PROJECT_MUTATION_PATHS, REVIEW_PATHS, type BridgeRouteSpec } from "../routes-table.js";

const claims = {
  admission: ["/health", "/token-bootstrap"],
  accounts: ["/accounts", "/accounts/policy", "/usage", "/usage/refresh"],
  profiles: ["/profiles", "/models/policy", "/models/catalog", "/models/codex", "/models/inventory",
    "/models/inventory/refresh", "/models/defaults"],
  projects: ["/projects", "/projects/reload", "/projects/workers", "/projects/workers/add",
    "/projects/workers/cancel", "/projects/workers/remove", "/projects/workers/prepare",
    "/projects/seat-eligibility", ...PROJECT_MUTATION_PATHS],
  activity: ["/worker-activity"],
  seatDiagnostics: ["/seat-changes", "/diagnostics", "/diagnostics/task-disk", "/diagnostics/sweep-tasks", "/project-overlaps"],
  insights: ["/insights", "/insights/collect"],
  cliUpdates: ["/cli-updates", "/cli-updates/refresh", "/cli-updates/run"],
  seatLaunch: ["/seats/open", "/seats/launch-prefs"],
  seatRestore: ["/seats/restore", "/seats/restore/settings"],
  projectChat: PROJECT_CHAT_PATHS,
  review: REVIEW_PATHS,
  deploy: DEPLOY_PATHS,
  appUpdate: APP_UPDATE_PATHS,
  github: GITHUB_PATHS,
} as const;

export type FeatureName = keyof typeof claims;
export const nativeRouteClaims: Readonly<Record<FeatureName, readonly string[]>> = claims;

const nativeSpecs = new Map(BRIDGE_NATIVE_ROUTES.map((spec) => [spec.path, spec]));

function matches(spec: BridgeRouteSpec, path: string): boolean {
  return spec.pattern ? spec.pattern.test(path) : path === spec.path ||
    (spec.prefix === true && path.startsWith(spec.path + "/"));
}

export function claimsNativePath(feature: FeatureName, path: string): boolean {
  return nativeRouteClaims[feature].some((declared) => {
    const spec = nativeSpecs.get(declared);
    return spec !== undefined && matches(spec, path);
  });
}

/**
 * These original dispatchers already returned their own responses for unknown
 * subpaths. Keep that behavior without adding those paths to the native table.
 */
export function usesNamespaceFallback(feature: FeatureName, path: string): boolean {
  if (feature === "accounts") return path.startsWith("/accounts/");
  return false;
}
