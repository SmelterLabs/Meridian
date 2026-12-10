import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";

it("stamps the compiled Bridge artifact at build time without runtime git", async () => {
  const base = join(process.env.LOCALAPPDATA!, "hermes", "cache", "scratch");
  await mkdir(base, { recursive: true });
  const scratch = await mkdtemp(join(base, "meridian-rg1-build-"));
  try {
    execFileSync(process.execPath, [resolve("node_modules/typescript/lib/tsc.js"), "-p", "tsconfig.build.json", "--outDir", scratch], { windowsHide: true });
    const pkg = JSON.parse(await readFile("package.json", "utf8"));
    expect(pkg.scripts.build).toContain("node scripts/stamp-build.mjs");
    execFileSync(process.execPath, [resolve("scripts/stamp-build.mjs"), join(scratch, "config.js")], { windowsHide: true });
    const identity = (await import(pathToFileURL(join(scratch, "config.js")).href)).BUILD_IDENTITY;
    expect(identity.buildSha).toMatch(/^[0-9a-f]{12}$/);
    // The last commits that changed apps/ui and apps/bridge: what the title bar compares.
    expect(identity.uiSourceSha).toMatch(/^[0-9a-f]{12,}$/);
    expect(identity.bridgeSourceSha).toMatch(/^[0-9a-f]{12,}$/);
    expect(Number.isFinite(Date.parse(identity.buildDate))).toBe(true);
    expect(typeof identity.dirty).toBe("boolean");
    expect((await readFile(join(scratch, "config.js"), "utf8"))).not.toContain("__MERIDIAN_BRIDGE_BUILD__");
    const buildInfo = JSON.parse(await readFile(join(scratch, "build-info.json"), "utf8"));
    expect(buildInfo).toEqual(identity);
  } finally { await rm(scratch, { recursive: true, force: true }); }
}, 30000);
