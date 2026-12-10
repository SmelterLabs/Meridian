import { afterEach, describe, expect, it } from "vitest";

import {
  firstRankedNonStandbyProfile,
  getCachedSeatRoster,
  isOpenableHarness,
  mapDaemonPtySessions,
  orderedProfilesForLaunch,
  publishSeatRoster,
  proveFreshRetirement,
  sameShallowRecords,
  subscribeSeatRoster,
  resetSeatRosterForTesting,
  resolveSeatIdentity,
  resolveWorkerLaunch,
  RETIREMENT_PTY_UNAVAILABLE,
  seatHasActiveTerminalOutput,
  seatPresentation,
  seatRetirementBlocked,
} from "./seatPresentation";
import { seatTileTitle, mcSessionFromPanel, seatDisplay } from "./railLabel";
import type { RailProfile } from "./railLabel";

const GROK: RailProfile = {
  id: "grok",
  label: "Grok 4.7",
  harness: "grok",
  model: "grok-4.7",
};
const OPENCODE: RailProfile = {
  id: "opencode",
  label: "Local Qwen 3.8",
  harness: "opencode",
  model: "llama.cpp/qwen3.8-27b",
};

afterEach(() => {
  resetSeatRosterForTesting();
});

describe("seatPresentation", () => {
  it("labels from the registry number, never the folder name", () => {
    expect(
      seatPresentation({
        id: "meridian-w6",
        number: 6,
        label: "Meridian W6",
      }).label,
    ).toBe("Worker 6");
  });

  it("strips a legacy (was …) suffix when number is missing", () => {
    expect(
      seatPresentation({
        id: "meridian-opencode",
        label: "Worker 10 (was Meridian Opencode)",
      }).label,
    ).toBe("Worker 10");
  });

  it("falls back to the seat id when label and number are missing", () => {
    expect(seatPresentation({ id: "meridian-w5" }).label).toBe("meridian-w5");
  });

  it("a merely open tile never names an idle seat (86akh6pww)", () => {
    const shown = seatDisplay(
      {
        id: "meridian-w10",
        number: 10,
        lastProfileId: "grok",
        tile: {
          profileId: "opencode",
          harness: "opencode",
          model: "llama.cpp/qwen3.8-27b",
        },
      },
      { profiles: [GROK, OPENCODE] },
    );
    expect(shown.profileId).toBeNull();
    expect(shown.profileLabel).toBe("");
    expect(shown.primary).toBe("Worker 10");
  });

  it("an idle seat with lastProfileId set renders no profile text (86akh6pww)", () => {
    const shown = seatPresentation(
      {
        id: "meridian-grok",
        number: 7,
        lastProfileId: "grok",
      },
      { profiles: [GROK] },
    );
    expect(shown.badge).toBe("");
    expect(shown.title).toBe("Worker 7");
  });

  it("recognizes fresh-but-equivalent metadata poll records", () => {
    const first = [
      { id: "opencode", label: "Local Qwen 3.8", harness: "opencode", model: "qwen" },
    ];
    const equivalent = first.map((record) => ({ ...record }));

    expect(sameShallowRecords(first, equivalent)).toBe(true);
    expect(sameShallowRecords(first, [{ ...equivalent[0], model: "qwen-next" }])).toBe(false);
  });

  it("does not notify seat consumers for an unchanged poll snapshot", () => {
    let notifications = 0;
    const unsubscribe = subscribeSeatRoster(() => {
      notifications += 1;
    });
    const snapshot = {
      workers: [{ id: "meridian-w6", number: 6, folder: "C:\\dev\\Atlas-w6" }],
      profiles: [OPENCODE],
      railRows: [],
      ptySessions: [],
    };

    publishSeatRoster(snapshot);
    publishSeatRoster({
      ...snapshot,
      workers: [...snapshot.workers],
      profiles: [...snapshot.profiles],
      railRows: [...snapshot.railRows],
      ptySessions: [...snapshot.ptySessions],
    });

    unsubscribe();
    expect(notifications).toBe(1);
  });

  describe("roster cache contract (R07)", () => {
    const WORKER = { id: "meridian-w6", number: 6, folder: "C:\\dev\\Atlas-w6" };
    const ACCOUNTS = [
      { id: "codex_personal", label: "Codex Personal", provider: "codex" },
      { id: "codex_work_1", label: "Codex Work 1", provider: "codex" },
    ];
    const POLICY = {
      enabled: true,
      policies: [
        { provider: "codex", primary: "codex_work_1", fallbackOrder: ["codex_personal"], automaticFallback: true },
      ],
    };

    it("an authoritative empty profiles array clears cached identities", () => {
      let notifications = 0;
      const unsubscribe = subscribeSeatRoster(() => {
        notifications += 1;
      });
      publishSeatRoster({ workers: [WORKER], profiles: [GROK] });
      publishSeatRoster({ workers: [WORKER], profiles: [] });
      unsubscribe();
      expect(getCachedSeatRoster().profiles).toEqual([]);
      expect(notifications).toBe(2);
    });

    it("an authoritative empty accounts array clears the cached list", () => {
      // Cache-contract framing: an empty array is data (clear), not proof
      // that the fixed account registry lost a row.
      publishSeatRoster({ workers: [WORKER], profiles: [GROK], accounts: ACCOUNTS });
      expect(getCachedSeatRoster().accounts).toHaveLength(2);
      publishSeatRoster({ workers: [WORKER], profiles: [GROK], accounts: [] });
      expect(getCachedSeatRoster().accounts).toEqual([]);
    });

    it("an omitted accounts field preserves the cache across a failed read", () => {
      publishSeatRoster({ workers: [WORKER], profiles: [GROK], accounts: ACCOUNTS });
      publishSeatRoster({ workers: [WORKER], profiles: [GROK] });
      expect(getCachedSeatRoster().accounts).toHaveLength(2);
    });

    it("repopulated data replaces an emptied cache", () => {
      publishSeatRoster({ workers: [WORKER], profiles: [GROK], accounts: ACCOUNTS });
      publishSeatRoster({ workers: [WORKER], profiles: [], accounts: [] });
      expect(getCachedSeatRoster().profiles).toEqual([]);
      publishSeatRoster({ workers: [WORKER], profiles: [OPENCODE], accounts: ACCOUNTS });
      expect(getCachedSeatRoster().profiles).toEqual([OPENCODE]);
      expect(getCachedSeatRoster().accounts).toHaveLength(2);
    });

    it("a null account policy keeps the last known policy", () => {
      publishSeatRoster({
        workers: [WORKER],
        profiles: [GROK],
        accounts: ACCOUNTS,
        accountPolicy: POLICY,
      });
      publishSeatRoster({
        workers: [WORKER],
        profiles: [GROK],
        accounts: ACCOUNTS,
        accountPolicy: null,
      });
      expect(getCachedSeatRoster().accountPolicy).toEqual(POLICY);
    });
  });

  it("is unnamed rather than idle when no configured harness exists", () => {
    const shown = seatPresentation({ id: "meridian-w6", number: 6 });
    expect(shown.harness).toBeNull();
    expect(shown.model).toBeNull();
    expect(shown.badge).toBe("");
    expect(shown.title).toBe("Worker 6");
  });

  it("an idle seat reads literally idle — tile and lastProfileId never name it (86akh6pww)", () => {
    const seat = {
      id: "meridian-w3",
      number: 3,
      lastProfileId: "grok",
    };
    const ctx = {
      profiles: [GROK],
      tile: { harness: "antigravity" },
    };
    const identity = resolveSeatIdentity(seat, ctx);
    const display = seatDisplay(seat, ctx, ctx.tile);
    const tab = seatTileTitle(seat, ctx, ctx.tile);
    expect(identity.configured.harness).toBeNull();
    expect(identity.lastRan.profileId).toBe("grok");
    expect(identity.shown.harness).toBeNull();
    expect(identity.shown.label).toBe("");
    expect(display.profileLabel).toBe("");
    expect(display.primary).toBe("Worker 3");
    expect(tab).toBe("Worker 3 · idle");
  });

  it("an idle seat keeps history out of the resolved identity; seatDisplay shows the configured row (86akm8td9)", () => {
    const seat = {
      id: "meridian-w6",
      number: 6,
      harness: "grok",
      model: "grok-4.7",
      lastProfileId: "claude",
    };
    const ctx = {
      profiles: [
        GROK,
        {
          id: "claude",
          label: "Claude Opus",
          harness: "claude",
          model: "opus[1m]",
        },
      ],
    };
    const shown = seatPresentation(seat, ctx);
    const identity = resolveSeatIdentity(seat, ctx);
    expect(identity.configured.harness).toBe("grok");
    expect(identity.lastRan.profileId).toBe("claude");
    expect(shown.badge).toBe("");
    expect(shown.title).toBe("Worker 6");
    // The rendered display names the CONFIGURED row (Grok), never the
    // lastProfileId history (Claude).
    const display = seatDisplay(seat, ctx);
    expect(display.primary).toBe("Worker 6 · Grok 4.7");
    expect(display.primary).not.toContain("Claude");
  });

  it("does not invent a title from lastProfileId for a labelled seat", () => {
    const shown = seatPresentation(
      {
        id: "atlas-planner",
        label: "Atlas Planner",
        lastProfileId: "grok",
      },
      { profiles: [GROK] },
    );
    expect(shown.label).toBe("Atlas Planner");
    expect(shown.title).not.toBe("Atlas Planner · Grok");
  });
});

describe("resolveWorkerLaunch", () => {
  // Rank 1 in the global store and standby in every project that matters —
  // exactly the row the old ranked fallback handed to every fresh seat.
  const ANTIGRAVITY: RailProfile = {
    id: "antigravity",
    label: "Antigravity",
    harness: "antigravity",
    model: "gemini-4-hydrogen-high",
    rank: 1,
  };
  const profiles = [ANTIGRAVITY, GROK, OPENCODE];

  it("launches the seat's recorded profile", () => {
    expect(
      resolveWorkerLaunch({ lastProfileId: "opencode" }, profiles),
    ).toEqual({
      harness: "opencode",
      model: "llama.cpp/qwen3.8-27b",
      profileId: "opencode",
    });
  });

  it("refuses a recorded profile that contradicts the configured harness", () => {
    expect(
      resolveWorkerLaunch(
        { lastProfileId: "grok", harness: "claude", model: "opus[1m]" },
        profiles,
      ),
    ).toBeNull();
  });

  it("carries the recorded id when duplicate profiles share the same harness and model", () => {
    const duplicateProfiles: RailProfile[] = [
      { id: "grok-account-a", label: "Grok A", harness: "grok", model: GROK.model },
      { id: "grok-account-b", label: "Grok B", harness: "grok", model: GROK.model },
    ];
    expect(
      resolveWorkerLaunch(
        { lastProfileId: "grok-account-b", harness: "grok", model: GROK.model },
        duplicateProfiles,
      ),
    ).toEqual({
      harness: "grok",
      model: GROK.model,
      profileId: "grok-account-b",
    });
  });

  it("falls back to the row's own harness when no profile is recorded", () => {
    expect(
      resolveWorkerLaunch({ harness: "claude", model: "opus[1m]" }, profiles),
    ).toEqual({ harness: "claude", model: "opus[1m]" });
    expect(resolveWorkerLaunch({ harness: "claude" }, profiles)).toEqual({
      harness: "claude",
    });
  });

  it("treats muse as openable and opens a Muse-configured seat (86akke6y6 rework)", () => {
    expect(isOpenableHarness("muse")).toBe(true);
    expect(isOpenableHarness("cmd")).toBe(false);
    expect(isOpenableHarness("nope")).toBe(false);
    const MUSE: RailProfile = {
      id: "muse",
      label: "Muse",
      harness: "muse",
      model: "",
    };
    expect(
      resolveWorkerLaunch(
        { lastProfileId: "muse", harness: "muse" },
        [...profiles, MUSE],
      ),
    ).toEqual({ harness: "muse", profileId: "muse" });
    expect(resolveWorkerLaunch({ harness: "muse" }, [...profiles, MUSE])).toEqual({
      harness: "muse",
    });
  });

  it("never substitutes Grok for a standby seat — it opens that seat's OWN row identity (86akm8tcg)", () => {
    expect(
      resolveWorkerLaunch(
        { lastProfileId: "opencode", harness: "opencode", model: "stale-model" },
        profiles,
        { profileOrder: ["opencode", "grok"], profileStandby: ["opencode"] },
      ),
    ).toEqual({ harness: "opencode", model: "stale-model" });
  });

  it("opens a seat configured on a project-standby profile on that profile — never a substitute, never nothing", () => {
    expect(
      resolveWorkerLaunch(
        {
          lastProfileId: "antigravity",
          harness: "antigravity",
          model: ANTIGRAVITY.model,
        },
        profiles,
        { profileOrder: ["opencode", "grok", "antigravity"], profileStandby: ["antigravity", "opencode"] },
      ),
    ).toEqual({
      harness: "antigravity",
      model: ANTIGRAVITY.model,
      profileId: "antigravity",
    });
    // Globally-standby profiles open the same way.
    expect(
      resolveWorkerLaunch(
        { lastProfileId: "opencode", harness: "opencode", model: OPENCODE.model },
        [ANTIGRAVITY, GROK, { ...OPENCODE, standby: true }],
        { profileOrder: ["grok"], profileStandby: [] },
      ),
    ).toEqual({
      harness: "opencode",
      model: OPENCODE.model,
      profileId: "opencode",
    });
  });

  it("refuses a conflicting configured identity even when the profile is eligible", () => {
    expect(
      resolveWorkerLaunch(
        { lastProfileId: "grok", harness: "claude", model: "stale-model" },
        profiles,
        { profileOrder: ["grok", "opencode"] },
      ),
    ).toBeNull();
  });

  it("does not select a ranked profile just to open an unassigned seat", () => {
    expect(
      resolveWorkerLaunch(
        {},
        profiles,
        { profileOrder: ["opencode"], profileStandby: ["opencode"] },
      ),
    ).toBeNull();
  });

  it("excludes profile-level standby profiles", () => {
    const globallyStandby = { ...ANTIGRAVITY, standby: true };
    expect(
      firstRankedNonStandbyProfile(
        [globallyStandby, GROK],
        { profileOrder: ["antigravity", "grok"] },
      ),
    ).toEqual(GROK);
  });

  it("does not substitute a canonical model for a different configured model", () => {
    expect(
      resolveWorkerLaunch(
        { harness: "grok", model: "stale-row-model" },
        profiles,
        { profileOrder: ["grok", "opencode"] },
      ),
    ).toBeNull();
  });

  it("blocks a deleted identity instead of substituting a ranked profile", () => {
    expect(
      resolveWorkerLaunch(
        { lastProfileId: "deleted-profile", harness: "claude", model: "stale-row-model" },
        profiles,
        { profileOrder: ["grok", "opencode"] },
      ),
    ).toBeNull();
  });

  it("returns null when every project profile is excluded, even with stale row identity", () => {
    expect(
      resolveWorkerLaunch(
        {
          lastProfileId: "deleted-profile",
          harness: "antigravity",
          model: "gemini-stale",
        },
        profiles,
        {
          profileOrder: ["grok", "opencode"],
          profileStandby: ["grok", "opencode", "antigravity"],
        },
      ),
    ).toBeNull();
  });

  it("treats an explicit empty/default policy as authoritative", () => {
    expect(
      resolveWorkerLaunch(
        { harness: "claude", model: "legacy-model" },
        profiles,
        { profileOrder: [], profileStandby: [] },
      ),
    ).toBeNull();
  });

  it("keeps the legacy direct fallback when policy fields are absent or unusable", () => {
    expect(
      resolveWorkerLaunch(
        { harness: "claude", model: "legacy-model" },
        profiles,
        {},
      ),
    ).toEqual({ harness: "claude", model: "legacy-model" });
    expect(
      resolveWorkerLaunch(
        { harness: "claude", model: "legacy-model" },
        profiles,
        { profileOrder: "not-an-array" as unknown as string[] },
      ),
    ).toEqual({ harness: "claude", model: "legacy-model" });
    expect(
      resolveWorkerLaunch(
        { harness: "claude", model: "legacy-model" },
        profiles,
        null,
      ),
    ).toEqual({ harness: "claude", model: "legacy-model" });
  });

  it("handles camel/snake conflicts without dropping a standby exclusion", () => {
    expect(
      orderedProfilesForLaunch(profiles, {
        profileOrder: ["grok", "opencode"],
        profile_order: ["opencode", "grok"],
      }).map((profile) => profile.id),
    ).toEqual(["grok", "opencode", "antigravity"]);
    expect(
      resolveWorkerLaunch(
        { harness: "grok", model: "stale-row-model" },
        profiles,
        {
          profileOrder: ["grok", "opencode"],
          profile_order: ["opencode", "grok"],
          profile_standby: ["grok"],
        },
      ),
    ).toBeNull();
  });

  it("returns null for an authoritative policy with no eligible profile", () => {
    expect(
      resolveWorkerLaunch(
        { harness: "claude", model: "legacy-model" },
        [],
        { profileOrder: [], profileStandby: [] },
      ),
    ).toBeNull();
  });

  it("keeps the no-policy direct model override and does not invent a profile", () => {
    expect(
      resolveWorkerLaunch({ harness: "claude", model: "legacy-model" }, profiles),
    ).toEqual({ harness: "claude", model: "legacy-model" });
    expect(resolveWorkerLaunch({ harness: "claude" }, profiles)).toEqual({
      harness: "claude",
    });
  });

  it("keeps an absent project row on the legacy path", () => {
    expect(
      resolveWorkerLaunch({ harness: "antigravity", model: "legacy-model" }, profiles, undefined),
    ).toEqual({ harness: "antigravity", model: "legacy-model" });
  });

  it("does not revive an excluded last profile through its direct harness — the row opens as itself (86akm8tcg)", () => {
    expect(
      resolveWorkerLaunch(
        {
          lastProfileId: "grok",
          harness: "grok",
          model: "stale-row-model",
        },
        profiles,
        { profileOrder: ["grok", "opencode"], profileStandby: ["grok", "opencode", "antigravity"] },
      ),
    ).toEqual({ harness: "grok", model: "stale-row-model" });
  });

  it("uses a direct harness's exact eligible model when multiple profiles share it", () => {
    const shared = [
      { ...GROK, id: "grok-default", model: "grok-default", rank: 1 },
      { ...GROK, id: "grok-spark", model: "grok-spark", rank: 2 },
    ];
    expect(
      resolveWorkerLaunch(
        { harness: "grok", model: "grok-spark" },
        shared,
        { profileOrder: ["grok-default", "grok-spark"] },
      ),
    ).toEqual({
      harness: "grok",
      model: "grok-spark",
      profileId: "grok-spark",
    });
  });

  describe("86akm8tcg: a seat whose model has no matching profile still opens", () => {
    const seed = (model: string) => ({
      lastProfileId: "opencode",
      harness: "opencode",
      model,
    });

    it.each([
      ["Nous Portal", "nous/nvidia/nemotron-3-ultra-550b-a55b"],
      ["OpenRouter", "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free"],
      ["OpenCode Zen with no profile", "opencode/nemotron-3.5-lightning-free"],
    ])("opens a %s seat on the model it was created with, not the seed profile's Qwen", (_source, model) => {
      expect(resolveWorkerLaunch(seed(model), profiles)).toEqual({
        harness: "opencode",
        model,
      });
      expect(
        resolveWorkerLaunch(seed(model), profiles, {
          profileOrder: ["opencode", "grok"],
          profileStandby: ["opencode"],
        }),
      ).toEqual({ harness: "opencode", model });
    });

    it("Zen control: a model that DOES have a profile still launches that profile, id and all", () => {
      const ZEN: RailProfile = {
        id: "muse-spark-1-3-contributor-free",
        label: "Muse Spark 1.3 Free",
        harness: "opencode",
        model: "opencode/muse-spark-1.3-contributor-free",
      };
      expect(
        resolveWorkerLaunch(
          {
            lastProfileId: ZEN.id,
            harness: "opencode",
            model: ZEN.model,
          },
          [...profiles, ZEN],
        ),
      ).toEqual({
        harness: "opencode",
        model: ZEN.model,
        profileId: ZEN.id,
      });
    });

    it("KEEPS the 2026-09-16 stale-lastProfileId guard: a recycled seat whose recorded profile names another harness still opens nothing", () => {
      expect(
        resolveWorkerLaunch(
          { lastProfileId: "grok", harness: "opencode", model: "nous/vendor/x" },
          profiles,
        ),
      ).toBeNull();
      expect(
        resolveWorkerLaunch(
          { lastProfileId: "grok", harness: "opencode", model: "nous/vendor/x" },
          profiles,
          { profileOrder: ["grok", "opencode"] },
        ),
      ).toBeNull();
      expect(
        resolveWorkerLaunch(
          { lastProfileId: "deleted-profile", harness: "opencode", model: "nous/vendor/x" },
          profiles,
        ),
      ).toBeNull();
      expect(
        resolveWorkerLaunch({ lastProfileId: "grok", harness: "opencode" }, profiles),
      ).toBeNull();
    });

    it("does not open a seat whose own harness is not openable, whatever its model says", () => {
      expect(
        resolveWorkerLaunch(
          { lastProfileId: "opencode", harness: "w", model: "nous/vendor/x" },
          profiles,
        ),
      ).toBeNull();
    });
  });

  describe("86aknm385: persisted Grok 4.6 seats launch Grok 4.7", () => {
    const grokProfiles: RailProfile[] = [GROK, OPENCODE];

    it("Worker 10's exact shape launches grok-4.7 on the recorded profile", () => {
      expect(
        resolveWorkerLaunch(
          {
            lastProfileId: "grok",
            harness: "grok",
            model: "grok-4.6",
          },
          grokProfiles,
        ),
      ).toEqual({
        harness: "grok",
        model: "grok-4.7",
        profileId: "grok",
      });
    });

    it("a generic slot seat seeded by grok launches grok-4.7 on the recorded profile", () => {
      expect(
        resolveWorkerLaunch(
          {
            lastProfileId: "grok",
            model: "grok-4.6",
          },
          grokProfiles,
        ),
      ).toEqual({
        harness: "grok",
        model: "grok-4.7",
        profileId: "grok",
      });
    });

    it("an unknown recorded profile still opens nothing, even with a stale grok model", () => {
      expect(
        resolveWorkerLaunch(
          {
            lastProfileId: "deleted-profile",
            harness: "grok",
            model: "grok-4.6",
          },
          grokProfiles,
        ),
      ).toBeNull();
    });

    it("an unrelated stale model still opens the row verbatim (86akm8tcg preserved)", () => {
      expect(
        resolveWorkerLaunch(
          {
            lastProfileId: "opencode",
            harness: "opencode",
            model: "stale-model",
          },
          grokProfiles,
        ),
      ).toEqual({ harness: "opencode", model: "stale-model" });
    });

    it("a roster published with the stale row resolves identically after reload", () => {
      const stale = {
        id: "meridian-w10",
        number: 10,
        lastProfileId: "grok",
        harness: "grok",
        model: "grok-4.6",
      };
      publishSeatRoster({
        workers: [stale],
        profiles: grokProfiles,
      });
      const reloaded = getCachedSeatRoster();
      expect(reloaded.workers[0]).toMatchObject({ model: "grok-4.7" });
      expect(
        resolveWorkerLaunch(reloaded.workers[0]!, reloaded.profiles),
      ).toEqual({
        harness: "grok",
        model: "grok-4.7",
        profileId: "grok",
      });
    });
  });

  it("returns null with no profile and no harness — never the top-ranked global profile", () => {
    expect(resolveWorkerLaunch({}, profiles)).toBeNull();
    expect(
      resolveWorkerLaunch({ lastProfileId: null, harness: null }, profiles),
    ).toBeNull();
    expect(resolveWorkerLaunch({ harness: "w" }, profiles)).toBeNull();
    expect(
      resolveWorkerLaunch({ lastProfileId: "deleted-profile" }, profiles),
    ).toBeNull();
  });
});

describe("retirement live-work proof", () => {
  const folder = "C:\\Projects\\Meridian\\w6";

  it("terminal outputActive / derived working state blocks retirement", () => {
    const term = mcSessionFromPanel(
      {
        id: "term-1-abcdef12",
        params: { harness: "claude", folder, sessionId: "pty-1" },
      },
      new Set(),
      { outputActiveSessionIds: new Set(["pty-1"]) },
    );
    expect(term.status).toBe("working");
    expect(seatHasActiveTerminalOutput(folder, [term])).toBe(true);
    expect(seatRetirementBlocked({ id: "meridian-w6", folder }, { rows: [term] })).toBe(true);
  });

  it("an idle terminal row with no daemon session does not block retirement", () => {
    const term = mcSessionFromPanel(
      {
        id: "term-1-abcdef12",
        params: { harness: "claude", folder, sessionId: "pty-1" },
      },
      new Set(),
      { outputActiveSessionIds: new Set() },
    );
    expect(term.status).toBe("live");
    expect(seatHasActiveTerminalOutput(folder, [term])).toBe(false);
    expect(seatRetirementBlocked({ id: "meridian-w6", folder }, { rows: [term] })).toBe(false);
  });

  it("terminal activity writing only gitignored output is still blocked at the UI guard, not the backend clean-tree check", () => {
    const term = {
      id: "term-9-gitignored",
      folder,
      status: "working" as const,
    };
    expect(seatHasActiveTerminalOutput(folder, [term])).toBe(true);
    expect(seatRetirementBlocked({ id: "meridian-w6", folder }, { rows: [term] })).toBe(true);
  });

  it("matches folders after slash, trailing-separator, case and whitespace normalization", () => {
    const term = {
      id: "term-norm",
      folder: "C:/Projects/Meridian/w6/",
      status: "working" as const,
    };
    expect(seatHasActiveTerminalOutput("  C:\\projects\\meridian\\w6  ", [term])).toBe(
      true,
    );
  });

  it("a daemon PTY with no rail row blocks retirement", () => {
    expect(seatHasActiveTerminalOutput(folder, [], [{ folder }])).toBe(true);
    expect(
      seatRetirementBlocked(
        { id: "meridian-w6", folder },
        { rows: [], ptySessions: [{ folder }] },
      ),
    ).toBe(true);
  });

  it("a local idle terminal exempts only the matching daemon session id", () => {
    const idle = {
      id: "pty-1",
      folder,
      status: "live" as const,
    };
    expect(
      seatHasActiveTerminalOutput(folder, [idle], [{ id: "pty-1", folder }]),
    ).toBe(false);
    expect(
      seatRetirementBlocked(
        { id: "meridian-w6", folder },
        {
          rows: [idle],
          ptySessions: [{ id: "pty-1", folder }],
        },
      ),
    ).toBe(false);
  });

  it("a local idle terminal does not exempt a second daemon PTY on the same folder", () => {
    const idle = {
      id: "pty-local",
      folder,
      status: "live" as const,
    };
    const sessions = [
      { id: "pty-local", folder },
      { id: "pty-other", folder },
    ];
    expect(seatHasActiveTerminalOutput(folder, [idle], sessions)).toBe(true);
    expect(
      seatRetirementBlocked(
        { id: "meridian-w6", folder },
        { rows: [idle], ptySessions: sessions },
      ),
    ).toBe(true);
  });

  it("missing daemon session id fails safe even with a local idle row", () => {
    const idle = {
      id: "pty-1",
      folder,
      status: "live" as const,
    };
    expect(seatHasActiveTerminalOutput(folder, [idle], [{ folder }])).toBe(true);
    expect(mapDaemonPtySessions([{ folder, id: "  pty-9  " }])).toEqual([
      { id: "pty-9", folder },
    ]);
    expect(mapDaemonPtySessions([{ folder }])).toBeUndefined();
    for (const malformed of [null, {}, [null], ["bad"], [{ id: 42, folder }], [{ id: "pty", folder: null }], [{ id: "pty", folder: " " }]]) {
      expect(mapDaemonPtySessions(malformed)).toBeUndefined();
    }
    expect(mapDaemonPtySessions([])).toEqual([]);
  });

  it("retains alive, generation, and explicit registered/freeform identity across valid and legacy rows", () => {
    const mixed = [
      {
        id: "p1",
        folder: "C:/Projects/Meridian-w1",
        alive: true,
        generation: "gen-1",
        registeredSeat: {
          projectFolder: "C:/Projects/Meridian",
          seatId: "meridian-w1",
        },
      },
      {
        id: "p2",
        folder: "C:/Projects/Meridian-w2",
        alive: false,
        generation: "gen-2",
        terminalKind: "freeform",
      },
      {
        id: "p3",
        folder: "C:/Projects/Meridian",
        // legacy row: alive and intent omitted
      },
      {
        id: "p4",
        folder: "C:/Projects/Meridian-w4",
        alive: true,
        generation: "gen-4",
        registered_seat: {
          project_folder: "C:/Projects/Meridian",
          seat_id: "meridian-w4",
        },
      },
      {
        id: "p5",
        folder: "C:/Projects/Meridian-w5",
        alive: true,
        generation: "gen-5",
        terminal_kind: "freeform",
      },
    ];

    expect(mapDaemonPtySessions(mixed)).toEqual([
      {
        id: "p1",
        folder: "C:/Projects/Meridian-w1",
        alive: true,
        generation: "gen-1",
        registeredSeat: {
          projectFolder: "C:/Projects/Meridian",
          seatId: "meridian-w1",
        },
      },
      {
        id: "p2",
        folder: "C:/Projects/Meridian-w2",
        alive: false,
        generation: "gen-2",
        terminalKind: "freeform",
      },
      {
        id: "p3",
        folder: "C:/Projects/Meridian",
      },
      {
        id: "p4",
        folder: "C:/Projects/Meridian-w4",
        alive: true,
        generation: "gen-4",
        registeredSeat: {
          projectFolder: "C:/Projects/Meridian",
          seatId: "meridian-w4",
        },
      },
      {
        id: "p5",
        folder: "C:/Projects/Meridian-w5",
        alive: true,
        generation: "gen-5",
        terminalKind: "freeform",
      },
    ]);
  });

  it("rejects malformed new fields and returns undefined to retain previous snapshot", () => {
    const validBase = { id: "p1", folder: "C:/Projects/Meridian-w1" };

    // Malformed alive
    expect(mapDaemonPtySessions([{ ...validBase, alive: 1 }])).toBeUndefined();
    expect(mapDaemonPtySessions([{ ...validBase, alive: "true" }])).toBeUndefined();
    expect(mapDaemonPtySessions([{ ...validBase, alive: null }])).toBeUndefined();

    // Malformed generation
    expect(mapDaemonPtySessions([{ ...validBase, generation: 123 }])).toBeUndefined();
    expect(mapDaemonPtySessions([{ ...validBase, generation: "" }])).toBeUndefined();
    expect(mapDaemonPtySessions([{ ...validBase, generation: "  " }])).toBeUndefined();

    // Malformed registered seat
    expect(mapDaemonPtySessions([{ ...validBase, registeredSeat: "meridian-w1" }])).toBeUndefined();
    expect(mapDaemonPtySessions([{ ...validBase, registeredSeat: { projectFolder: "C:/P" } }])).toBeUndefined();
    expect(mapDaemonPtySessions([{ ...validBase, registeredSeat: { seatId: "w1" } }])).toBeUndefined();

    // Both registered and freeform supplied
    expect(
      mapDaemonPtySessions([
        {
          ...validBase,
          registeredSeat: { projectFolder: "C:/P", seatId: "w1" },
          terminalKind: "freeform",
        },
      ]),
    ).toBeUndefined();

    // Invalid terminalKind value
    expect(mapDaemonPtySessions([{ ...validBase, terminalKind: "worker" }])).toBeUndefined();
    expect(mapDaemonPtySessions([{ ...validBase, terminalKind: 123 }])).toBeUndefined();
  });

  it("carries harness and model and still accepts rows that omit them", () => {
    expect(mapDaemonPtySessions([
      { id: "pty-1", folder: "C:/dev/Meridian/w8", harness: " codex ", model: "gpt-6.1-sol", alive: true },
      { id: "pty-2", folder: "C:/dev/Meridian/w2" },
      { id: "pty-3", folder: "C:/dev/Meridian/w3", harness: "", model: "  " },
      { id: "pty-4", folder: "C:/dev/Meridian/w4", harness: 4, model: null },
    ])).toEqual([
      { id: "pty-1", folder: "C:/dev/Meridian/w8", harness: "codex", model: "gpt-6.1-sol", alive: true },
      { id: "pty-2", folder: "C:/dev/Meridian/w2" },
      { id: "pty-3", folder: "C:/dev/Meridian/w3" },
      { id: "pty-4", folder: "C:/dev/Meridian/w4" },
    ]);
  });

  it("republishes the roster when a session's model changes", () => {
    let notifications = 0;
    const unsubscribe = subscribeSeatRoster(() => {
      notifications += 1;
    });
    const snapshot = {
      workers: [],
      profiles: [],
      ptySessions: [{ id: "pty-1", folder: "C:\\dev\\Meridian\\w8", harness: "codex", model: "gpt-6.1-sol" }],
    };
    publishSeatRoster(snapshot);
    publishSeatRoster({
      ...snapshot,
      ptySessions: [{ ...snapshot.ptySessions[0] }],
    });
    publishSeatRoster({
      ...snapshot,
      ptySessions: [{ ...snapshot.ptySessions[0], model: "gpt-6.2-sol" }],
    });
    unsubscribe();
    expect(notifications).toBe(2);
    expect(getCachedSeatRoster().ptySessions?.[0]?.model).toBe("gpt-6.2-sol");
  });

  it("a unique local-idle + daemon pair with different ids is the same session", () => {
    const idle = {
      id: "term-1-abcdef12",
      folder,
      status: "live" as const,
    };
    expect(
      seatHasActiveTerminalOutput(folder, [idle], [{ id: "pty-1", folder }]),
    ).toBe(false);
  });

  it("a row with no folder, or no worker folder, does not block; a working row with no id still does", () => {
    expect(
      seatHasActiveTerminalOutput(folder, [{ id: "term-1", status: "working" }]),
    ).toBe(false);
    expect(
      seatHasActiveTerminalOutput(folder, [
        { id: "term-1", folder: "", status: "working" },
      ]),
    ).toBe(false);
    expect(
      seatHasActiveTerminalOutput("", [{ id: "term-1", folder, status: "working" }]),
    ).toBe(false);
    expect(
      seatHasActiveTerminalOutput(null, [{ id: "term-1", folder, status: "working" }]),
    ).toBe(false);
    expect(seatHasActiveTerminalOutput(folder, [{ folder, status: "working" }])).toBe(
      true,
    );
  });

  it("fresh retirement proof fails closed when the PTY list cannot be read", () => {
    const seat = { id: "meridian-w6", folder };
    expect(
      proveFreshRetirement({
        seat,
        ptySessions: { status: "rejected", reason: new Error("pty down") },
      }),
    ).toEqual({ ok: false, message: RETIREMENT_PTY_UNAVAILABLE });
  });

  it("fresh retirement proof uses the fresh reads, not idle defaults, and keeps session identity", () => {
    const seat = { id: "meridian-w6", folder };
    expect(
      proveFreshRetirement({
        seat,
        ptySessions: { status: "fulfilled", value: [] },
      }),
    ).toEqual({ ok: true, blocked: false });
    expect(
      proveFreshRetirement({
        seat,
        ptySessions: {
          status: "fulfilled",
          value: [{ id: "pty-late", folder }],
        },
      }),
    ).toEqual({ ok: true, blocked: true });
    const idle = {
      id: "pty-1",
      folder,
      status: "live" as const,
    };
    expect(
      proveFreshRetirement({
        seat,
        ptySessions: {
          status: "fulfilled",
          value: [{ id: "pty-1", folder }],
        },
        rows: [idle],
      }),
    ).toEqual({ ok: true, blocked: false });
    expect(
      proveFreshRetirement({
        seat,
        ptySessions: {
          status: "fulfilled",
          value: [
            { id: "pty-1", folder },
            { id: "pty-other", folder },
          ],
        },
        rows: [idle],
      }),
    ).toEqual({ ok: true, blocked: true });
  });
});


/* S0-I (UI-9): the cockpit's side of POST /seats/open and seat-launch-prefs.json. */
import { HttpTransportError, TransportUnavailableError } from "../transport/types";
import { openSeat, parseSeatOpenRequest } from "../../../bridge/src/seat-open";
import {
  launchPrefsWriteThrough,
  localLaunchPrefs,
  previewSeatOpen,
  seatOpenRouteMissing,
} from "./seatPresentation";

function memoryStorage(entries: Record<string, string>) {
  const map = new Map(Object.entries(entries));
  return {
    get length() {
      return map.size;
    },
    key: (index: number) => [...map.keys()][index] ?? null,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
  };
}

describe("seat launch prefs in the cockpit", () => {
  const storage = memoryStorage({
    "meridian.account.seatChoice.c:\p\w1": "claude_work",
    "meridian.account.seatChoice.c:\p\w2": "  ",
    "meridian.account.seat.c:\p\w3": "codex_personal",
    "meridian.fastMode.codex": "true",
    "meridian.fastMode.grok": "true",
    "meridian.activeWorkspace": "C:\p",
  });

  it("reads only the explicit seat picks and the fast lanes that have one", () => {
    expect(localLaunchPrefs(storage)).toEqual({
      seats: { "c:\p\w1": { accountId: "claude_work" } },
      fast: { codex: true },
    });
  });

  it("writes through only what the Bridge does not already hold", () => {
    expect(launchPrefsWriteThrough("C:\p\w1", storage, null)).toEqual({
      seats: { "C:\p\w1": { accountId: "claude_work" } },
      fast: { codex: true },
    });
    const server = { version: 1 as const, revision: 3, seats: { "c:\p\w1": { accountId: "claude_work" } }, fast: { codex: true } };
    expect(launchPrefsWriteThrough("C:/p/w1/", storage, server)).toBeNull();
    expect(launchPrefsWriteThrough("C:\p\w9", storage, server)).toBeNull();
    expect(launchPrefsWriteThrough("C:\p\w1", storage, { ...server, fast: { codex: false } })).toEqual({ fast: { codex: true } });
  });

  it("falls back locally only for a Bridge that does not have the route", () => {
    expect(seatOpenRouteMissing(new TransportUnavailableError("seats_open"))).toBe(true);
    expect(seatOpenRouteMissing(new HttpTransportError("not found", 404, { error: "not found" }))).toBe(true);
    expect(seatOpenRouteMissing(new HttpTransportError("No registered seat", 404, { code: "seat_not_found" }))).toBe(false);
    expect(seatOpenRouteMissing(new HttpTransportError("closing", 409, { code: "seat_closing" }))).toBe(false);
    expect(seatOpenRouteMissing(new Error("offline"))).toBe(false);
  });

  it("what a tile shows before it opens is what the Bridge launches", async () => {
    const worker = { id: "p-w1", folder: "C:\p\w1", harness: "claude", model: "claude-opus-5-5", lastProfileId: "claude" };
    const profiles = [{ id: "claude", label: "Claude", harness: "claude", model: "claude-opus-5-5", effort: "high" }];
    const accounts = [
      { id: "claude_personal", label: "Personal", provider: "claude" },
      { id: "claude_work", label: "Work", provider: "claude" },
    ];
    const accountPolicy = { enabled: true, policies: [{ provider: "claude", primary: "claude_personal", fallbackOrder: [], automaticFallback: false }] };
    const prefs = { seats: { "c:\p\w1": { accountId: "claude_work" } }, fast: { claude: true } };
    publishSeatRoster({ workers: [], profiles, accounts, accountPolicy });
    const preview = previewSeatOpen(worker, null, prefs);
    const bridge = await openSeat(parseSeatOpenRequest({ seatId: "p-w1", dryRun: true }), {
      readRegistry: async () => [{ folder: "C:\p", workers: [worker] }],
      loadProfiles: async () => profiles,
      loadAccounts: async () => accounts,
      loadAccountPolicy: async () => accountPolicy,
      loadPrefs: async () => prefs,
      startPty: async () => ({ status: 500, body: null }),
    });
    expect(preview).toEqual(bridge.launch);
    expect(preview).toMatchObject({ accountId: "claude_work", fast: true, effort: "high" });
    resetSeatRosterForTesting();
  });
});
