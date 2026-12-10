// Stamps the compiled Bridge with where it was built from. Run by `pnpm build`
// after tsc, with apps/bridge as the working directory. An optional argument
// names the compiled config file to stamp (the build test uses it).
//
// uiSourceSha / bridgeSourceSha are the last commits that changed apps/ui and
// apps/bridge as of this build's commit. The UI stamps the same two values
// (apps/ui/vite.config.ts), and the title bar raises "Build mismatch" only
// when neither pair agrees, so a UI-only release does not look like a fault.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const lastChange = (folder) => git("log", "-1", "--format=%h", "--abbrev=12", "--", folder) || "unstamped";

let stamp;
try {
  stamp = {
    buildSha: git("rev-parse", "--short=12", "HEAD"),
    buildDate: new Date().toISOString(),
    dirty: git("status", "--porcelain", "--", ".").length > 0,
    uiSourceSha: lastChange("../ui"),
    bridgeSourceSha: lastChange("."),
  };
} catch {
  stamp = {
    buildSha: "unstamped",
    buildDate: "unstamped",
    dirty: "unstamped",
    uiSourceSha: "unstamped",
    bridgeSourceSha: "unstamped",
  };
}

const file = process.argv[2] || "dist/config.js";
const serialized = JSON.stringify(stamp);
writeFileSync(file, readFileSync(file, "utf8").replaceAll("__MERIDIAN_BRIDGE_BUILD__", serialized));
writeFileSync(join(dirname(file), "build-info.json"), serialized);
