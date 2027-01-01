import { ACCOUNT_ACTION_PATHS, APP_UPDATE_PATHS, BRIDGE_NATIVE_ROUTES, DEPLOY_PATHS, GITHUB_PATHS, LOCAL_MODELS_PATHS, NOTIFICATION_PATHS, PREVIEW_PATHS, PROJECT_CHAT_PATHS, PROJECT_MUTATION_PATHS, REVIEW_PATHS, VISUAL_PROOF_PATHS, type BridgeRouteSpec } from "../routes-table.js";

const claims = {
  admission: ["/health", "/token-bootstrap", "/sign-in", "/sign-in/code", "/ws-ticket"],
  browserSessions: ["/sessions", "/sessions/revoke", "/sign-out"],
  accounts: ["/accounts", "/accounts/policy", ...ACCOUNT_ACTION_PATHS, "/usage", "/usage/refresh"],
  profiles: ["/profiles", "/models/policy", "/models/catalog", "/models/codex", "/models/inventory",
    "/models/inventory/refresh", "/models/defaults", "/models/new", "/models/new/seen"],
  localModels: LOCAL_MODELS_PATHS,
  projects: ["/projects", "/projects/reload", "/projects/settings", "/projects/folder", "/projects/starter-docs", ...PROJECT_MUTATION_PATHS],
  toolSettings: ["/tools/settings"],
  clockSettings: ["/clock/settings"],
  diagnostics: ["/diagnostics", "/diagnostics/token-usage", "/diagnostics/task-disk", "/diagnostics/sweep-tasks"],
  cliUpdates: ["/cli-updates", "/cli-updates/refresh", "/cli-updates/run", "/cli-updates/cancel"],
  projectChat: [...PROJECT_CHAT_PATHS, "/test-capacity"],
  review: REVIEW_PATHS,
  preview: PREVIEW_PATHS,
  visualProof: VISUAL_PROOF_PATHS,
  deploy: DEPLOY_PATHS,
  appUpdate: APP_UPDATE_PATHS,
  github: GITHUB_PATHS,
  notifications: NOTIFICATION_PATHS,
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
 * These handlers already returned their own responses for unknown
 * subpaths. Keep that behavior without adding those paths to the native table.
 */
export function usesNamespaceFallback(feature: FeatureName, path: string): boolean {
  if (feature === "accounts") return path.startsWith("/accounts/");
  return false;
}
