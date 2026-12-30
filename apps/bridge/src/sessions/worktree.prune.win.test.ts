import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { standsInside } from "./links.js";
import { safeRemovePath } from "./worktree.js";

describe("pruneIdleBuildCaches with links in the copy (Windows)", () => {
  let root: string;
  let taskDir: string;
  let outside: string;
  const kept = () => readFileSync(join(outside, "dist", "mine.txt"), "utf8");

  /** A junction by the volume's number, which Node reports as an ordinary folder. */
  const volumeLink = (target: string, path: string) => {
    const volume = execFileSync("mountvol", [`${target.slice(0, 2)}\\`, "/L"]).toString().trim();
    execFileSync("cmd", ["/d", "/c", "mklink", "/J", path, volume + target.slice(3)]);
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "meridian-prune-win-"));
    taskDir = join(root, "wt-task");
    mkdirSync(taskDir);
    outside = mkdtempSync(join(tmpdir(), "meridian-prune-outside-win-"));
    mkdirSync(join(outside, "dist"));
    writeFileSync(join(outside, "dist", "mine.txt"), "mine");
  });

  afterEach(() => {
    rmSync(outside, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });

  it("knows a link to a volume by its number for a link", async () => {
    mkdirSync(join(taskDir, "target"));
    const path = join(taskDir, "target", "x");
    volumeLink(outside, path);
    expect(existsSync(join(path, "dist", "mine.txt"))).toBe(true);
    expect(await standsInside(taskDir, "target/x")).toBe(false);
    expect(await safeRemovePath(join(taskDir, "target"))).toBe(true);
    expect(kept()).toBe("mine");
  });
});
