import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AntigravityCollector, ClaudeCollector, createAllCollectors } from "./index.js";
import type { CollectorRunOptions, FileCheckpoint } from "./types.js";
import { matchWorktree, readIncrementalLines, validateDerivedScanDir } from "./util.js";

const dirs: string[] = [];
function fixture() {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "telemetry-safety-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

describe("collector boundary and byte safety", () => {
  it("does not allow either ordinary root override spelling to widen production collectors", async () => {
    const home = fixture();
    for (const collector of createAllCollectors()) {
      await expect(collector.collect({ harnessHome: home, allowedRoot: home, allowedHomeRoot: home } as CollectorRunOptions)).rejects.toThrow(/escapes/);
    }
  });

  it("binds the root at construction: a later symlink swap cannot move a live collector", async () => {
    const homeA = fixture();
    const homeB = fixture();
    const link = path.join(fixture(), "home-link");
    fs.mkdirSync(path.join(homeB, "projects"));
    fs.writeFileSync(path.join(homeB, "projects", "leak.jsonl"),
      JSON.stringify({ type: "assistant", message: { usage: { input_tokens: 5, output_tokens: 1 } }, sessionId: "B", timestamp: "2026-10-03T00:00:00Z" }) + "\n");
    fs.symlinkSync(homeA, link, "junction");
    const collector = new ClaudeCollector(link);
    fs.rmSync(link, { recursive: false, force: true });
    fs.symlinkSync(homeB, link, "junction");
    // The configured path now points at B, but the collector was bound to A's canonical path.
    await expect(collector.collect({ harnessHome: link })).rejects.toThrow(/escapes/);
    const result = await collector.collect({});
    expect(result.events).toEqual([]);
    expect(result.scannedFiles).toBe(0);
  });

  it("compares path case exactly on case-sensitive filesystems", () => {
    const sensitive = process.platform !== "win32" && process.platform !== "darwin";
    const root = fixture();
    const sibling = path.join(path.dirname(root), path.basename(root).toUpperCase());
    // Only a sibling spelled with different case can be confused; the check must
    // fold case only where the filesystem does.
    if (sensitive) {
      expect(() => validateDerivedScanDir(sibling, root)).toThrow(/escapes/);
    } else {
      expect(typeof validateDerivedScanDir(path.join(root, "projects"), root)).toBe("string");
    }
  });

  it("does not misattribute case-only siblings on case-sensitive platforms", () => {
    const folder = path.resolve("fixture-work", "alpha");
    const other = path.resolve("fixture-work", "Alpha");
    const worktrees = [{ folder, projectKey: "registered", seatId: "s", harness: "claude" }];
    const expected = process.platform === "win32" || process.platform === "darwin"
      ? { projectKey: "registered", seatId: "s" }
      : { projectKey: null, seatId: null };
    expect(matchWorktree(other, worktrees)).toEqual(expected);
    expect(matchWorktree(path.join(other, "sub"), worktrees)).toEqual(expected);
    expect(matchWorktree(path.join(folder, "sub"), worktrees)).toEqual({ projectKey: "registered", seatId: "s" });
    expect(matchWorktree(folder + "-sibling", worktrees)).toEqual({ projectKey: null, seatId: null });
  });

  it("rejects a usage-file symlink before reading its outside target", async () => {
    const home = fixture();
    const outside = fixture();
    fs.mkdirSync(path.join(home, "atlas-usage"));
    // Only a synthetic fixture; never link to workstation data or a credential.
    const target = path.join(outside, "private.json");
    fs.writeFileSync(target, JSON.stringify({ session_id: "outside", input_tokens: 500, output_tokens: 10 }));
    fs.symlinkSync(target, path.join(home, "atlas-usage", "session.json"), "file");
    const collector = new AntigravityCollector(home);
    const result = await collector.collect({ harnessHome: home, allowedRoot: home } as CollectorRunOptions);
    expect(result.events).toEqual([]);
    expect(result.scannedFiles).toBe(0);
  });

  it("retains raw byte boundaries across every UTF8 split and CRLF", () => {
    const dir = fixture();
    const file = path.join(dir, "records.jsonl");
    const first = JSON.stringify({ text: "中😀é" });
    const second = JSON.stringify({ text: "次" });
    fs.writeFileSync(file, first + "\r\n" + second + "\n");
    let cp: FileCheckpoint | undefined;
    const lines: {line: string; offset: number}[] = [];
    for (let poll = 0; poll < 100; poll++) {
      const result = readIncrementalLines(file, cp, 1);
      lines.push(...result.lines);
      cp = result.newCheckpoint;
      if (cp.offset === fs.statSync(file).size) break;
    }
    expect(lines).toEqual([{ line: first, offset: 0 }, { line: second, offset: Buffer.byteLength(first + "\r\n") }]);
    expect(cp?.offset).toBe(fs.statSync(file).size);
  });

  it("keeps unfinished transcript bytes out of serializable checkpoints and rereads after restart", () => {
    const dir = fixture();
    const file = path.join(dir, "events.jsonl");
    const text = JSON.stringify({ type: "prompt", text: "PRIVATE_TRANSCRIPT_CANARY中😀" });
    fs.writeFileSync(file, text);
    let result = readIncrementalLines(file, undefined, 7);
    expect(JSON.stringify(result.newCheckpoint)).not.toContain("PRIVATE");
    expect(Object.keys(result.newCheckpoint)).not.toContain("partialLine");
    // A persisted checkpoint has only the completed-line offset. Restart safely rereads the prefix.
    let cp = JSON.parse(JSON.stringify(result.newCheckpoint)) as FileCheckpoint;
    fs.appendFileSync(file, "\n");
    const lines: string[] = [];
    for (let poll = 0; poll < 100; poll++) {
      result = readIncrementalLines(file, cp, 7);
      lines.push(...result.lines.map(x => x.line));
      cp = result.newCheckpoint;
      if (cp.offset === fs.statSync(file).size) break;
    }
    expect(lines).toEqual([text]);
    expect(JSON.stringify(cp)).not.toContain("PRIVATE");
  });
});
