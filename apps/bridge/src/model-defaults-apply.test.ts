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
import { RegistryWriter, type ProjectEntry } from "./registry-writer.js";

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
    rank: 1, standby: false, capabilities: ["code"], limits: {}, ...extra,
  };
}

function profilesDoc(profiles: Profile[]): ProfilesDocument {
  return { revision: 3, profiles, defaultFleet: ["codex"] };
}

function project(name: string, workers: ProjectEntry["workers"]): ProjectEntry {
  return {
    key: name.toLowerCase(), name, folder: `C:\\p\\${name}`, created_at: "2026-01-01", last_active_at: "2026-01-01",
    workers, next_worker_number: 99,
  };
}

function ok(result: ReturnType<typeof planModelChanges>): PlanModelChangesSuccess {
  if ("code" in result) throw new Error(`unexpected typed error ${result.code}`);
  return result;
}

describe("planModelChanges — default change", () => {
  it("moves the profile and only following workers across two projects", () => {
    const inputProfiles = profilesDoc([
      profile("codex", "codex", "gpt-6.1-sol", "medium", { rank: 1 }),
      profile("claude", "claude", "claude-opus-5-5", "high", { rank: 2 }),
    ]);
    const projects = [
      project("Alpha", [
        { id: "alpha-w1", harness: "codex", folder: "C:\\p\\Alpha\\w1", label: "Worker 1", number: 1, model: "gpt-6.1-sol", lastProfileId: "codex" },
        { id: "alpha-w2", harness: "codex", folder: "C:\\p\\Alpha\\w2", label: "Worker 2", number: 2, model: "gpt-6.1-terra" },
        { id: "alpha-w3", harness: "codex", folder: "C:\\p\\Alpha\\w3", label: "Worker 3", number: 3, model: "gpt-6.1-sol" },
        { id: "alpha-w4", harness: "claude", folder: "C:\\p\\Alpha\\w4", label: "Worker 4", number: 4, model: "gpt-6.1-sol" },
      ]),
      project("Beta", [
        { id: "beta-w1", harness: "codex", folder: "C:\\p\\Beta\\w1", label: "Worker 1", number: 1, model: "gpt-6.1-sol" },
      ]),
    ];
    const result = ok(planModelChanges({
      profiles: inputProfiles, projects, supersessions: [],
      setDefault: { harness: "codex", model: "gpt-6.2-sol", effort: "high" },
      inventory: inventory(), at: AT,
    }));
    expect(result.profiles.profiles.find((p) => p.id === "codex")).toMatchObject({ model: "gpt-6.2-sol", effort: "high" });
    expect(result.profiles.revision).toBe(3);
    const models = result.projects.flatMap((p) => p.workers.map((w) => [w.id, w.model]));
    expect(models).toEqual([
      ["alpha-w1", "gpt-6.2-sol"], ["alpha-w2", "gpt-6.1-terra"], ["alpha-w3", "gpt-6.2-sol"], ["alpha-w4", "gpt-6.1-sol"],
      ["beta-w1", "gpt-6.2-sol"],
    ]);
    // Untouched fields pass through.
    expect(result.projects[0]!.workers[0]).toMatchObject({ lastProfileId: "codex", number: 1 });
    expect(result.projects[0]!.next_worker_number).toBe(99);
    expect(result.report).toEqual([
      { harness: "codex", from: "gpt-6.1-sol", to: "gpt-6.2-sol", reason: "default-changed", profiles: 1, workers: 3, at: AT },
    ]);
    // Pure: inputs not mutated.
    expect(inputProfiles.profiles[0]!.model).toBe("gpt-6.1-sol");
    expect(projects[0]!.workers[0]!.model).toBe("gpt-6.1-sol");
  });

  it("leaves an overridden worker and a harness-less worker alone", () => {
    const result = ok(planModelChanges({
      profiles: profilesDoc([profile("codex", "codex", "gpt-6.1-sol", "medium")]),
      projects: [project("A", [
        { id: "a-w1", folder: "C:\\p\\A\\w1", label: "Worker 1", model: "gpt-6.1-sol" },
        { id: "a-w2", harness: "codex", folder: "C:\\p\\A\\w2", label: "Worker 2", model: "gpt-5.5" },
      ])],
      supersessions: [], setDefault: { harness: "codex", model: "gpt-6.2-sol", effort: "medium" },
      inventory: inventory(), at: AT,
    }));
    expect(result.projects[0]!.workers.map((w) => w.model)).toEqual(["gpt-6.1-sol", "gpt-5.5"]);
    expect(result.report[0]).toMatchObject({ profiles: 1, workers: 0 });
  });

  it("uses the first profile on the harness when no profile carries the harness id", () => {
    const result = ok(planModelChanges({
      profiles: profilesDoc([
        profile("my-codex", "codex", "gpt-6.1-sol", "medium"),
        profile("other-codex", "codex", "gpt-6.1-terra", "medium"),
      ]),
      projects: [], supersessions: [],
      setDefault: { harness: "codex", model: "gpt-6.2-sol", effort: "low" },
      inventory: inventory(), at: AT,
    }));
    expect(result.profiles.profiles[0]).toMatchObject({ model: "gpt-6.2-sol", effort: "low" });
    expect(result.profiles.profiles[1]).toMatchObject({ model: "gpt-6.1-terra" });
  });

  it("compares worker models after normalizePersistedModel", () => {
    // grok-4.6 normalizes to grok-4.7, the default's previous model.
    const result = ok(planModelChanges({
      profiles: profilesDoc([profile("grok", "grok", "grok-4.7", "high")]),
      projects: [project("A", [{ id: "a-w1", harness: "grok", folder: "C:\\p\\A\\w1", label: "Worker 1", model: "grok-4.6" }])],
      supersessions: [], setDefault: { harness: "grok", model: "grok-4.7-build-fast", effort: "high" },
      inventory: inventory(), at: AT,
    }));
    expect(result.projects[0]!.workers[0]!.model).toBe("grok-4.7-build-fast");
  });
});

describe("planModelChanges — supersession", () => {
  it("rewrites the default profile, an extra profile and worker rows; effort kept when supported, replaced when not", () => {
    const result = ok(planModelChanges({
      profiles: profilesDoc([
        profile("codex", "codex", "gpt-6.2-sol", "ultra", { rank: 1 }),
        profile("codex-alt", "codex", "gpt-6.2-sol", "low", { rank: 2 }),
        profile("claude", "claude", "gpt-6.2-sol", "high", { rank: 3 }),
      ]),
      projects: [project("A", [
        { id: "a-w1", harness: "codex", folder: "C:\\p\\A\\w1", label: "Worker 1", model: "gpt-6.2-sol" },
        { id: "a-w2", harness: "codex", folder: "C:\\p\\A\\w2", label: "Worker 2", model: "gpt-6.1-sol" },
      ])],
      supersessions: [{ harness: "codex", from: "gpt-6.2-sol", to: "gpt-6.3-sol" }],
      setDefault: null, inventory: LIVE_CODEX, at: AT,
    }));
    // gpt-6.3-sol supports low/medium/high: ultra -> first (low); low kept.
    expect(result.profiles.profiles[0]).toMatchObject({ model: "gpt-6.3-sol", effort: "low" });
    expect(result.profiles.profiles[1]).toMatchObject({ model: "gpt-6.3-sol", effort: "low" });
    // Another harness carrying the same id string is untouched.
    expect(result.profiles.profiles[2]).toMatchObject({ model: "gpt-6.2-sol" });
    expect(result.projects[0]!.workers.map((w) => w.model)).toEqual(["gpt-6.3-sol", "gpt-6.1-sol"]);
    expect(result.report).toEqual([
      { harness: "codex", from: "gpt-6.2-sol", to: "gpt-6.3-sol", reason: "superseded", profiles: 2, workers: 1, at: AT },
    ]);
  });

  it("applies supersessions before a default change in one call", () => {
    const result = ok(planModelChanges({
      profiles: profilesDoc([profile("codex", "codex", "gpt-6.1-sol", "medium")]),
      projects: [project("A", [{ id: "a-w1", harness: "codex", folder: "C:\\p\\A\\w1", label: "Worker 1", model: "gpt-6.1-sol" }])],
      supersessions: [{ harness: "codex", from: "gpt-6.1-sol", to: "gpt-6.2-sol" }],
      setDefault: { harness: "codex", model: "gpt-6.3-sol", effort: "high" },
      inventory: LIVE_CODEX, at: AT,
    }));
    expect(result.profiles.profiles[0]).toMatchObject({ model: "gpt-6.3-sol", effort: "high" });
    expect(result.projects[0]!.workers[0]!.model).toBe("gpt-6.3-sol");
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
      projects: [] as ProjectEntry[], supersessions: [],
      setDefault: { harness: "codex" as const, model: "gpt-live-only", effort: "high" }, at: AT,
    };
    expect(ok(planModelChanges({ ...base, inventory: LIVE_CODEX })).profiles.profiles[0]!.model).toBe("gpt-live-only");
    expect(planModelChanges({ ...base, inventory: inventory() })).toEqual({ code: "model_not_selectable" });
  });

  it("returns typed errors for an unknown id and an unsupported effort", () => {
    const base = {
      profiles: profilesDoc([profile("codex", "codex", "gpt-6.1-sol", "medium")]),
      projects: [] as ProjectEntry[], supersessions: [], inventory: LIVE_CODEX, at: AT,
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
      projects: [project("A", [{ id: "a-w1", harness: "codex", folder: "C:\\p\\A\\w1", label: "Worker 1", model: "gpt-6.2-sol" }])],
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
    const registryPath = join(dir, "projects.json");
    const profilesStore = new ProfilesStore(appData, {
      loadRegistry: async () => ({ fleetOrder: [], seats: [] }),
      log: () => {},
      inventory: () => LIVE_CODEX,
    });
    const seeded = await profilesStore.getDocument();
    // Seed profile defaults to gpt-6.2-sol; move it to 6.1 for the fixture via save.
    const moved = seeded.profiles.map((p) => p.id === "codex" ? { ...p, model: "gpt-6.1-sol", effort: "medium" } : p);
    await profilesStore.save(moved, seeded.revision, seeded.defaultFleet);
    const initial: ProjectEntry[] = [
      project("Alpha", [
        { id: "alpha-w1", harness: "codex", folder: "C:\\p\\Alpha\\w1", label: "Worker 1", number: 1, model: "gpt-6.1-sol" },
        { id: "alpha-w2", harness: "codex", folder: "C:\\p\\Alpha\\w2", label: "Worker 2", number: 2, model: "gpt-6.1-terra" },
      ]),
      project("Beta", [
        { id: "beta-w1", harness: "codex", folder: "C:\\p\\Beta\\w1", label: "Worker 1", number: 1, model: "gpt-6.1-sol" },
      ]),
    ];
    await writeFile(registryPath, JSON.stringify(initial, null, 2), "utf8");
    const registryWriter = new RegistryWriter(registryPath);
    return { dir, appData, registryPath, profilesStore, registryWriter };
  }

  it("writes profiles and workers, returns the report and logs it", async () => {
    const s = await setup();
    try {
      const report = await commitModelChanges(
        { appDataDir: s.appData, profilesStore: s.profilesStore, registryWriter: s.registryWriter },
        { supersessions: [], setDefault: { harness: "codex", model: "gpt-6.2-sol", effort: "high" }, inventory: LIVE_CODEX, at: AT },
      );
      expect(report).toEqual([
        { harness: "codex", from: "gpt-6.1-sol", to: "gpt-6.2-sol", reason: "default-changed", profiles: 1, workers: 2, at: AT },
      ]);
      const doc = await s.profilesStore.getDocument();
      expect(doc.profiles.find((p) => p.id === "codex")).toMatchObject({ model: "gpt-6.2-sol", effort: "high" });
      const registry = JSON.parse(await readFile(s.registryPath, "utf8")) as ProjectEntry[];
      expect(registry.flatMap((p) => p.workers.map((w) => w.model))).toEqual(["gpt-6.2-sol", "gpt-6.1-terra", "gpt-6.2-sol"]);
      expect(await readModelChanges({ appDataDir: s.appData })).toEqual(report);
    } finally { await rm(s.dir, { recursive: true, force: true }); }
  });

  it("writes nothing on a no-op", async () => {
    const s = await setup();
    try {
      const beforeProfiles = await readFile(s.profilesStore.filePath, "utf8");
      const beforeRegistry = await readFile(s.registryPath, "utf8");
      const report = await commitModelChanges(
        { appDataDir: s.appData, profilesStore: s.profilesStore, registryWriter: s.registryWriter },
        { supersessions: [], setDefault: { harness: "codex", model: "gpt-6.1-sol", effort: "medium" }, inventory: LIVE_CODEX, at: AT },
      );
      expect(report).toEqual([]);
      expect(await readFile(s.profilesStore.filePath, "utf8")).toBe(beforeProfiles);
      expect(await readFile(s.registryPath, "utf8")).toBe(beforeRegistry);
      expect(await readModelChanges({ appDataDir: s.appData })).toEqual([]);
    } finally { await rm(s.dir, { recursive: true, force: true }); }
  });

  it("throws the typed error and writes nothing for an unselectable model", async () => {
    const s = await setup();
    try {
      const before = await readFile(s.registryPath, "utf8");
      await expect(commitModelChanges(
        { appDataDir: s.appData, profilesStore: s.profilesStore, registryWriter: s.registryWriter },
        { supersessions: [], setDefault: { harness: "codex", model: "nope-1", effort: "high" }, inventory: LIVE_CODEX, at: AT },
      )).rejects.toMatchObject({ code: "model_not_selectable" });
      await expect(commitModelChanges(
        { appDataDir: s.appData, profilesStore: s.profilesStore, registryWriter: s.registryWriter },
        { supersessions: [], setDefault: { harness: "codex", model: "nope-1", effort: "high" }, inventory: LIVE_CODEX, at: AT },
      )).rejects.toBeInstanceOf(ModelChangeApplyError);
      expect(await readFile(s.registryPath, "utf8")).toBe(before);
    } finally { await rm(s.dir, { recursive: true, force: true }); }
  });

  it("does not clobber a registry that changed on disk between read and write", async () => {
    const s = await setup();
    try {
      // Wrap the writer: after the identity read, change the file on disk
      // (a new worker on another model) before the real write lands.
      const real = s.registryWriter;
      let calls = 0;
      const sneaky = {
        registryPath: real.registryPath,
        rmw: async <T,>(mutate: (list: ProjectEntry[]) => { list: ProjectEntry[]; result: T }): Promise<T> => {
          calls += 1;
          if (calls === 1) {
            // Change the file on disk after commit's snapshot read, before
            // the real read-modify-write reads it again.
            const current = JSON.parse(await readFile(s.registryPath, "utf8")) as ProjectEntry[];
            current[0]!.workers.push({ id: "alpha-w9", harness: "codex", folder: "C:\\p\\Alpha\\w9", label: "Worker 9", number: 9, model: "gpt-5.5" });
            await writeFile(s.registryPath, JSON.stringify(current, null, 2), "utf8");
          }
          return real.rmw(mutate);
        },
      } as unknown as RegistryWriter;
      const report = await commitModelChanges(
        { appDataDir: s.appData, profilesStore: s.profilesStore, registryWriter: sneaky },
        { supersessions: [], setDefault: { harness: "codex", model: "gpt-6.2-sol", effort: "high" }, inventory: LIVE_CODEX, at: AT },
      );
      expect(report[0]).toMatchObject({ workers: 2 });
      const registry = JSON.parse(await readFile(s.registryPath, "utf8")) as ProjectEntry[];
      const all = registry.flatMap((p) => p.workers);
      // The concurrent row survived and was not moved (it was never on the old default).
      expect(all.find((w) => w.id === "alpha-w9")).toMatchObject({ model: "gpt-5.5" });
      expect(all.filter((w) => w.model === "gpt-6.2-sol")).toHaveLength(2);
    } finally { await rm(s.dir, { recursive: true, force: true }); }
  });

  it("says the registry is behind when the second write fails after profiles succeeded", async () => {
    const s = await setup();
    try {
      // The only rmw call in a commit is the registry write; make it fail.
      const flaky = {
        registryPath: s.registryPath,
        rmw: async <T,>(_mutate: (list: ProjectEntry[]) => { list: ProjectEntry[]; result: T }): Promise<T> => {
          throw new Error("disk full");
        },
      } as unknown as RegistryWriter;
      await expect(commitModelChanges(
        { appDataDir: s.appData, profilesStore: s.profilesStore, registryWriter: flaky },
        { supersessions: [], setDefault: { harness: "codex", model: "gpt-6.2-sol", effort: "high" }, inventory: LIVE_CODEX, at: AT },
      )).rejects.toThrow(/registry store is behind/);
      const doc = await s.profilesStore.getDocument();
      expect(doc.profiles.find((p) => p.id === "codex")).toMatchObject({ model: "gpt-6.2-sol" });
    } finally { await rm(s.dir, { recursive: true, force: true }); }
  });

  it("skips the registry write entirely for an effort-only default change", async () => {
    const s = await setup();
    try {
      const beforeRegistry = await readFile(s.registryPath, "utf8");
      let rmwCalls = 0;
      const counting = {
        registryPath: s.registryWriter.registryPath,
        rmw: async <T,>(mutate: (list: ProjectEntry[]) => { list: ProjectEntry[]; result: T }): Promise<T> => {
          rmwCalls += 1;
          return s.registryWriter.rmw(mutate);
        },
      } as unknown as RegistryWriter;
      const report = await commitModelChanges(
        { appDataDir: s.appData, profilesStore: s.profilesStore, registryWriter: counting },
        { supersessions: [], setDefault: { harness: "codex", model: "gpt-6.1-sol", effort: "high" }, inventory: LIVE_CODEX, at: AT },
      );
      expect(report).toEqual([
        { harness: "codex", from: "gpt-6.1-sol", to: "gpt-6.1-sol", reason: "default-changed", profiles: 1, workers: 0, at: AT },
      ]);
      expect(rmwCalls).toBe(0);
      expect(await readFile(s.registryPath, "utf8")).toBe(beforeRegistry);
      const doc = await s.profilesStore.getDocument();
      expect(doc.profiles.find((p) => p.id === "codex")).toMatchObject({ model: "gpt-6.1-sol", effort: "high" });
    } finally { await rm(s.dir, { recursive: true, force: true }); }
  });

  it("leaves a project without a workers key untouched when another project changes", async () => {
    const s = await setup();
    try {
      const beta = {
        key: "beta", name: "Beta", folder: "C:\\p\\Beta",
        created_at: "2026-01-01", last_active_at: "2026-01-01", next_worker_number: 1,
      };
      const alpha = project("Alpha", [
        { id: "alpha-w1", harness: "codex", folder: "C:\\p\\Alpha\\w1", label: "Worker 1", number: 1, model: "gpt-6.1-sol" },
      ]);
      await writeFile(s.registryPath, JSON.stringify([alpha, beta], null, 2), "utf8");
      const betaBefore = JSON.stringify(beta);
      await commitModelChanges(
        { appDataDir: s.appData, profilesStore: s.profilesStore, registryWriter: s.registryWriter },
        { supersessions: [], setDefault: { harness: "codex", model: "gpt-6.2-sol", effort: "high" }, inventory: LIVE_CODEX, at: AT },
      );
      const registry = JSON.parse(await readFile(s.registryPath, "utf8")) as Record<string, unknown>[];
      const betaAfter = registry.find((entry) => entry.key === "beta")!;
      expect(betaAfter).not.toHaveProperty("workers");
      expect(JSON.stringify(betaAfter)).toBe(betaBefore);
      const alphaAfter = registry.find((entry) => entry.key === "alpha")! as unknown as ProjectEntry;
      expect(alphaAfter.workers[0]!.model).toBe("gpt-6.2-sol");
    } finally { await rm(s.dir, { recursive: true, force: true }); }
  });

  it("caps the change log at 50, newest first", async () => {
    const s = await setup();
    try {
      const existing = Array.from({ length: 60 }, (_, i) => ({
        harness: "codex" as const, from: `old-${i}`, to: `new-${i}`, reason: "superseded" as const,
        profiles: 0, workers: 1, at: AT,
      }));
      await writeFile(join(s.appData, "model-changes.json"), JSON.stringify(existing), "utf8");
      const read = await readModelChanges({ appDataDir: s.appData });
      expect(read).toHaveLength(50);
      await commitModelChanges(
        { appDataDir: s.appData, profilesStore: s.profilesStore, registryWriter: s.registryWriter },
        { supersessions: [], setDefault: { harness: "codex", model: "gpt-6.2-sol", effort: "high" }, inventory: LIVE_CODEX, at: AT },
      );
      const after = await readModelChanges({ appDataDir: s.appData });
      expect(after).toHaveLength(50);
      expect(after[0]).toMatchObject({ to: "gpt-6.2-sol", reason: "default-changed" });
    } finally { await rm(s.dir, { recursive: true, force: true }); }
  });
});
