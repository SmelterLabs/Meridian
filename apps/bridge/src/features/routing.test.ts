import { expect, it } from "vitest";
import { BRIDGE_NATIVE_ROUTES } from "../routes-table.js";
import { claimsNativePath, nativeRouteClaims, type FeatureName } from "./routing.js";

const canonicalPaths = new Set(BRIDGE_NATIVE_ROUTES.map(({ path }) => path));
const features = Object.keys(nativeRouteClaims) as FeatureName[];

it("declares exactly one feature for every native route and only declares registered routes", () => {
  const claimed = Object.values(nativeRouteClaims).flat();
  expect(new Set(claimed)).toEqual(canonicalPaths);
  for (const { path } of BRIDGE_NATIVE_ROUTES) {
    expect(claimed.filter((entry) => entry === path), path).toHaveLength(1);
    const concrete = path.replace(/:[a-zA-Z]+/g, "example");
    expect(features.filter((feature) => claimsNativePath(feature, concrete)), concrete).toHaveLength(1);
  }
});

it("does not give Runtime or unregistered paths a native feature owner", () => {
  for (const path of ["/pty/start", "/opencode/models", "/something", "/accounts/unknown", "/insights", "/insights/collect"]) {
    expect(features.filter((feature) => claimsNativePath(feature, path)), path).toEqual([]);
  }
});

it("gives every pull request action of a task to the chat feature, so its button reaches the Bridge", () => {
  for (const path of ["/project-chat/pr", "/project-chat/pr/revert", "/project-chat/pr/checks/send", "/project-chat/pr/merge/cancel", "/project-chat/commit/send"]) {
    expect(claimsNativePath("projectChat", path), path).toBe(true);
  }
});
