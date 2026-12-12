import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { FleetInventory } from "./model-fleet-types.js";
import { MODEL_DEFAULTS_HARNESSES } from "./model-defaults-policy.js";
import {
  commitModelChanges,
  ModelChangeApplyError,
  planModelChanges,
  readModelChanges,
  type PlanModelChangesSuccess,
} from "./model-defaults-apply.js";
import { ProfilesStore, type Profile, type ProfilesDocument } from "./profiles.js";

const AT = "2026-11-18T12:00:00.000Z";

function inventory(partial: Partial<Record<string, { id: string; label: string; efforts: readonly string[] | null }[]>> = {}): FleetInventory {
  const out = {} as Record<string, { source: "static"; models: readonly { id: string; label: string; efforts: readonly string[] | null }[]; error: null }>;
  for (const h of MODEL_DEFAULTS_HARNESSES) {
    out[h] = { source: "static", models: partial[h] ?? [], error: null };
  }
  return out as FleetInventory;
}

const LIVE_CODEX = inventory({
  codex: [
    { id: "gpt-6.3-sol", label: "GPT 6.3 Sol", efforts: ["low", "medium", "high"] },
    { id: "gpt-live-only", label: "Live only", efforts: ["medium", "high"] },
  ],
});

function profile(id: string, harness: Profile["harness"], model: string, effort: string | null, extra: Partial<Profile> = {}): Profile {
  return {
    id, label: id, harness, model, effort, accountRef: null, fallbackProfileId: null,
    rank: 1, capabilities: ["code"], limits: {}, ...extra,
  };
}

function profilesDoc(profiles: Profile[]): ProfilesDocument {
  return { revision: 3, profiles };
}

function ok(result: ReturnType<typeof planModelChanges>): PlanModelChangesSuccess {
  if ("code" in result) throw new Error(`unexpected typed error ${result.code}`);
  return result;
}

describe("planModelChanges — default change", () => {
  it("changes the default without mutating the input", () => {
    const inputProfiles = profilesDoc([
      profile("codex", "codex", "gpt-6.1-sol", "medium", { rank: 1 }),
      profile("claude", "claude", "claude-opus-5-5", "high", { rank: 2 }),
    ]);
    const result = ok(planModelChanges({
      profiles: inputProfiles, supersessions: [],
      setDefault: { harness: "codex", model: "gpt-6.2-sol", effort: "high" },
      inventory: inventory(), at: AT,
    }));
    expect(result.profiles.profiles.find((p) => p.id === "codex")).toMatchObject({ model: "gpt-6.2-sol", effort: "high" });
    expect(result.profiles.revision).toBe(3);
    expect(result.report).toEqual([
      { harness: "codex", from: "gpt-6.1-sol", to: "gpt-6.2-sol", reason: "default-changed", profiles: 1, at: AT },
    ]);
    // Pure: inputs not mutated.
    expect(inputProfiles.profiles[0]!.model).toBe("gpt-6.1-sol");
  });

  it("uses the first profile on the harness when no profile carries the harness id", () => {
    const result = ok(planModelChanges({
      profiles: profilesDoc([
        profile("my-codex", "codex", "gpt-6.1-sol", "medium"),
        profile("other-codex", "codex", "gpt-6.1-terra", "medium"),
      ]),
      supersessions: [],
      setDefault: { harness: "codex", model: "gpt-6.2-sol", effort: "low" },
      inventory: inventory(), at: AT,
    }));
    expect(result.profiles.profiles[0]).toMatchObject({ model: "gpt-6.2-sol", effort: "low" });
    expect(result.profiles.profiles[1]).toMatchObject({ model: "gpt-6.1-terra" });
  });

});

describe("planModelChanges — supersession", () => {
  it("rewrites the default and extra profiles; effort kept when supported, replaced when not", () => {
    const result = ok(planModelChanges({
      profiles: profilesDoc([
        profile("codex", "codex", "gpt-6.2-sol", "ultra", { rank: 1 }),
        profile("codex-alt", "codex", "gpt-6.2-sol", "low", { rank: 2 }),
        profile("claude", "claude", "gpt-6.2-sol", "high", { rank: 3 }),
      ]),
      supersessions: [{ harness: "codex", from: "gpt-6.2-sol", to: "gpt-6.3-sol" }],
      setDefault: null, inventory: LIVE_CODEX, at: AT,
    }));
    // gpt-6.3-sol supports low/medium/high: ultra -> first (low); low kept.
    expect(result.profiles.profiles[0]).toMatchObject({ model: "gpt-6.3-sol", effort: "low" });
    expect(result.profiles.profiles[1]).toMatchObject({ model: "gpt-6.3-sol", effort: "low" });
    // Another harness carrying the same id string is untouched.
    expect(result.profiles.profiles[2]).toMatchObject({ model: "gpt-6.2-sol" });
    expect(result.report).toEqual([
      { harness: "codex", from: "gpt-6.2-sol", to: "gpt-6.3-sol", reason: "superseded", profiles: 2, at: AT },
    ]);
  });

  it("applies supersessions before a default change in one call", () => {
    const result = ok(planModelChanges({
      profiles: profilesDoc([profile("codex", "codex", "gpt-6.1-sol", "medium")]),
      supersessions: [{ harness: "codex", from: "gpt-6.1-sol", to: "gpt-6.2-sol" }],
      setDefault: { harness: "codex", model: "gpt-6.3-sol", effort: "high" },
      inventory: LIVE_CODEX, at: AT,
    }));
    expect(result.profiles.profiles[0]).toMatchObject({ model: "gpt-6.3-sol", effort: "high" });
    expect(result.report.map((r) => [r.reason, r.from, r.to])).toEqual([
      ["superseded", "gpt-6.1-sol", "gpt-6.2-sol"],
      ["default-changed", "gpt-6.2-sol", "gpt-6.3-sol"],
    ]);
  });
});

describe("planModelChanges — validation and no-op", () => {
  it("accepts a live-only id with inventory and rejects it without", () => {
    const base = {
      profiles: profilesDoc([profile("codex", "codex", "gpt-6.1-sol", "medium")]),
      supersessions: [],
      setDefault: { harness: "codex" as const, model: "gpt-live-only", effort: "high" }, at: AT,
    };
    expect(ok(planModelChanges({ ...base, inventory: LIVE_CODEX })).profiles.profiles[0]!.model).toBe("gpt-live-only");
    expect(planModelChanges({ ...base, inventory: inventory() })).toEqual({ code: "model_not_selectable" });
  });

  it("returns typed errors for an unknown id and an unsupported effort", () => {
    const base = {
      profiles: profilesDoc([profile("codex", "codex", "gpt-6.1-sol", "medium")]),
      supersessions: [], inventory: LIVE_CODEX, at: AT,
    };
    expect(planModelChanges({ ...base, setDefault: { harness: "codex", model: "nope-1", effort: "high" } }))
      .toEqual({ code: "model_not_selectable" });
    expect(planModelChanges({ ...base, setDefault: { harness: "codex", model: "gpt-live-only", effort: "ultra" } }))
      .toEqual({ code: "effort_not_supported" });
    // Inventory lists no efforts for this one -> static effort options decide.
    const noEfforts = inventory({ codex: [{ id: "gpt-live-only", label: "x", efforts: null }] });
    expect(planModelChanges({ ...base, inventory: noEfforts, setDefault: { harness: "codex", model: "gpt-live-only", effort: "ultra" } }))
      .toEqual({ code: "effort_not_supported" });
    expect("profiles" in ok(planModelChanges({ ...base, inventory: noEfforts, setDefault: { harness: "codex", model: "gpt-live-only", effort: "xhigh" } }))).toBe(true);
  });

  it("reports nothing for a no-op", () => {
    const result = ok(planModelChanges({
      profiles: profilesDoc([profile("codex", "codex", "gpt-6.2-sol", "medium")]),
      supersessions: [{ harness: "codex", from: "gpt-6.1-sol", to: "gpt-6.2-sol" }],
      setDefault: { harness: "codex", model: "gpt-6.2-sol", effort: "medium" },
      inventory: inventory(), at: AT,
    }));
    expect(result.report).toEqual([]);
    expect(result.profiles.profiles[0]).toMatchObject({ model: "gpt-6.2-sol", effort: "medium" });
  });
});

describe("commitModelChanges", () => {
  async function setup() {
    const dir = await mkdtemp(join(tmpdir(), "meridian-model-apply-"));
    const appData = join(dir, "appData");
    const profilesStore = new ProfilesStore(appData, {
      log: () => {},
      inventory: () => LIVE_CODEX,
    });
    const seeded = await profilesStore.getDocument();
    // Seed profile defaults to gpt-6.2-sol; move it to 6.1 for the fixture via save.
    const moved = seeded.profiles.map((p) => p.id === "codex" ? { ...p, model: "gpt-6.1-sol", effort: "medium" } : p);
    await profilesStore.save(moved, seeded.revision);
    return { dir, appData, profilesStore };
  }

  it("writes profiles, returns the report and logs it", async () => {
    const s = await setup();
    try {
      const report = await commitModelChanges(
        { appDataDir: s.appData, profilesStore: s.profilesStore },
        { supersessions: [], setDefault: { harness: "codex", model: "gpt-6.2-sol", effort: "high" }, inventory: LIVE_CODEX, at: AT },
      );
      expect(report).toEqual([
        { harness: "codex", from: "gpt-6.1-sol", to: "gpt-6.2-sol", reason: "default-changed", profiles: 1, at: AT },
      ]);
      const doc = await s.profilesStore.getDocument();
      expect(doc.profiles.find((p) => p.id === "codex")).toMatchObject({ model: "gpt-6.2-sol", effort: "high" });
      expect(await readModelChanges({ appDataDir: s.appData })).toEqual(report);
    } finally { await rm(s.dir, { recursive: true, force: true }); }
  });

  it("writes nothing on a no-op", async () => {
    const s = await setup();
    try {
      const beforeProfiles = await readFile(s.profilesStore.filePath, "utf8");
      const report = await commitModelChanges(
        { appDataDir: s.appData, profilesStore: s.profilesStore },
        { supersessions: [], setDefault: { harness: "codex", model: "gpt-6.1-sol", effort: "medium" }, inventory: LIVE_CODEX, at: AT },
      );
      expect(report).toEqual([]);
      expect(await readFile(s.profilesStore.filePath, "utf8")).toBe(beforeProfiles);
      expect(await readModelChanges({ appDataDir: s.appData })).toEqual([]);
    } finally { await rm(s.dir, { recursive: true, force: true }); }
  });

  it("throws the typed error and writes nothing for an unselectable model", async () => {
    const s = await setup();
    try {
      const before = await readFile(s.profilesStore.filePath, "utf8");
      await expect(commitModelChanges(
        { appDataDir: s.appData, profilesStore: s.profilesStore },
        { supersessions: [], setDefault: { harness: "codex", model: "nope-1", effort: "high" }, inventory: LIVE_CODEX, at: AT },
      )).rejects.toMatchObject({ code: "model_not_selectable" });
      await expect(commitModelChanges(
        { appDataDir: s.appData, profilesStore: s.profilesStore },
        { supersessions: [], setDefault: { harness: "codex", model: "nope-1", effort: "high" }, inventory: LIVE_CODEX, at: AT },
      )).rejects.toBeInstanceOf(ModelChangeApplyError);
      expect(await readFile(s.profilesStore.filePath, "utf8")).toBe(before);
    } finally { await rm(s.dir, { recursive: true, force: true }); }
  });

  it("records an effort-only default change", async () => {
    const s = await setup();
    try {
      const report = await commitModelChanges(
        { appDataDir: s.appData, profilesStore: s.profilesStore },
        { supersessions: [], setDefault: { harness: "codex", model: "gpt-6.1-sol", effort: "high" }, inventory: LIVE_CODEX, at: AT },
      );
      expect(report).toEqual([
        { harness: "codex", from: "gpt-6.1-sol", to: "gpt-6.1-sol", reason: "default-changed", profiles: 1, at: AT },
      ]);
      const doc = await s.profilesStore.getDocument();
      expect(doc.profiles.find((p) => p.id === "codex")).toMatchObject({ model: "gpt-6.1-sol", effort: "high" });
    } finally { await rm(s.dir, { recursive: true, force: true }); }
  });

  it("caps the change log at 50, newest first", async () => {
    const s = await setup();
    try {
      const existing = Array.from({ length: 60 }, (_, i) => ({
        harness: "codex" as const, from: `old-${i}`, to: `new-${i}`, reason: "superseded" as const,
        profiles: 1, at: AT,
      }));
      await writeFile(join(s.appData, "model-changes.json"), JSON.stringify(existing), "utf8");
      const read = await readModelChanges({ appDataDir: s.appData });
      expect(read).toHaveLength(50);
      await commitModelChanges(
        { appDataDir: s.appData, profilesStore: s.profilesStore },
        { supersessions: [], setDefault: { harness: "codex", model: "gpt-6.2-sol", effort: "high" }, inventory: LIVE_CODEX, at: AT },
      );
      const after = await readModelChanges({ appDataDir: s.appData });
      expect(after).toHaveLength(50);
      expect(after[0]).toMatchObject({ to: "gpt-6.2-sol", reason: "default-changed" });
    } finally { await rm(s.dir, { recursive: true, force: true }); }
  });
});
