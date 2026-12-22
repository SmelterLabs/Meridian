import { access, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  MODEL_DEFAULTS_BASELINE,
  MODEL_DEFAULTS_HARNESSES,
  MUSE_SUBSCRIPTION_EFFORT,
  MUSE_SUBSCRIPTION_PROFILE_MODEL,
  OPENCODE_MODEL,
  SHARED_MODELS,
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


function makeStore(
  dir: string,
  options: ConstructorParameters<typeof ProfilesStore>[1] = {},
): ProfilesStore {
  return new ProfilesStore(dir, {
    ...options,
  });
}

function byId(doc: ProfilesDocument, id: string): Profile {
  const profile = doc.profiles.find((item) => item.id === id);
  expect(profile, `missing profile ${id}`).toBeDefined();
  return profile!;
}

describe("ProfilesStore seed from baseline", () => {
  it("writes revision 1 with one primary per harness and no Codex fallback", async () => {
    const dir = await makeDir();
    const logs: string[] = [];
    const store = makeStore(dir, {
      log: (message) => logs.push(message),
    });
    const doc = await store.getDocument();
    expect(doc.revision).toBe(1);
    expect(logs.some((line) => /seeded profiles/i.test(line))).toBe(true);

    for (const harness of MODEL_DEFAULTS_HARNESSES) {
      const primary = byId(doc, harness);
      expect(primary.harness).toBe(harness);
      expect(primary.model).toBe(MODEL_DEFAULTS_BASELINE[harness].primary.model);
      expect(primary.effort).toBe(MODEL_DEFAULTS_BASELINE[harness].primary.effort);
      expect(doc.profiles.some((p) => p.id === `${harness}-planner`)).toBe(false);
    }
    expect(doc.profiles).toHaveLength(MODEL_DEFAULTS_HARNESSES.length);
    for (const profile of doc.profiles) {
      expect(profile).not.toHaveProperty("role");
    }

    expect(doc.profiles.some((p) => p.id === "codex-terra-medium")).toBe(false);
    expect(byId(doc, "codex").fallbackProfileId).toBeNull();
  });

  it("a new install's OpenCode profile is OpenCode's own default, and a saved choice is never replaced by it", async () => {
    // New install: no provider's model is named for the person.
    const fresh = await makeStore(await makeDir()).getDocument();
    expect(byId(fresh, "opencode")).toMatchObject({ model: "default", effort: "n/a" });

    // An install from before the default changed has its model saved in the profile, and keeps it.
    const dir = await makeDir();
    const saved = JSON.parse(JSON.stringify(fresh));
    saved.profiles.find((profile: { id: string }) => profile.id === "opencode").model = "zai/glm-5.3";
    await writeFile(join(dir, PROFILES_FILENAME), JSON.stringify(saved), "utf8");
    const logs: string[] = [];
    const kept = await makeStore(dir, { log: (message) => logs.push(message) }).getDocument();
    expect(byId(kept, "opencode").model).toBe("zai/glm-5.3");
    expect(logs).toEqual([]);
    expect(JSON.parse(await readFile(join(dir, PROFILES_FILENAME), "utf8"))).toEqual(saved);
  });

  it("moves a saved profile off a provider Meridian no longer configures, onto the harness default, and logs it once", async () => {
    const [retiredProvider] = SHARED_MODELS.harnesses.opencode!.retiredProviders!;
    const stored = `${retiredProvider}/finch-7b`;
    const dir = await makeDir();
    const seeded = JSON.parse(JSON.stringify(await makeStore(dir).getDocument()));
    const opencode = seeded.profiles.find((profile: { harness: string }) => profile.harness === "opencode");
    opencode.model = stored;
    seeded.profiles.push({ ...opencode, id: "opencode-own", label: "Own provider", rank: 99, model: "example-local/finch-7b" });
    await writeFile(join(dir, PROFILES_FILENAME), JSON.stringify(seeded), "utf8");

    const logs: string[] = [];
    const store = makeStore(dir, { log: (message) => logs.push(message) });
    const migrated = await store.getDocument();
    expect(byId(migrated, opencode.id).model).toBe(OPENCODE_MODEL);
    // A provider Meridian never configured is the user's own and is left alone.
    expect(byId(migrated, "opencode-own").model).toBe("example-local/finch-7b");
    expect(logs).toEqual([
      `[bridge] profile "${opencode.id}": retired opencode model "${stored}" is no longer available; it now uses "${OPENCODE_MODEL}"`,
    ]);
    expect(await readFile(join(dir, PROFILES_FILENAME), "utf8")).not.toContain(stored);

    // Saved: the next read has nothing to migrate and says nothing.
    await store.getDocument();
    expect(logs).toHaveLength(1);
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
    // The primary's fallback names the planner profile that is about to be dropped.
    claude.fallbackProfileId = "claude-planner";
    legacy.profiles.push(
      {
        ...claude,
        id: "claude-planner",
        label: "Claude Planner",
        model: "claude-fable-5-1",
        effort: "max",
        fallbackProfileId: null,
        // Same rank as the primary: only legal while planners were ranked apart,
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

  it("ranks activeProfiles in baseline harness order", async () => {
    const doc = await makeStore(await makeDir()).getDocument();
    expect(doc.profiles.map((p) => p.id)).toEqual([...MODEL_DEFAULTS_HARNESSES]);
    // Ranks are 1..N over the baseline harness list, whatever N currently is —
    // the property is "dense, in list order", not a literal five.
    expect(doc.profiles.map((p) => p.rank)).toEqual(
      MODEL_DEFAULTS_HARNESSES.map((_, index) => index + 1),
    );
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
    expect(quotaGroupForModel("example-local/qwen9.9-11b")).toBeUndefined();
    expect(quotaGroupForModel("opus[1m]")).toBeUndefined();
    expect(quotaGroupForModel("gpt-5.6-terra")).toBeUndefined();
    expect(quotaGroupForModel("grok-4.6")).toBeUndefined();
    expect(quotaGroupForModel("gemini-3.8-flash-high")).toBeUndefined();
    // A paid Zen id and a free id on an unknown prefix stay ungrouped.
    expect(quotaGroupForModel("opencode/nemotron-3-ultra")).toBeUndefined();
    expect(quotaGroupForModel("unknown-vendor/something-free")).toBeUndefined();
  });

  it("keeps models and account bindings when retired flags allowed overlapping ranks", async () => {
    const dir = await makeDir();
    const store = makeStore(dir);
    const doc = await store.getDocument();
    const extra = { ...byId(doc, "claude"), id: "other", rank: 1 };
    await writeFile(store.filePath, JSON.stringify({
      ...doc, defaultFleet: ["claude"], profiles: [{ ...extra, standby: true }, ...doc.profiles],
    }));
    const loaded = await store.getDocument();
    expect(byId(loaded, "other")).toEqual({ ...extra, rank: doc.profiles.length + 1 });
    expect(loaded.profiles.slice(1)).toEqual(doc.profiles);
    expect(JSON.parse(await readFile(store.filePath, "utf8"))).toEqual(loaded);
    expect(loaded).not.toHaveProperty("defaultFleet");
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

  it("rejects duplicate rank among profiles", async () => {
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
    const base = (id: string, rank: number): Profile => ({
      id,
      label: id,
      harness: "codex",
      model: "gpt-5.3-codex-spark",
      effort: "high",
      accountRef: null,
      fallbackProfileId: null,
      rank,
      capabilities: ["code"],
      limits: {},
    });
    return [
      base("codex", 1),
      base("claude", 2),
      base("grok", 3),
    ];
  }

  it("walks every profile in global rank order", () => {
    const walk = resolveProfileOrder(sample());
    expect(walk.map((p) => p.id)).toEqual(["codex", "claude", "grok"]);
  });

});

const PRE_MUSE_HARNESSES = [
  "antigravity",
  "claude",
  "grok",
  "codex",
  "opencode",
] as const satisfies readonly ModelDefaultsHarness[];

const ZEN_FREE_PROFILES = [
  {
    id: "muse-spark-1-3-contributor-free",
    model: "opencode/muse-spark-1.3-contributor-free",
  },
  { id: "mimo-v2-5-free", model: "opencode/mimo-v2.5-free" },
  { id: "deepseek-v4-flash-free", model: "opencode/deepseek-v4-flash-free" },
] as const;

function preMuseProfiles(): Profile[] {
  const profiles: Profile[] = [];
  const base = {
    accountRef: null,
    fallbackProfileId: null,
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
      model: baseline.primary.model,
      effort: baseline.primary.effort,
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
    model: "gpt-6.2-sol",
    effort: "medium",
    rank: 9,
  });
  ZEN_FREE_PROFILES.forEach((entry, index) => {
    profiles.push({
      ...base,
      id: entry.id,
      label: entry.model,
      harness: "opencode",
      model: entry.model,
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
      { revision: 5, profiles },
      null,
      2,
    )}\n`,
    "utf8",
  );
  return profiles;
}

describe("ProfilesStore backfill of an already-populated store (86akke6y6)", () => {
  it("adds the muse primary profile that a revision-5 store predates", async () => {
    const dir = await makeDir();
    const before = await writePreMuseStore(dir);
    expect(before.some((p) => p.harness === "muse")).toBe(false);

    const logs: string[] = [];
    const doc = await makeStore(dir, { log: (m) => logs.push(m) }).getDocument();

    const muse = byId(doc, "muse");
    expect(muse.harness).toBe("muse");
    // Subscription path only: the sentinel model + effort the muse stream
    // already reports, and no fallback that could reroute the entry onto a
    // billable model.
    expect(muse.model).toBe(MUSE_SUBSCRIPTION_PROFILE_MODEL);
    expect(muse.effort).toBe(MUSE_SUBSCRIPTION_EFFORT);
    expect(muse.fallbackProfileId).toBeNull();
    expect(muse.limits).toEqual({});
    // Appended above the highest primary rank already in use (9), so no existing
    // rank is renumbered and no rank collides.
    expect(muse.rank).toBe(10);
    expect(doc.profiles.some((p) => p.id === "muse-planner")).toBe(false);

    expect(doc.revision).toBe(6);
    expect(logs.some((line) => /backfilled profiles\.json/i.test(line))).toBe(
      true,
    );
  });

  it("leaves every pre-existing profile untouched — id, rank, model, effort, fallback", async () => {
    const dir = await makeDir();
    const before = await writePreMuseStore(dir);
    const doc = await makeStore(dir).getDocument();

    for (const original of before) {
      expect(byId(doc, original.id), `profile ${original.id} changed`).toEqual(
        original,
      );
    }
  });

  it("keeps every pre-existing harness resolvable at its original rank and model", async () => {
    const dir = await makeDir();
    await writePreMuseStore(dir);
    const doc = await makeStore(dir).getDocument();

    for (const harness of PRE_MUSE_HARNESSES) {
      const rank = PRE_MUSE_HARNESSES.indexOf(harness) + 1;
      const primary = byId(doc, harness);
      expect(primary.harness).toBe(harness);
      expect(primary.model).toBe(MODEL_DEFAULTS_BASELINE[harness].primary.model);
      expect(primary.rank).toBe(rank);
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
      `${JSON.stringify({ revision: 2, profiles: only }, null, 2)}\n`,
      "utf8",
    );
    const doc = await makeStore(dir).getDocument();
    // Pre-existing ranks survive; the newcomers take fresh ranks above them, in
    // MODEL_DEFAULTS_HARNESSES order.
    expect(byId(doc, "claude").rank).toBe(2);
    expect(byId(doc, "codex").rank).toBe(4);
    expect(
      doc.profiles
        .filter((p) => p.rank > Math.max(...only.map((original) => original.rank)))
        .sort((a, b) => a.rank - b.rank)
        .map((p) => p.id),
    ).toEqual(["grok", "antigravity", "opencode", "muse"]);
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
      accountRef: null, fallbackProfileId: null, rank: 1, capabilities: ["code"], limits: {},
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
        accountRef: null, fallbackProfileId: null, rank: 1, capabilities: ["code"], limits: {},
      }],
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
        accountRef: null, fallbackProfileId: null, rank: 1, capabilities: ["code"], limits: {},
      }],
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
