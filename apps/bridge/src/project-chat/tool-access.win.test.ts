import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sandboxedWhenAutomatic } from "./tool-access.js";

let home: string;
let project: string;
const env = () => ({ USERPROFILE: home, HOME: home, APPDATA: join(home, "AppData", "Roaming") });

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "meridian-access-win-"));
  project = join(home, "project");
  mkdirSync(project);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("a tool on automatic approval that is still kept in a sandbox (Windows)", () => {
  it("is never Claude Code on Windows, where it has no sandbox", () => {
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(join(home, ".claude", "settings.json"), '{"sandbox":{"enabled":true}}');
    expect(sandboxedWhenAutomatic("claude", project, env())).toBe(false);
  });
});
