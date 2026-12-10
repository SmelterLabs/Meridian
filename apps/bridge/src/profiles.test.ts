import { access, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  MODEL_DEFAULTS_BASELINE,
  MODEL_DEFAULTS_HARNESSES,
  MUSE_SUBSCRIPTION_EFFORT,
  MUSE_SUBSCRIPTION_PROFILE_MODEL,
  type ModelDefaultsHarness,
} from "./model-defaults-policy.js";
import {
  MalformedProfilesError,
  OPENCODE_ZEN_FREE_QUOTA_GROUP,
  PROFILES_FILENAME,
  PROFILES_INVALID_JSON_MESSAGE,
  PROFILES_MALFORMED_DOCUMENT_MESSAGE,
  ProfilesRevisionConflictError,
  ProfilesStore,
  ProfilesValidationError,
  quotaGroupForModel,
  resolveProfileOrder,
  type Profile,
  type ProfilesDocument,
  validateDefaultFleet,
  validateProfiles,
} from "./profiles.js";

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "atlas-profiles-"));
  dirs.push(dir);
  return dir;
}

const EMPTY_REGISTRY = { fleetOrder: [] as string[], seats: [] as { harness: string; model?: string }[] };

function makeStore(
  dir: string,
  options: ConstructorParameters<typeof ProfilesStore>[1] = {},
): ProfilesStore {
  return new ProfilesStore(dir, {
    loadRegistry: async () => EMPTY_REGISTRY,
    ...options,
  });
}

function byId(doc: ProfilesDocument, id: string): Profile {
  const profile = doc.profiles.find((item) => item.id === id);
  expect(profile, `missing profile ${id}`).toBeDefined();
  return profile!;
}

function workers(doc: ProfilesDocument): Profile[] {
  return doc.profiles.filter((p) => p.standby !== true);
}

describe("ProfilesStore seed from baseline", () => {
  it("writes revision 1 with one worker per harness and no Codex fallback", async () => {
    const dir = await makeDir();
    const logs: string[] = [];
    const store = makeStore(dir, {
      log: (message) => logs.push(message),
    });
    const doc = await store.getDocument();
    expect(doc.revision).toBe(1);
    expect(logs.some((line) => /seeded profiles/i.test(line))).toBe(true);

    for (const harness of MODEL_DEFAULTS_HARNESSES) {
      const worker = byId(doc, harness);
      expect(worker.harness).toBe(harness);
      expect(worker.model).toBe(MODEL_DEFAULTS_BASELINE[harness].worker.model);
      expect(worker.effort).toBe(MODEL_DEFAULTS_BASELINE[harness].worker.effort);
      expect(worker.standby).toBe(false);
      expect(doc.profiles.some((p) => p.id === `${harness}-planner`)).toBe(false);
    }
    expect(doc.profiles).toHaveLength(MODEL_DEFAULTS_HARNESSES.length);
    for (const profile of doc.profiles) {
      expect(profile).not.toHaveProperty("role");
    }

    // The old Codex Terra standby is gone: the codex primary IS gpt-6-sol, so
    // a sol fallback would equal its primary.
    expect(doc.profiles.some((p) => p.id === "codex-terra-medium")).toBe(false);
    expect(byId(doc, "codex").fallbackProfileId).toBeNull();
    expect(doc.defaultFleet).toEqual([
      "claude",
      "grok",
      "codex",
      "antigravity",
      "opencode",
    ]);
  });

  it("migrates persisted Grok 4.6 profiles to Grok 4.7 and keeps them migrated after reload", async () => {
    const dir = await makeDir();
    const store = makeStore(dir);
    const seeded = await store.getDocument();
    const legacy = JSON.parse(JSON.stringify(seeded));
    for (const profile of legacy.profiles) {
      if (profile.harness === "grok") profile.model = "grok-4.6";
    }
    await writeFile(join(dir, PROFILES_FILENAME), JSON.stringify(legacy), "utf8");

    const migrated = await makeStore(dir).getDocument();
    expect(migrated.profiles.filter((profile) => profile.harness === "grok")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ model: "grok-4.7" }),
      ]),
    );
    expect(await readFile(join(dir, PROFILES_FILENAME), "utf8")).not.toContain("grok-4.6");
    expect((await makeStore(dir).getDocument()).profiles.some((profile) =>
      profile.model === "grok-4.6",
    )).toBe(false);
  });

  it("drops stored planner and legacy-role profiles, strips role, and nulls fallbacks that pointed at them", async () => {
    const dir = await makeDir();
    const seeded = await makeStore(dir).getDocument();
    const legacy = JSON.parse(JSON.stringify(seeded)) as {
      revision: number;
      defaultFleet: string[];
      profiles: Record<string, unknown>[];
    };
    for (const profile of legacy.profiles) profile.role = "worker";
    const claude = legacy.profiles.find((p) => p.id === "claude")!;
    // The worker's fallback names the planner profile that is about to be dropped.
    claude.fallbackProfileId = "claude-planner";
    legacy.profiles.push(
      {
        ...claude,
        id: "claude-planner",
        label: "Claude Planner",
        model: "claude-fable-5-1",
        effort: "max",
        fallbackProfileId: null,
        // Same rank as the worker: only legal while planners were ranked apart,
        // so the drop has to happen BEFORE validation or the file is unreadable.
        rank: claude.rank,
        role: "planner",
      },
      {
        ...claude,
        id: "claude-heavy",
        label: "Claude Heavy",
        fallbackProfileId: null,
        rank: claude.rank,
        role: "orchestrator",
      },
    );
    // Non-default revision + fleet prove the file was LOADED and rewritten,
    // not thrown away and reseeded.
    legacy.revision = 7;
    legacy.defaultFleet = ["grok", "custom"];
    await writeFile(join(dir, PROFILES_FILENAME), JSON.stringify(legacy), "utf8");

    const doc = await makeStore(dir).getDocument();
    expect(doc.revision).toBe(7);
    expect(doc.defaultFleet).toEqual(["grok", "custom"]);
    expect(doc.profiles.some((p) => p.id === "claude-planner")).toBe(false);
    expect(doc.profiles.some((p) => p.id === "claude-heavy")).toBe(false);
    expect(doc.profiles.map((p) => p.id).sort()).toEqual(
      seeded.profiles.map((p) => p.id).sort(),
    );
    for (const profile of doc.profiles) {
      expect(profile).not.toHaveProperty("role");
    }
    expect(byId(doc, "claude").fallbackProfileId).toBeNull();
    expect(byId(doc, "codex").fallbackProfileId).toBeNull();

    const onDisk = await readFile(join(dir, PROFILES_FILENAME), "utf8");
    expect(onDisk).not.toContain('"role"');
    expect(onDisk).not.toContain("claude-planner");
    const parsed = JSON.parse(onDisk) as ProfilesDocument;
    expect(parsed.revision).toBe(7);
    expect(parsed.profiles).toEqual(doc.profiles);
    // A second reader finds nothing left to migrate.
    expect(await makeStore(dir).getDocument()).toEqual(doc);
  });

  it("ranks workers in baseline harness order when no registry fleet_order exists", async () => {
    const doc = await makeStore(await makeDir()).getDocument();
    expect(workers(doc).map((p) => p.id)).toEqual([...MODEL_DEFAULTS_HARNESSES]);
    // Ranks are 1..N over the baseline harness list, whatever N currently is —
    // the property is "dense, in list order", not a literal five.
    expect(workers(doc).map((p) => p.rank)).toEqual(
      MODEL_DEFAULTS_HARNESSES.map((_, index) => index + 1),
    );
  });

  it("ranks workers by a project's fleet_order when the registry has one", async () => {
    const dir = await makeDir();
    const store = makeStore(dir, {
      loadRegistry: async () => ({
        fleetOrder: ["grok", "codex"],
        seats: [],
      }),
    });
    const doc = await store.getDocument();
    expect(workers(doc).map((p) => p.id)).toEqual([
      "grok",
      "codex",
      "claude",
      "antigravity",
      "opencode",
      // Appended, not inserted: muse is last in MODEL_DEFAULTS_HARNESSES, so it
      // lands after every harness the fleet order already ranked (86akke6y6).
      "muse",
    ]);
  });

  it("adds a worker profile per distinct registered seat model and tags the free OpenCode pair", async () => {
    const dir = await makeDir();
    const store = makeStore(dir, {
      loadRegistry: async () => ({
        fleetOrder: [],
        seats: [
          { harness: "opencode", model: "llama.cpp/qwen3.8-27b" },
          { harness: "opencode", model: "opencode/mimo-v2.5-free" },
          { harness: "opencode", model: "opencode/muse-spark-1.3-contributor-free" },
          { harness: "opencode", model: "opencode/mimo-v2.5-free" },
        ],
      }),
    });
    const doc = await store.getDocument();
    expect(doc.profiles.some((p) => p.id === "qwen-local")).toBe(false);

    const mimo = byId(doc, "mimo-v2-5-free");
    expect(mimo.harness).toBe("opencode");
    expect(mimo.model).toBe("opencode/mimo-v2.5-free");
    expect(mimo.limits.sharedQuotaGroup).toBe("opencode-zen-free");

    const muse = byId(doc, "muse-spark-1-3-contributor-free");
    expect(muse.model).toBe("opencode/muse-spark-1.3-contributor-free");
    expect(muse.limits.sharedQuotaGroup).toBe("opencode-zen-free");
    for (const profile of doc.profiles) {
      expect(profile.limits.sharedQuotaGroup).toBe(quotaGroupForModel(profile.model));
    }
  });

  it("derives rev-5 quota groups from prefix + free suffix, with no id list", async () => {
    // profiles.json rev 5 as the maintainer set it: these three Zen free ids share one
    // quota group; everything else (local and paid, every harness) has none.
    expect(quotaGroupForModel("opencode/muse-spark-1.3-contributor-free")).toBe(
      "opencode-zen-free",
    );
    expect(quotaGroupForModel("opencode/mimo-v2.5-free")).toBe(
      "opencode-zen-free",
    );
    expect(quotaGroupForModel("opencode/deepseek-v4-flash-free")).toBe(
      "opencode-zen-free",
    );
    expect(quotaGroupForModel("llama.cpp/qwen3.8-27b")).toBeUndefined();
    expect(quotaGroupForModel("opus[1m]")).toBeUndefined();
    expect(quotaGroupForModel("gpt-5.6-terra")).toBeUndefined();
    expect(quotaGroupForModel("grok-4.6")).toBeUndefined();
    expect(quotaGroupForModel("gemini-3.8-flash-high")).toBeUndefined();
    // A paid Zen id and a free id on an unknown prefix stay ungrouped.
    expect(quotaGroupForModel("opencode/nemotron-3-ultra")).toBeUndefined();
    expect(quotaGroupForModel("unknown-vendor/something-free")).toBeUndefined();
  });

  it("does not re-seed an existing file", async () => {
    const dir = await makeDir();
    const first = makeStore(dir);
    const seeded = await first.getDocument();
    const second = makeStore(dir, {
      log: () => {
        throw new Error("must not seed again");
      },
    });
    const loaded = await second.getDocument();
    expect(loaded).toEqual(seeded);
  });

  it("leaves a custom default fleet alone", async () => {
    const store = makeStore(await makeDir());
    const seeded = await store.getDocument();
    const saved = await store.save(seeded.profiles, seeded.revision, ["grok", "custom"]);
    expect(saved.defaultFleet).toEqual(["grok", "custom"]);
    expect(await store.getDocument()).toEqual(saved);
  });
});

describe("validateDefaultFleet", () => {
  it("rejects non-arrays and non-string entries", () => {
    expect(validateDefaultFleet("claude")).toMatchObject({ ok: false, field: "defaultFleet" });
    expect(validateDefaultFleet(["claude", 1])).toMatchObject({ ok: false, field: "defaultFleet" });
    expect(validateDefaultFleet([""])).toMatchObject({ ok: false, field: "defaultFleet" });
  });

  it("dedupes while keeping the written order", () => {
    expect(validateDefaultFleet(["grok", "claude", "grok", "codex"])).toEqual({
      ok: true,
      defaultFleet: ["grok", "claude", "codex"],
    });
  });
});

describe("validateProfiles", () => {
  async function seeded(): Promise<Profile[]> {
    const doc = await makeStore(await makeDir()).getDocument();
    return doc.profiles.map((p) => ({
      ...p,
      capabilities: [...p.capabilities],
      limits: { ...p.limits },
    }));
  }

  function patch(
    list: Profile[],
    id: string,
    override: Partial<Profile>,
  ): Profile[] {
    return list.map((p) => (p.id === id ? { ...p, ...override } : p));
  }

  it("accepts a seeded document", async () => {
    const result = validateProfiles(await seeded());
    expect(result.ok).toBe(true);
  });

  it("rejects a bad slug with field profiles[i].id", async () => {
    const list = await seeded();
    list[0] = { ...list[0]!, id: "Qwen Local" };
    const result = validateProfiles(list);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.field).toBe("profiles[0].id");
    }
  });

  it("rejects an unknown harness", async () => {
    const list = patch(await seeded(), "claude", {
      harness: "gemini" as ModelDefaultsHarness,
    });
    const result = validateProfiles(list);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.field).toMatch(/harness$/);
  });

  it("rejects an unselectable model", async () => {
    const list = patch(await seeded(), "claude", { model: "gpt-5.6-terra" });
    const result = validateProfiles(list);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.field).toMatch(/model$/);
  });

  it("rejects an effort the model does not accept", async () => {
    const list = patch(await seeded(), "claude", { effort: "n/a" });
    const result = validateProfiles(list);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.field).toMatch(/effort$/);
  });

  it("rejects a self fallback", async () => {
    const list = patch(await seeded(), "codex", { fallbackProfileId: "codex" });
    const result = validateProfiles(list);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.field).toMatch(/fallbackProfileId$/);
  });

  it("rejects a cyclic fallback", async () => {
    const list = patch(
      patch(await seeded(), "codex", { fallbackProfileId: "claude" }),
      "claude",
      { fallbackProfileId: "codex" },
    );
    const result = validateProfiles(list);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.field).toMatch(/fallbackProfileId$/);
  });

  it("rejects duplicate rank among non-standby workers", async () => {
    const list = patch(await seeded(), "grok", { rank: 1 });
    const result = validateProfiles(list);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.field).toMatch(/rank$/);
  });

  it("rejects an unknown key on a profile", async () => {
    const list = await seeded();
    const dirty = [{ ...list[0]!, extra: true }, ...list.slice(1)];
    const result = validateProfiles(dirty);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.field).toMatch(/profiles\[0\]/);
  });
});

describe("ProfilesStore revision + atomic write", () => {
  it("rejects a stale PUT with the live document", async () => {
    const store = makeStore(await makeDir());
    const seeded = await store.getDocument();
    const conflict = await store
      .save(seeded.profiles, 0)
      .catch((err: unknown) => err);
    expect(conflict).toBeInstanceOf(ProfilesRevisionConflictError);
    const error = conflict as ProfilesRevisionConflictError;
    expect(error.current.revision).toBe(1);
    expect(error.current.profiles).toEqual(seeded.profiles);
  });

  it("bumps revision on a matching PUT", async () => {
    const store = makeStore(await makeDir());
    const seeded = await store.getDocument();
    const saved = await store.save(seeded.profiles, 1);
    expect(saved.revision).toBe(2);
    expect(saved.profiles).toEqual(seeded.profiles);
  });

  it("writes atomically so a new store instance sees the file and no tmp leftover", async () => {
    const dir = await makeDir();
    const store = makeStore(dir);
    await store.getDocument();
    const names = await readdir(dir);
    expect(names).toContain(PROFILES_FILENAME);
    expect(names.some((name) => name.includes(".tmp"))).toBe(false);
    const raw = JSON.parse(await readFile(join(dir, PROFILES_FILENAME), "utf8")) as {
      revision: number;
    };
    expect(raw.revision).toBe(1);
    await expect(access(join(dir, `${PROFILES_FILENAME}.tmp`))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});

describe("resolveProfileOrder", () => {
  function sample(): Profile[] {
    const base = (id: string, rank: number, standby: boolean): Profile => ({
      id,
      label: id,
      harness: "codex",
      model: "gpt-5.3-codex-spark",
      effort: "high",
      accountRef: null,
      fallbackProfileId: null,
      rank,
      standby,
      capabilities: ["code"],
      limits: {},
    });
    return [
      base("codex", 1, false),
      base("claude", 2, false),
      base("grok", 3, true),
    ];
  }

  it("walks every profile in global rank order with its global standby flag", () => {
    const walk = resolveProfileOrder(sample());
    expect(walk.map((p) => p.id)).toEqual(["codex", "claude", "grok"]);
    expect(walk.map((p) => p.standby)).toEqual([false, false, true]);
  });

  it("takes no per-project order or standby — those hidden lists were removed (2026-09-16)", () => {
    // The only argument is the global profile list; a project row cannot
    // reorder or stand profiles down any more.
    expect(resolveProfileOrder.length).toBe(1);
  });
});

/**
 * 86akke6y6 — Muse could not be picked in `+ Add worker` because
 * `harnessChoices()` derives its options purely from the harnesses
 * `GET /profiles` returns, and `seedProfilesFromBaseline` only ever runs for a
 * FRESH store. the maintainer's store was already at revision 5, so adding `muse` to the
 * baseline alone would have changed nothing on his machine.
 *
 * The fixture below reproduces the SHAPE of that pre-muse store (five
 * harnesses, the Codex Terra standby, three OpenCode Zen free profiles at ranks
 * 6-8) from the baseline constants. It is not a copy of any real profile store
 * and carries no account state.
 */
const PRE_MUSE_HARNESSES = [
  "antigravity",
  "claude",
  "grok",
  "codex",
  "opencode",
] as const satisfies readonly ModelDefaultsHarness[];

const ZEN_FREE_SEATS = [
  {
    id: "muse-spark-1-3-contributor-free",
    model: "opencode/muse-spark-1.3-contributor-free",
  },
  { id: "mimo-v2-5-free", model: "opencode/mimo-v2.5-free" },
  { id: "deepseek-v4-flash-free", model: "opencode/deepseek-v4-flash-free" },
] as const;

const PRE_MUSE_DEFAULT_FLEET = [
  "claude",
  "grok",
  "codex",
  "antigravity",
  "opencode",
] as const;

function preMuseProfiles(): Profile[] {
  const profiles: Profile[] = [];
  const base = {
    accountRef: null,
    fallbackProfileId: null,
    standby: false,
    capabilities: ["code"],
    limits: {},
  } as const;
  PRE_MUSE_HARNESSES.forEach((harness, index) => {
    const baseline = MODEL_DEFAULTS_BASELINE[harness];
    profiles.push({
      ...base,
      id: harness,
      label: harness,
      harness,
      model: baseline.worker.model,
      effort: baseline.worker.effort,
      rank: index + 1,
      fallbackProfileId: harness === "codex" ? "codex-terra-medium" : null,
    });
  });
  profiles.push({
    ...base,
    id: "codex-terra-medium",
    label: "Codex Terra (medium)",
    harness: "codex",
    // Literals, not the (removed) fallback-seed constant: this fixture is the
    // shape of a real pre-migration store already on disk.
    model: "gpt-5.6-sol",
    effort: "medium",
    rank: 1,
    standby: true,
  });
  ZEN_FREE_SEATS.forEach((seat, index) => {
    profiles.push({
      ...base,
      id: seat.id,
      label: seat.model,
      harness: "opencode",
      model: seat.model,
      effort: "n/a",
      rank: PRE_MUSE_HARNESSES.length + index + 1,
      limits: { sharedQuotaGroup: OPENCODE_ZEN_FREE_QUOTA_GROUP },
    });
  });
  return profiles;
}

async function writePreMuseStore(dir: string): Promise<Profile[]> {
  const profiles = preMuseProfiles();
  await writeFile(
    join(dir, PROFILES_FILENAME),
    `${JSON.stringify(
      { revision: 5, profiles, defaultFleet: [...PRE_MUSE_DEFAULT_FLEET] },
      null,
      2,
    )}\n`,
    "utf8",
  );
  return profiles;
}

describe("ProfilesStore backfill of an already-populated store (86akke6y6)", () => {
  it("adds the muse worker profile that a revision-5 store predates", async () => {
    const dir = await makeDir();
    const before = await writePreMuseStore(dir);
    expect(before.some((p) => p.harness === "muse")).toBe(false);

    const logs: string[] = [];
    const doc = await makeStore(dir, { log: (m) => logs.push(m) }).getDocument();

    const muse = byId(doc, "muse");
    expect(muse.harness).toBe("muse");
    expect(muse.standby).toBe(false);
    // Subscription path only: the sentinel model + effort the muse stream
    // already reports, and no fallback that could reroute the seat onto a
    // billable model.
    expect(muse.model).toBe(MUSE_SUBSCRIPTION_PROFILE_MODEL);
    expect(muse.effort).toBe(MUSE_SUBSCRIPTION_EFFORT);
    expect(muse.fallbackProfileId).toBeNull();
    expect(muse.limits).toEqual({});
    // Appended above the highest worker rank already in use (8), so no existing
    // rank is renumbered and no non-standby rank collides.
    expect(muse.rank).toBe(9);
    expect(doc.profiles.some((p) => p.id === "muse-planner")).toBe(false);

    expect(doc.revision).toBe(6);
    expect(logs.some((line) => /backfilled profiles\.json/i.test(line))).toBe(
      true,
    );
  });

  it("leaves every pre-existing profile untouched — id, rank, model, effort, standby, fallback", async () => {
    const dir = await makeDir();
    const before = await writePreMuseStore(dir);
    const doc = await makeStore(dir).getDocument();

    for (const original of before) {
      expect(byId(doc, original.id), `profile ${original.id} changed`).toEqual(
        original,
      );
    }
    // the maintainer's defaultFleet is a setting, not something a schema migration edits.
    expect(doc.defaultFleet).toEqual([...PRE_MUSE_DEFAULT_FLEET]);
  });

  it("keeps every pre-existing harness resolvable at its original rank and model", async () => {
    const dir = await makeDir();
    await writePreMuseStore(dir);
    const doc = await makeStore(dir).getDocument();

    for (const harness of PRE_MUSE_HARNESSES) {
      const rank = PRE_MUSE_HARNESSES.indexOf(harness) + 1;
      const worker = byId(doc, harness);
      expect(worker.harness).toBe(harness);
      expect(worker.model).toBe(MODEL_DEFAULTS_BASELINE[harness].worker.model);
      expect(worker.rank).toBe(rank);
    }
    // The distinct harnesses GET /profiles exposes — exactly what
    // `harnessChoices()` reads — are the old set PLUS muse, in the same order.
    expect([
      ...new Set(doc.profiles.map((p) => p.harness)),
    ]).toEqual([...PRE_MUSE_HARNESSES, "muse"]);
  });

  it("is idempotent — a second load neither re-adds nor bumps the revision", async () => {
    const dir = await makeDir();
    await writePreMuseStore(dir);
    const store = makeStore(dir);
    const first = await store.getDocument();
    const second = await store.getDocument();
    expect(second.revision).toBe(first.revision);
    expect(second.profiles).toEqual(first.profiles);
    expect(second.profiles.filter((p) => p.harness === "muse")).toHaveLength(1);
  });

  it("persists the backfill so the next reader sees it too", async () => {
    const dir = await makeDir();
    await writePreMuseStore(dir);
    await makeStore(dir).getDocument();
    const onDisk = JSON.parse(
      await readFile(join(dir, PROFILES_FILENAME), "utf8"),
    ) as ProfilesDocument;
    expect(onDisk.revision).toBe(6);
    expect(onDisk.profiles.some((p) => p.harness === "muse")).toBe(true);
  });

  it("re-validates cleanly, so a backfilled store round-trips through PUT", async () => {
    const dir = await makeDir();
    await writePreMuseStore(dir);
    const doc = await makeStore(dir).getDocument();
    expect(validateProfiles(doc.profiles).ok).toBe(true);
  });

  it("refuses a muse profile naming anything but the subscription sentinel", () => {
    const result = validateProfiles([
      {
        id: "muse",
        label: "Muse",
        harness: "muse",
        model: "opus[1m]",
        effort: "n/a",
        accountRef: null,
        fallbackProfileId: null,
        rank: 1,
        standby: false,
        capabilities: ["code"],
        limits: {},
      },
    ]);
    expect(result).toMatchObject({
      ok: false,
      error: "Model is not selectable for this harness.",
    });
  });

  it("backfills a store that predates several harnesses at once, still appending", async () => {
    const dir = await makeDir();
    const only = preMuseProfiles().filter(
      (p) => p.harness === "claude" || p.harness === "codex",
    );
    await writeFile(
      join(dir, PROFILES_FILENAME),
      `${JSON.stringify({ revision: 2, profiles: only, defaultFleet: ["claude"] }, null, 2)}\n`,
      "utf8",
    );
    const doc = await makeStore(dir).getDocument();
    // Pre-existing ranks survive; the newcomers take fresh ranks above them, in
    // MODEL_DEFAULTS_HARNESSES order.
    expect(byId(doc, "claude").rank).toBe(2);
    expect(byId(doc, "codex").rank).toBe(4);
    expect(
      doc.profiles
        .filter((p) => !p.standby && p.rank > 4)
        .sort((a, b) => a.rank - b.rank)
        .map((p) => p.id),
    ).toEqual(["grok", "antigravity", "opencode", "muse"]);
    expect(doc.defaultFleet).toEqual(["claude"]);
  });
});

describe("ProfilesStore invalid document preservation", () => {
  it("preserves invalid JSON file byte-identical on read, tryLoad, and save", async () => {
    const dir = await makeDir();
    const filePath = join(dir, PROFILES_FILENAME);
    const brokenContent = "{\n  \"revision\": 12,\n  \"profiles\": [broken json\n";
    await writeFile(filePath, brokenContent, "utf8");

    const store = makeStore(dir);
    await expect(store.getDocument()).rejects.toThrow(MalformedProfilesError);
    await expect(store.getDocument()).rejects.toThrow(PROFILES_INVALID_JSON_MESSAGE);
    expect(await readFile(filePath, "utf8")).toBe(brokenContent);

    await expect(store.tryLoad()).rejects.toThrow(MalformedProfilesError);
    expect(await readFile(filePath, "utf8")).toBe(brokenContent);

    await expect(store.save([], 12)).rejects.toThrow(MalformedProfilesError);
    expect(await readFile(filePath, "utf8")).toBe(brokenContent);
  });

  it("preserves schema-invalid profile file byte-identical on read, tryLoad, and save", async () => {
    const dir = await makeDir();
    const filePath = join(dir, PROFILES_FILENAME);
    const customContent = JSON.stringify({
      revision: 12,
      profiles: [{ id: "custom", label: "Keep my choices" }],
    }, null, 2);
    await writeFile(filePath, customContent, "utf8");

    const store = makeStore(dir);
    await expect(store.getDocument()).rejects.toThrow(MalformedProfilesError);
    await expect(store.getDocument()).rejects.toThrow(PROFILES_MALFORMED_DOCUMENT_MESSAGE);
    expect(await readFile(filePath, "utf8")).toBe(customContent);

    await expect(store.tryLoad()).rejects.toThrow(MalformedProfilesError);
    expect(await readFile(filePath, "utf8")).toBe(customContent);

    await expect(store.save([], 12)).rejects.toThrow(MalformedProfilesError);
    expect(await readFile(filePath, "utf8")).toBe(customContent);
  });

  it("accepts a live-only model only when the inventory supplies it", () => {
    const liveOnly = {
      id: "codex-live", label: "Codex Live", harness: "codex", model: "gpt-9-live", effort: "high",
      accountRef: null, fallbackProfileId: null, rank: 1, standby: false, capabilities: ["code"], limits: {},
    };
    const inventory = {
      claude: { source: "static" as const, error: null, models: [] as never[] },
      codex: { source: "live" as const, error: null, models: [{ id: "gpt-9-live", label: "GPT 9 Live", efforts: ["medium", "high"] as readonly string[] }] },
      grok: { source: "static" as const, error: null, models: [] as never[] },
      antigravity: { source: "static" as const, error: null, models: [] as never[] },
      opencode: { source: "static" as const, error: null, models: [] as never[] },
      muse: { source: "static" as const, error: null, models: [] as never[] },
    };
    expect(validateProfiles([liveOnly])).toMatchObject({ ok: false, field: "profiles[0].model" });
    expect(validateProfiles([liveOnly], inventory)).toMatchObject({ ok: true });
    // The inventory's efforts bound the effort: ultra is not listed for it.
    expect(validateProfiles([{ ...liveOnly, effort: "ultra" }], inventory)).toMatchObject({ ok: false, field: "profiles[0].effort" });
  });

  it("reads a live-only document when a getter is configured, whatever the getter returns", async () => {
    const emptyInventory = {
      claude: { source: "static" as const, error: null, models: [] as never[] },
      codex: { source: "static" as const, error: null, models: [] as never[] },
      grok: { source: "static" as const, error: null, models: [] as never[] },
      antigravity: { source: "static" as const, error: null, models: [] as never[] },
      opencode: { source: "static" as const, error: null, models: [] as never[] },
      muse: { source: "static" as const, error: null, models: [] as never[] },
    };
    const liveOnlyDoc = JSON.stringify({
      revision: 4,
      profiles: [{
        id: "codex", label: "Codex Live", harness: "codex", model: "gpt-9-live", effort: "ultra",
        accountRef: null, fallbackProfileId: null, rank: 1, standby: false, capabilities: ["code"], limits: {},
      }],
      defaultFleet: ["codex"],
    }, null, 2);

    for (const getter of [() => emptyInventory, () => null]) {
      const dir = await makeDir();
      await writeFile(join(dir, PROFILES_FILENAME), liveOnlyDoc, "utf8");
      const store = makeStore(dir, { inventory: getter });
      const doc = await store.getDocument();
      expect(doc.profiles.find((p) => p.id === "codex")).toMatchObject({ model: "gpt-9-live", effort: "ultra" });
      expect(await store.tryLoad()).not.toBeNull();
    }

    // The getter is called at each use, not captured at construction.
    const dir = await makeDir();
    await writeFile(join(dir, PROFILES_FILENAME), liveOnlyDoc, "utf8");
    let current: typeof emptyInventory | null = emptyInventory;
    const store = makeStore(dir, { inventory: () => current });
    expect((await store.getDocument()).profiles.find((p) => p.id === "codex")?.model).toBe("gpt-9-live");
    current = null;
    expect((await store.getDocument()).profiles.find((p) => p.id === "codex")?.model).toBe("gpt-9-live");
  });

  it("still rejects a live-only document on save with no matching inventory, and on read with no getter", async () => {
    const liveOnlyDoc = JSON.stringify({
      revision: 4,
      profiles: [{
        id: "codex", label: "Codex Live", harness: "codex", model: "gpt-9-live", effort: "high",
        accountRef: null, fallbackProfileId: null, rank: 1, standby: false, capabilities: ["code"], limits: {},
      }],
      defaultFleet: ["codex"],
    }, null, 2);

    const dir = await makeDir();
    await writeFile(join(dir, PROFILES_FILENAME), liveOnlyDoc, "utf8");
    const store = makeStore(dir, { inventory: () => null });
    const doc = await store.getDocument();
    await expect(store.save(doc.profiles, doc.revision)).rejects.toThrow(ProfilesValidationError);

    const plainDir = await makeDir();
    await writeFile(join(plainDir, PROFILES_FILENAME), liveOnlyDoc, "utf8");
    const plainStore = makeStore(plainDir);
    await expect(plainStore.getDocument()).rejects.toThrow(MalformedProfilesError);
    expect(await readFile(join(plainDir, PROFILES_FILENAME), "utf8")).toBe(liveOnlyDoc);
  });

  it("only seeds default baseline when file does not exist (ENOENT)", async () => {
    const dir = await makeDir();
    const filePath = join(dir, PROFILES_FILENAME);
    const store = makeStore(dir);
    const doc = await store.getDocument();
    expect(doc.revision).toBe(1);
    expect(await readFile(filePath, "utf8")).toContain('"revision": 1');
  });
});

