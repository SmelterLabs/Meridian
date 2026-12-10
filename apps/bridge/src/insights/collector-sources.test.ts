import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { snapshotCollectorSources, type BindingLookup } from "./collector-sources.js";

const roots: string[] = [];

function scratchDir(prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

function makeHome(root: string, name: string): string {
  const home = path.join(root, "homes", name);
  fs.mkdirSync(home, { recursive: true });
  return home;
}

function lookupFrom(entries: Record<string, string | undefined>): BindingLookup {
  return {
    resolve(accountId: string): string | undefined {
      return entries[accountId];
    },
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("collector source inventory", () => {
  it("uses one environment default per harness when no bindings exist", () => {
    const sources = snapshotCollectorSources(undefined, {});
    const claude = sources.filter((source) => source.harness === "claude");
    const codex = sources.filter((source) => source.harness === "codex");
    expect(claude).toHaveLength(1);
    expect(claude[0]).toMatchObject({ sourceId: "claude:default", adoptLegacyCheckpoint: true, unavailable: false });
    expect(codex).toHaveLength(1);
    expect(codex[0]).toMatchObject({ sourceId: "codex:default", adoptLegacyCheckpoint: true, unavailable: false });
    expect(sources.filter((source) => source.unavailable)).toHaveLength(0);
  });

  it("binds configured homes, skips unbound ids, and scans a duplicated root once", () => {
    const root = scratchDir("sources-bound-");
    const homeA = makeHome(root, "claude-a");
    const homeB = makeHome(root, "claude-b");
    const codexHome = makeHome(root, "codex");
    const bindings = lookupFrom({
      claude_personal: homeA,
      claude_personal_2: homeB,
      // claude_work unbound: no entry, not an unavailable failure.
      codex_personal: codexHome,
      codex_work_1: codexHome,
    });
    const sources = snapshotCollectorSources(bindings, {});
    const claude = sources.filter((source) => source.harness === "claude");
    expect(claude.map((source) => source.sourceId).sort()).toEqual(["claude_personal", "claude_personal_2"]);
    expect(claude.every((source) => source.unavailable === false)).toBe(true);
    const codex = sources.filter((source) => source.harness === "codex");
    expect(codex).toHaveLength(1);
    expect(codex[0]).toMatchObject({ sourceId: "codex_personal", unavailable: false });
  });

  it("retains configured homes that fail validation as unavailable with a coexisting default", () => {
    const root = scratchDir("sources-removed-");
    const doomedA = makeHome(root, "claude-a");
    const doomedB = makeHome(root, "claude-b");
    const codexHome = makeHome(root, "codex");
    const bindings = lookupFrom({
      claude_personal: doomedA,
      claude_personal_2: doomedB,
      codex_personal: codexHome,
    });
    const before = snapshotCollectorSources(bindings, {});
    expect(before.filter((source) => source.harness === "claude" && !source.unavailable)).toHaveLength(2);

    fs.rmSync(doomedA, { recursive: true, force: true });
    fs.rmSync(doomedB, { recursive: true, force: true });
    const after = snapshotCollectorSources(bindings, {});
    const claude = after.filter((source) => source.harness === "claude");
    const unavailable = claude.filter((source) => source.unavailable);
    expect(unavailable.map((source) => source.sourceId).sort()).toEqual(["claude_personal", "claude_personal_2"]);
    expect(unavailable.every((source) => source.harnessHome === undefined)).toBe(true);
    const fallback = claude.filter((source) => !source.unavailable);
    expect(fallback).toHaveLength(1);
    expect(fallback[0]).toMatchObject({ sourceId: "claude:default", adoptLegacyCheckpoint: true });
  });

  it("keeps the default source healthy when the harness was never bound", () => {
    const root = scratchDir("sources-unbound-");
    const codexHome = makeHome(root, "codex");
    const bindings = lookupFrom({ codex_personal: codexHome });
    const sources = snapshotCollectorSources(bindings, {});
    const claude = sources.filter((source) => source.harness === "claude");
    expect(claude).toHaveLength(1);
    expect(claude[0]).toMatchObject({ sourceId: "claude:default", unavailable: false });
  });

  it("treats a non-directory binding as unavailable, not as a scan root", () => {
    const root = scratchDir("sources-file-");
    const file = path.join(root, "not-a-dir");
    fs.writeFileSync(file, "x", "utf8");
    const bindings = lookupFrom({ claude_personal: file });
    const sources = snapshotCollectorSources(bindings, {});
    const claude = sources.filter((source) => source.harness === "claude");
    expect(claude.find((source) => source.sourceId === "claude_personal")).toMatchObject({ unavailable: true });
    expect(claude.find((source) => source.sourceId === "claude:default")).toMatchObject({ unavailable: false });
  });

  it("covers the four single-home harnesses with bounded defaults", () => {
    const sources = snapshotCollectorSources(undefined, {});
    for (const harness of ["antigravity", "grok", "opencode", "muse"]) {
      const rows = sources.filter((source) => source.harness === harness);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ sourceId: `${harness}:default`, adoptLegacyCheckpoint: true, unavailable: false });
      expect(typeof rows[0]?.harnessHome).toBe("string");
    }
  });
});
