import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_UNRELIABLE_CHECKS, UNRELIABLE_CHECKS_FILE, UNRELIABLE_KEPT_MS, UnreliableChecks } from "./unreliable-checks.js";

const dirs: string[] = [];
const dataDir = () => { const dir = mkdtempSync(join(tmpdir(), "meridian-unreliable-")); dirs.push(dir); return dir; };
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

describe("the record of unreliable checks", () => {
  const at = new Date("2026-12-01T12:00:00.000Z");

  it("keeps a check by name for its project, across a restart, and counts how often it was seen", () => {
    const dir = dataDir();
    const first = new UnreliableChecks(dir);
    expect(first.known("alpha", at.getTime())).toEqual([]);
    expect(first.record("alpha", ["web"], at)).toBe(true);
    expect(first.record("alpha", ["web", "e2e"], at)).toBe(true);
    // Another project knows nothing of it.
    expect(first.known("beta", at.getTime())).toEqual([]);
    const again = new UnreliableChecks(dir);
    expect(again.known("alpha", at.getTime()).sort()).toEqual(["e2e", "web"]);
    const saved = JSON.parse(readFileSync(join(dir, UNRELIABLE_CHECKS_FILE), "utf8")) as { projects: Record<string, Record<string, { count: number }>> };
    expect(saved.projects.alpha!.web!.count).toBe(2);
    // Names only: nothing else of GitHub's is kept.
    expect(Object.keys(saved.projects.alpha!.web!).sort()).toEqual(["count", "last"]);
  });

  it("forgets a check that has not failed and passed again for two weeks", () => {
    const checks = new UnreliableChecks(dataDir());
    checks.record("alpha", ["web"], at);
    expect(checks.known("alpha", at.getTime() + UNRELIABLE_KEPT_MS)).toEqual(["web"]);
    expect(checks.known("alpha", at.getTime() + UNRELIABLE_KEPT_MS + 1)).toEqual([]);
  });

  it("keeps a bounded number of names, the ones seen longest ago going first", () => {
    const checks = new UnreliableChecks(dataDir());
    for (let i = 0; i < MAX_UNRELIABLE_CHECKS + 5; i++) checks.record("alpha", [`check ${i}`], new Date(at.getTime() + i * 1000));
    const known = checks.known("alpha", at.getTime() + 60_000);
    expect(known).toHaveLength(MAX_UNRELIABLE_CHECKS);
    expect(known).not.toContain("check 0");
    expect(known).toContain(`check ${MAX_UNRELIABLE_CHECKS + 4}`);
  });

  it("takes a file it cannot read for an empty record, and drops entries that are not names with a time", () => {
    const broken = dataDir();
    writeFileSync(join(broken, UNRELIABLE_CHECKS_FILE), "{ not json", "utf8");
    expect(new UnreliableChecks(broken).known("alpha")).toEqual([]);
    const odd = dataDir();
    writeFileSync(join(odd, UNRELIABLE_CHECKS_FILE), JSON.stringify({ projects: { alpha: { web: { last: at.toISOString(), count: 1 }, bad: { last: "never" }, worse: null }, beta: "no" } }), "utf8");
    expect(new UnreliableChecks(odd).known("alpha", at.getTime())).toEqual(["web"]);
  });
});
