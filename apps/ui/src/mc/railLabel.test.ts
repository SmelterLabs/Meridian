import { describe, it, expect, vi } from "vitest";
import { runWord } from "./railLabel";
import { setLiveHarnessModels } from "./modelDisplayName";
import {
  deriveSessionStatus,
  mcSessionFromPanel,
  railLabel,
  runningProfileId,
  seatDisplay,
  seatTileTitle,
  terminalTabTitle,
  terminalTabTitleParts,
  type McSession,
  type RailLabelContext,
  type RailProfile,
  type SeatDisplay,
} from "./railLabel";
import {
  fleetEligibilityDetails,
  fleetEligibilityPrimary,
  fleetEligibilitySecondary,
} from "./fleetEligibilityLabels";

const s = (id: string, folder: string, harness = "claude"): McSession => ({ id, harness, folder });

describe("deriveSessionStatus", () => {
  it("marks dead panels dead", () => {
    expect(deriveSessionStatus({ dead: true, outputActive: true })).toBe("dead");
  });

  it("marks a terminal with live output as working", () => {
    expect(deriveSessionStatus({ dead: false, outputActive: true })).toBe("working");
  });

  it("keeps idle live panels as live", () => {
    expect(deriveSessionStatus({ dead: false, outputActive: false })).toBe("live");
    expect(deriveSessionStatus({ dead: false })).toBe("live");
  });
});

describe("mcSessionFromPanel", () => {
  it("maps terminal output activity to working", () => {
    const dead = new Set<string>();
    expect(
      mcSessionFromPanel(
        {
          id: "term-panel-1",
          params: { harness: "claude", folder: "C:\\dev\\Atlas", sessionId: "pty-1" },
        },
        dead,
        { outputActiveSessionIds: new Set(["pty-1"]) },
      ).status,
    ).toBe("working");
  });

  it("keeps a terminal live when it is not in the output-active set", () => {
    const dead = new Set<string>();
    expect(
      mcSessionFromPanel(
        {
          id: "term-panel-1",
          params: { harness: "claude", folder: "C:\\dev\\Atlas", sessionId: "pty-1" },
        },
        dead,
        { outputActiveSessionIds: new Set() },
      ).status,
    ).toBe("live");
  });

  it("marks dead ids dead even when output is active", () => {
    const dead = new Set(["term-1"]);
    expect(
      mcSessionFromPanel(
        {
          id: "term-1",
          params: { harness: "claude", folder: "C:\\dev\\Atlas", sessionId: "pty-1" },
        },
        dead,
        { outputActiveSessionIds: new Set(["pty-1"]) },
      ).status,
    ).toBe("dead");
  });

  it("carries the panel's profile id and seat role through", () => {
    const session = mcSessionFromPanel(
      {
        id: "term-2",
        params: {
          harness: "codex",
          folder: "C:\\dev\\Atlas-w2",
          sessionId: "pty-2",
          profileId: "codex",
          seatRole: "router",
        },
      },
      new Set(),
    );
    expect(session.profileId).toBe("codex");
    expect(session.seatRole).toBe("router");
  });
});

describe("railLabel", () => {
  it("an idle open tile with no configured row reads literally idle — the tile harness never names the seat (86akh6pww; configured rows per 86akm8td9)", () => {
    const a = s("1", "C:\\dev\\Meridian-w3", "opencode");
    expect(
      railLabel(a, [a], {
        workers: [
          {
            id: "meridian-w3",
            folder: "C:\\dev\\Meridian-w3",
            label: "Worker 3",
            harness: "opencode",
            lastProfileId: "codex",
          },
        ],
        profiles: [
          { id: "codex", label: "Codex", harness: "codex", model: "gpt-5.3-codex-spark" },
        ],
      }),
    ).toBe("opencode · Meridian-w3");
    expect(
      railLabel(a, [a], {
        workers: [
          {
            id: "meridian-w3",
            folder: "C:\\dev\\Meridian-w3",
            label: "Worker 3",
            harness: "opencode",
          },
        ],
        profiles: [],
      }),
    ).toBe("opencode · Meridian-w3");
  });

  it("a configured row names the seat with its profile label and idle run state", () => {
    const a = s("1", "C:\\dev\\Meridian-w3", "codex");
    expect(
      railLabel(a, [a], {
        workers: [
          {
            id: "meridian-w3",
            folder: "C:\\dev\\Meridian-w3",
            label: "Worker 3",
            harness: "codex",
            model: "gpt-5.3-codex-spark",
          },
        ],
        profiles: [{ id: "codex", label: "Codex", harness: "codex", model: "gpt-5.3-codex-spark" }],
      }),
    ).toBe("codex · Meridian-w3");
  });

  it("names the account after the worktree, and reads the same on every surface (the maintainer, 2026-09-23)", () => {
    const accounts = [
      { id: "claude_personal", label: "Claude Personal", provider: "claude" },
      { id: "claude_work", label: "Claude Work", provider: "claude" },
    ];
    const a: McSession = { id: "1", harness: "claude", folder: "C:\\Projects\\Meridian\\w6", accountId: "claude_work" };
    expect(railLabel(a, [a], { accounts })).toBe("claude · w6 · Work");
    expect(terminalTabTitle(a, accounts)).toBe("claude · w6 · Work");
    // An account the store does not list is still named, by id.
    expect(railLabel({ ...a, accountId: "claude_x" }, [a], { accounts })).toBe("claude · w6 · X");
    // No account, no third part.
    expect(railLabel({ ...a, accountId: null }, [a], { accounts })).toBe("claude · w6");
  });

  it("uses harness + last path segment when unique", () => {
    const a = s("1", "C:\\dev\\Atlas");
    expect(railLabel(a, [a])).toBe("claude · Atlas");
  });

  it("handles forward slashes and trailing separators", () => {
    const a = s("1", "C:/dev/Home Base/");
    expect(railLabel(a, [a])).toBe("claude · Home Base");
  });

  it("appends #1/#2 when two sessions share harness + folder", () => {
    const a = s("1", "C:\\dev\\Atlas");
    const b = s("2", "C:\\dev\\Atlas");
    const all = [a, b];
    expect(railLabel(a, all)).toBe("claude · Atlas #1");
    expect(railLabel(b, all)).toBe("claude · Atlas #2");
  });

  it("does NOT collide across different harnesses in the same folder", () => {
    const a = s("1", "C:\\dev\\Atlas", "claude");
    const b = s("2", "C:\\dev\\Atlas", "codex");
    const all = [a, b];
    expect(railLabel(a, all)).toBe("claude · Atlas");
    expect(railLabel(b, all)).toBe("codex · Atlas");
  });

  it("names the worktree leaf, never a project-name transform", () => {
    const a = s("1", "C:\\dev\\CS Dashboard\\codex", "codex");
    expect(railLabel(a, [a])).toBe("codex · codex");
  });

  it("still numbers #1/#2 for two sessions in the same nested worker folder", () => {
    const a = s("1", "C:\\dev\\CS Dashboard\\codex", "codex");
    const b = s("2", "C:\\dev\\CS Dashboard\\codex", "codex");
    const all = [a, b];
    expect(railLabel(a, all)).toBe("codex · codex #1");
    expect(railLabel(b, all)).toBe("codex · codex #2");
  });
});

describe("runningProfileId", () => {
  const a = s("1", "C:\\dev\\Meridian-w3", "opencode");
  const workers = [
    {
      id: "meridian-w3",
      folder: "C:\\dev\\Meridian-w3",
      label: "Worker 3",
      harness: "opencode",
      lastProfileId: "codex",
    },
  ];

  it("returns the tile's own profile id when the tile launched under one", () => {
    expect(runningProfileId({ ...a, profileId: "opencode" }, { workers })).toBe("opencode");
  });

  it("returns null when neither the tile nor the configured row names a profile — lastProfileId never does", () => {
    expect(runningProfileId(a, { workers })).toBeNull();
    expect(runningProfileId(a, { workers: [{ ...workers[0], lastProfileId: undefined }] })).toBeNull();
  });

  it("returns the configured row's exact profile match when the tile carries none", () => {
    expect(
      runningProfileId(a, {
        workers: [{ ...workers[0], model: "llama.cpp/qwen3.8-27b" }],
        profiles: [
          { id: "opencode", label: "Opencode", harness: "opencode", model: "llama.cpp/qwen3.8-27b" },
        ],
      }),
    ).toBe("opencode");
  });
});

describe("runWord: the tile names the model for every harness", () => {
  it("leads with harness and model, the same reading as the worker list", () => {
    // Muse's live model is set while this file is collected (muse-wonder-1.0 below).
    expect(runWord("claude", "opus[1m]")).toBe("Claude · Opus");
    expect(runWord("claude", "claude-opus-5-5")).toBe("Claude Opus 5.5");
    expect(runWord("codex", "gpt-6.2-sol")).toBe("Codex GPT-6.2 Sol");
    expect(runWord("grok", "grok-4.7")).toBe("Grok 4.7");
    expect(runWord("antigravity", "gemini-4-neon-medium")).toBe("Antigravity 4 Neon");
    expect(runWord("muse", "subscription-default")).toBe("Muse Wonder 1.0");
    // A Muse tile launches with an empty model; it still reads the live one.
    expect(runWord("muse", "")).toBe("Muse Wonder 1.0");
    expect(runWord("opencode", "llama.cpp/qwen3.8-27b")).toBe("Qwen3.8 27B");
  });

  it("keeps the bare harness word when the model is unknown", () => {
    expect(runWord("claude", "")).toBe("claude");
    expect(runWord("codex", undefined)).toBe("codex");
  });

  it("puts the model in the tile title and its parts", () => {
    const w3 = { harness: "claude", folder: "C:\\dev\\Atlas\\w3", model: "opus[1m]" };
    expect(terminalTabTitle(w3)).toBe("Claude · Opus · w3");
    expect(terminalTabTitleParts(w3)).toEqual({ harness: "Claude · Opus", worktree: "w3", account: "" });
  });
});

describe("terminalTabTitle", () => {
  it("is harness · worktree leaf, with a middle dot, on every surface", () => {
    expect(terminalTabTitle({ harness: "claude", folder: "C:\\Users\\dev\\Home Base" })).toBe("claude · Home Base");
    expect(terminalTabTitle({ harness: "codex", folder: "C:\\dev\\CS Dashboard\\codex" })).toBe("codex · codex");
    expect(terminalTabTitle({ harness: "codex", folder: "C:\\dev\\Atlas-codex" })).toBe("codex · Atlas-codex");
    expect(terminalTabTitle({ harness: "claude", folder: "C:\\Projects\\Meridian\\w6" })).toBe("claude · w6");
    expect(terminalTabTitle({ harness: "codex", folder: "codex" })).toBe("codex · codex");
  });

  it("uses a distinct title for the Home Base router seat", () => {
    expect(terminalTabTitle({ harness: "claude", folder: "C:\\Users\\dev\\Home Base", seatRole: "router" })).toBe(
      "Router - Home Base",
    );
  });

  it("the default Personal account is an account too: codex_personal reads Personal, with or without the store", () => {
    const accounts = [{ id: "codex_personal", label: "Personal", provider: "codex" }];
    const w2 = { harness: "codex", folder: "C:\\Projects\\Meridian\\w2", accountId: "codex_personal" };
    expect(terminalTabTitle(w2, accounts)).toBe("codex · w2 · Personal");
    expect(terminalTabTitle(w2, [{ id: "codex_personal", label: "Codex Personal", provider: "codex" }])).toBe(
      "codex · w2 · Personal",
    );
    // Store not loaded yet: the id's own word stands in.
    expect(terminalTabTitle(w2, [])).toBe("codex · w2 · Personal");
    expect(terminalTabTitleParts(w2, accounts)).toEqual({ harness: "codex", worktree: "w2", account: "Personal" });
  });

  it("appends the account word for a tile on a Bridge-managed account", () => {
    const accounts = [{ id: "codex_work_1", label: "Codex Work 1", provider: "codex" }];
    expect(
      terminalTabTitle({ harness: "codex", folder: "C:\\Projects\\Meridian\\w4", accountId: "codex_work_1" }, accounts),
    ).toBe("codex · w4 · Work 1");
  });
});


describe("seatDisplay", () => {
  const GROK: RailProfile = {
    id: "grok",
    label: "Grok 4.7",
    harness: "grok",
    model: "grok-4.7",
  };
  const QWEN: RailProfile = {
    id: "opencode",
    label: "Local Qwen 3.8",
    harness: "opencode",
    model: "llama.cpp/qwen3.8-27b",
  };
  const MUSE: RailProfile = {
    id: "muse",
    label: "Muse Spark",
    harness: "opencode",
    model: "opencode/muse-spark-1.3-contributor-free",
  };
  const CODEX: RailProfile = {
    id: "codex",
    label: "Codex",
    harness: "codex",
    model: "gpt-5.3-codex-spark",
  };
  const profiles = [GROK, QWEN, MUSE, CODEX];
  const seat = { id: "atlas-w3", number: 3 };

  function configured(
    profile: RailProfile,
    extra: { id?: string; number?: number; lastProfileId?: string } = {},
  ) {
    return {
      id: extra.id ?? seat.id,
      number: extra.number ?? seat.number,
      lastProfileId: extra.lastProfileId ?? profile.id,
      harness: profile.harness,
      model: profile.model,
    };
  }

  function expectIdentity(
    display: SeatDisplay,
    expected: Pick<SeatDisplay, "name" | "profileLabel" | "state"> &
      Partial<Pick<SeatDisplay, "primary" | "secondary" | "harness" | "modelId">>,
  ) {
    expect(display).toEqual(expect.objectContaining(expected));
  }

  it("names the seat from its registry number, never from a harness", () => {
    expect(seatDisplay(seat, { profiles }).name).toBe("Worker 3");
    expect(
      seatDisplay({ id: "atlas-w9", label: "Worker 9 (was Atlas Opencode)" }, { profiles })
        .name,
    ).toBe("Worker 9");
  });

  it("is empty and idle when nothing knows what the seat runs", () => {
    expectIdentity(seatDisplay(seat, { profiles }), {
      name: "Worker 3",
      profileLabel: "",
      state: "idle",
      primary: "Worker 3",
      secondary: "Idle",
      harness: "",
      modelId: "",
    });
  });

  it("an idle seat with lastProfileId set renders no profile text — history is not identity (86akh6pww)", () => {
    const fresh = { id: "atlas-w3", number: 3, lastProfileId: "grok" };
    const tile = { harness: "antigravity" };
    const display = seatDisplay(fresh, { profiles }, tile);
    expect(display.profileLabel).toBe("");
    expect(display.primary).toBe("Worker 3");
    expect(display.secondary).toBe("Idle");
    expect(display.profileId).toBeNull();
    expect(seatTileTitle(fresh, { profiles }, tile)).toBe("Worker 3 · idle");
  });

  it("an idle seat shows its CONFIGURED row: harness in the secondary, model in the primary (86akm8td9)", () => {
    const display = seatDisplay(configured(GROK), { profiles });
    expect(display.profileLabel).toBe("Grok 4.7");
    expect(display.state).toBe("idle");
    expect(display.primary).toBe("Worker 3 · Grok 4.7");
    expect(display.secondary).toBe("Grok · Idle");
    expect(display.modelId).toBe("grok-4.7");
    expect(display.profileId).toBe("grok");
    expect(display.detailsTitle).toContain("grok-4.7");
    expect(seatTileTitle(configured(GROK), { profiles }, null)).toBe(
      "Worker 3 · Grok 4.7 · idle",
    );
  });

  it("a configured OpenCode seat shows the profile LABEL, never a raw model id", () => {
    const raw = "llama.cpp/qwen3.8-27b";
    const display = seatDisplay(configured(QWEN), { profiles });
    const tab = seatTileTitle(configured(QWEN), { profiles }, { harness: "opencode", model: raw });
    for (const rendered of [display.profileLabel, display.primary, display.secondary, tab]) {
      expect(rendered).not.toContain(raw);
      expect(rendered).not.toContain("llama.cpp/");
    }
    expect(display.profileLabel).toBe("Local Qwen 3.8");
  });

  it("an idle seat shows the configured row, never the open tile that disagrees with it", () => {
    const display = seatDisplay(
      { ...configured(GROK), lastProfileId: "opencode" },
      { profiles },
      { harness: "opencode", model: "llama.cpp/qwen3.8-27b" },
    );
    expect(display.profileLabel).toBe("Grok 4.7");
    expect(display.modelId).toBe("grok-4.7");
    expect(display.harness).toBe("grok");
  });

  it("a configured seat disambiguates a generic OpenCode label with its model, exact id still in details", () => {
    const display = seatDisplay(configured(QWEN), {
      profiles: [{ ...QWEN, label: "Opencode" }, MUSE],
    });
    expect(display.profileLabel).toBe("Qwen3.8 27B");
    expect(display.primary).toBe("Worker 3 · Qwen3.8 27B");
    expect(display.modelId).toBe("llama.cpp/qwen3.8-27b");
    expect(display.detailsTitle).toContain("llama.cpp/qwen3.8-27b");
    expect(display.profileLabel).not.toContain("Local Qwen");
    // The second line says what the seat runs: for OpenCode, the model.
    expect(display.secondary).toBe("Qwen3.8 27B · Idle");
  });

  it("a configured seat disambiguates a generic label whose model is the hosted Zen id", () => {
    const rawId = "opencode/muse-spark-1.3-contributor-free";
    const display = seatDisplay(configured(MUSE), {
      profiles: [{ ...MUSE, label: "Opencode" }, QWEN],
    });
    expect(display.profileLabel).toBe("Muse Spark 1.3");
    expect(display.primary).toBe("Worker 3 · Muse Spark 1.3");
    expect(display.modelId).toBe(rawId);
    expect(display.detailsTitle).toContain(rawId);
    expect(display.primary).not.toMatch(/contributor|free/i);
  });

  it("leaves non-OpenCode profile labels unchanged", () => {
    expect(seatDisplay(configured(GROK), { profiles }).profileLabel).toBe("Grok 4.7");
  });

  it("does not repeat an OpenCode model already named by the profile", () => {
    expect(seatDisplay(configured(QWEN), { profiles }).profileLabel).toBe("Local Qwen 3.8");
  });

  it("reports the profile LABEL, never a model id", () => {
    const display = seatDisplay(configured(MUSE), { profiles });
    expect(display.profileLabel).toBe("Muse Spark");
    expect(display.profileLabel).not.toContain("opencode/");
  });

  it("names the harness word plus a derived model name when the store has no exact profile for the row", () => {
    expect(
      seatDisplay({ ...seat, harness: "grok", model: "grok-9-unknown" }, { profiles }).profileLabel,
    ).toBe("Grok 9 Unknown");
    expect(seatDisplay({ ...seat, harness: "" }, { profiles }).profileLabel).toBe("");
  });

  it("suppresses a harness word that equals the profile label", () => {
    const display = seatDisplay(configured(CODEX), { profiles });
    expect(display.primary).toBe("Worker 3 · Codex Spark");
    expect(display.secondary).toBe("Codex · Idle");
    expect(display.primary).not.toContain("Codex · Codex");
    expect(display.secondary).not.toContain("Codex · Codex");
    expect(`${display.primary} · ${display.secondary}`).not.toContain("Codex · Codex");
  });

  it("keeps hosted MuseSpark and local Qwen distinguishable as OpenCode seats", () => {
    const museSeat = configured(MUSE, { id: "atlas-w5", number: 5 });
    const qwenSeat = configured(QWEN, { id: "atlas-w6", number: 6 });
    const muse = seatDisplay(museSeat, { profiles });
    const qwen = seatDisplay(qwenSeat, { profiles });
    expect(muse.primary).toBe("Worker 5 · Muse Spark");
    expect(qwen.primary).toBe("Worker 6 · Local Qwen 3.8");
    expect(muse.primary).not.toBe(qwen.primary);
    expect(muse.secondary).toBe("Muse Spark 1.3 · Idle");
    expect(qwen.secondary).toBe("Qwen3.8 27B · Idle");
    expect(muse.primary.toLowerCase()).not.toBe("worker 5 · opencode");
    expect(qwen.primary.toLowerCase()).not.toBe("worker 6 · opencode");
  });

  it("one rule, three surfaces: a configured seat shares its primary across rail, tab and roster", () => {
    const tile = { harness: "opencode", model: MUSE.model };
    const museSeat = configured(MUSE, { id: "atlas-w5", number: 5 });
    const display = seatDisplay(museSeat, { profiles }, tile);
    const tab = seatTileTitle(museSeat, { profiles }, tile);
    const railSession: McSession = {
      id: "term-w5",
      harness: "opencode",
      folder: "C:\\dev\\Atlas-w5",
      model: MUSE.model,
    };
    const rail = railLabel(railSession, [railSession], {
      workers: [
        {
          id: "atlas-w5",
          number: 5,
          folder: "C:\\dev\\Atlas-w5",
          label: "Worker 5",
          lastProfileId: "muse",
          harness: MUSE.harness,
          model: MUSE.model,
        },
      ],
      profiles,
    });

    expect(fleetEligibilityPrimary(display)).toBe(display.primary);
    expect(fleetEligibilitySecondary(display)).toBe(display.secondary);
    expect(fleetEligibilityDetails(display)).toBe(display.detailsTitle);
    expect(display.primary).toBe("Worker 5 · Muse Spark");
    expect(display.secondary).toBe("Muse Spark 1.3 · Idle");
    expect(tab).toBe("Worker 5 · Muse Spark · idle");
    // The rail ROW reads like the tile title (run word · worktree, and for
    // OpenCode the run word is the model); the roster and eligibility card
    // keep the seat's configured identity.
    expect(rail).toBe("Muse Spark 1.3 · Atlas-w5");
  });

  it("an idle seat with an unknown configured model derives a readable name — never the raw id", () => {
    const unknown = "vendor/totally-unknown-model-id-9.9.9-free";
    const display = seatDisplay(
      { ...seat, harness: "grok", model: unknown },
      { profiles },
    );
    expect(display.profileLabel).toBe("Grok · Totally Unknown Model Id");
    expect(display.primary).toBe("Worker 3 · Grok · Totally Unknown Model Id");
    expect(display.modelId).toBe(unknown);
    expect(display.detailsTitle).toContain(unknown);
    for (const rendered of [display.profileLabel, display.primary, display.secondary]) {
      expect(rendered).not.toContain("vendor/");
    }
  });
});

/**
 * The served roster, not a fixture (86akh8bq4).
 *
 * Every label below is copied character-for-character out of the real
 * `profiles.json`. Nothing here changes what launches: same profile ids, same
 * harnesses, same model ids. Only what a human reads.
 */
describe("seatDisplay · real Zen roster labels", () => {
  const REAL_PROFILES: RailProfile[] = [
    { id: "antigravity", label: "Antigravity", harness: "antigravity", model: "gemini-3.8-flash-high" },
    { id: "claude", label: "Claude", harness: "claude", model: "opus[1m]" },
    { id: "grok", label: "Grok", harness: "grok", model: "grok-4.7" },
    { id: "codex", label: "Codex", harness: "codex", model: "gpt-5.3-codex-spark" },
    { id: "opencode", label: "Opencode", harness: "opencode", model: "llama.cpp/qwen3.8-27b" },
    { id: "antigravity-planner", label: "Antigravity Planner", harness: "antigravity", model: "gemini-3.8-flash-high" },
    { id: "claude-planner", label: "Claude Planner", harness: "claude", model: "opus[1m]" },
    { id: "grok-planner", label: "Grok Planner", harness: "grok", model: "grok-4.7" },
    { id: "codex-planner", label: "Codex Planner", harness: "codex", model: "gpt-5.6-sol-900k" },
    { id: "opencode-planner", label: "Opencode Planner", harness: "opencode", model: "llama.cpp/qwen3.8-27b" },
    { id: "codex-terra-medium", label: "Codex Terra (medium)", harness: "codex", model: "gpt-5.6-terra" },
    {
      id: "muse-spark-1-3-contributor-free",
      label: "opencode/muse-spark-1.3-contributor-free",
      harness: "opencode",
      model: "opencode/muse-spark-1.3-contributor-free",
    },
    {
      id: "mimo-v2-5-free",
      label: "opencode/mimo-v2.5-free",
      harness: "opencode",
      model: "opencode/mimo-v2.5-free",
    },
    {
      id: "deepseek-v4-flash-free",
      label: "opencode/deepseek-v4-flash-free",
      harness: "opencode",
      model: "opencode/deepseek-v4-flash-free",
    },
  ];

  /** A seat CONFIGURED on the profile (registry row carries its harness+model). */
  function show(number: number, profileId: string, profiles = REAL_PROFILES) {
    const profile = profiles.find((item) => item.id === profileId);
    return seatDisplay(
      {
        id: `atlas-w${number}`,
        number,
        lastProfileId: profileId,
        harness: profile?.harness,
        model: profile?.model,
      },
      { profiles },
    );
  }

  it("1 · each real Zen label renders readably and short", () => {
    const cases: [string, string, string][] = [
      ["muse-spark-1-3-contributor-free", "Muse Spark 1.3", "Worker 5 · Muse Spark 1.3"],
      ["mimo-v2-5-free", "Mimo v2.5", "Worker 5 · Mimo v2.5"],
      ["deepseek-v4-flash-free", "Deepseek v4 Flash", "Worker 5 · Deepseek v4 Flash"],
    ];
    for (const [profileId, label, primary] of cases) {
      const display = show(5, profileId);
      expect(display.profileLabel).toBe(label);
      expect(display.primary).toBe(primary);
      expect(display.profileLabel).not.toContain("/");
      expect(display.profileLabel).not.toMatch(/contributor|-free/i);
      expect(display.profileLabel.length).toBeLessThanOrEqual(17);
      expect(display.secondary).toBe(`${label} · Idle`);
    }
  });

  it("2 · the generic Opencode label is disambiguated by its model", () => {
    const display = show(6, "opencode");
    expect(display.primary).toBe("Worker 6 · Qwen3.8 27B");
    expect(display.primary.toLowerCase()).not.toBe("worker 6 · opencode");
    expect(display.profileLabel).toContain("Qwen");
    expect(show(5, "muse-spark-1-3-contributor-free").primary).not.toBe(
      display.primary,
    );
  });

  it("3 · an unparseable label never leaks a raw id — harness word only, no invented name", () => {
    const unparseable = "opencode/free";
    const display = show(7, "zen-unparseable", [
      ...REAL_PROFILES,
      {
        id: "zen-unparseable",
        label: unparseable,
        harness: "opencode",
        model: unparseable,
      },
    ]);
    expect(display.primary).toBe("Worker 7 · Opencode");
    expect(display.primary).not.toContain("/");
    expect(display.profileLabel).not.toContain("/");
  });

  it("4 · every real harness-shaped label shows its recorded model", () => {
    expect(show(1, "claude").primary).toBe("Worker 1 · Claude · Opus");
    expect(show(2, "grok").primary).toBe("Worker 2 · Grok 4.7");
    expect(show(3, "codex").primary).toBe("Worker 3 · Codex Spark");
    expect(show(4, "antigravity").primary).toBe("Worker 4 · Antigravity 3.8 Flash");
    const codex = show(3, "codex");
    expect(codex.secondary).toBe("Codex · Idle");
    expect(`${codex.primary} · ${codex.secondary}`).not.toContain("Codex · Codex");
    expect(show(2, "grok").primary).not.toContain("Grok · Grok");
    // Labels a human wrote keep every word they were given.
    expect(show(9, "codex-terra-medium").primary).toBe(
      "Worker 9 · Codex Terra (medium)",
    );
  });

  it("5 · the exact id survives in the details for every case above", () => {
    const expected: [number, string, string][] = [
      [5, "muse-spark-1-3-contributor-free", "opencode/muse-spark-1.3-contributor-free"],
      [5, "mimo-v2-5-free", "opencode/mimo-v2.5-free"],
      [5, "deepseek-v4-flash-free", "opencode/deepseek-v4-flash-free"],
      [6, "opencode", "llama.cpp/qwen3.8-27b"],
      [1, "claude", "opus[1m]"],
      [2, "grok", "grok-4.7"],
      [3, "codex", "gpt-5.3-codex-spark"],
    ];
    for (const [number, profileId, id] of expected) {
      const display = show(number, profileId);
      expect(display.modelId).toBe(id);
      expect(display.detailsTitle).toContain(id);
      expect(fleetEligibilityDetails(display)).toContain(id);
    }
  });

  it("6 · a future opencode/<new-model>-free reads sensibly with no code change", () => {
    const future = "opencode/nimbus-writer-2.1-free";
    const display = show(8, "nimbus", [
      ...REAL_PROFILES,
      { id: "nimbus", label: future, harness: "opencode", model: future },
    ]);
    expect(display.primary).toBe("Worker 8 · Nimbus Writer 2.1");
    expect(display.detailsTitle).toContain(future);
    expect(display.profileLabel).not.toMatch(/free/i);
  });

  it("Worker 2 shows grok-4.7 in the primary with idle appended on tab and rail", () => {
    const display = show(2, "grok");
    expect(display.primary).toBe("Worker 2 · Grok 4.7");
    expect(display.primary.toLowerCase()).not.toBe("worker 2 · grok");
    expect(display.primary).not.toContain("Grok · Grok");
    expect(display.modelId).toBe("grok-4.7");
    expect(display.detailsTitle).toContain("grok-4.7");
    const seat = {
      id: "atlas-w2",
      number: 2,
      label: "Worker 2",
      lastProfileId: "grok",
      harness: "grok",
      model: "grok-4.7",
    };
    const tile = { harness: "grok", model: "grok-4.7" };
    const session: McSession = {
      id: "term-w2",
      harness: "grok",
      folder: "C:\\dev\\Atlas-w2",
      model: tile.model,
    };
    expect(fleetEligibilityPrimary(display)).toBe("Worker 2 · Grok 4.7");
    expect(seatTileTitle(seat, { profiles: REAL_PROFILES }, tile)).toBe(
      "Worker 2 · Grok 4.7 · idle",
    );
    expect(
      railLabel(session, [session], {
        profiles: REAL_PROFILES,
        workers: [{ ...seat, folder: "C:\\dev\\Atlas-w2" }],
      }),
    ).toBe("Grok 4.7 · Atlas-w2");
  });

  it("a seat with no recorded model is unchanged", () => {
    const display = seatDisplay(
      { id: "atlas-w9", number: 9 },
      { profiles: REAL_PROFILES },
    );
    expect(display.primary).toBe("Worker 9");
    expect(display.profileLabel).toBe("");
    expect(display.modelId).toBe("");
    expect(display.secondary).toBe("Idle");
  });
});

/**
 * The eight provider shapes clause 5 of 86akm8td9 names, proven through the
 * display layer with fixtures: rail row, tile title and eligibility card agree
 * on one identity per seat. Nous Portal and OpenRouter are OpenCode-harness
 * CATALOG models (no profile of their own — the registry row is the only place
 * that identity lives), so their fixtures carry a provider-prefixed model id
 * with no matching profile.
 */
describe("seatDisplay · eight provider shapes (86akm8td9)", () => {
  // What the Bridge reports the Muse CLI is set to (liveModels on GET /profiles).
  setLiveHarnessModels({ muse: "muse-wonder-1.0" });
  const SHAPES: {
    name: string;
    harness: string;
    model: string;
    profiles?: RailProfile[];
    idlePrimary: string;
    idleSecondary: string;
  }[] = [
    {
      name: "Claude",
      harness: "claude",
      model: "opus[1m]",
      profiles: [{ id: "claude", label: "Claude", harness: "claude", model: "opus[1m]" }],
      idlePrimary: "Worker 1 · Claude · Opus",
      idleSecondary: "Claude · Idle",
    },
    {
      name: "Codex",
      harness: "codex",
      model: "gpt-5.3-codex-spark",
      profiles: [
        { id: "codex", label: "Codex", harness: "codex", model: "gpt-5.3-codex-spark" },
      ],
      idlePrimary: "Worker 2 · Codex Spark",
      idleSecondary: "Codex · Idle",
    },
    {
      name: "Grok",
      harness: "grok",
      model: "grok-4.7",
      profiles: [{ id: "grok", label: "Grok 4.7", harness: "grok", model: "grok-4.7" }],
      idlePrimary: "Worker 3 · Grok 4.7",
      idleSecondary: "Grok · Idle",
    },
    {
      name: "Antigravity",
      harness: "antigravity",
      model: "gemini-3.8-flash-high",
      profiles: [
        {
          id: "antigravity",
          label: "Antigravity",
          harness: "antigravity",
          model: "gemini-3.8-flash-high",
        },
      ],
      idlePrimary: "Worker 4 · Antigravity 3.8 Flash",
      idleSecondary: "Antigravity · Idle",
    },
    {
      name: "native Muse",
      harness: "muse",
      model: "subscription-default",
      idlePrimary: "Worker 5 · Muse Wonder 1.0",
      idleSecondary: "Muse · Idle",
    },
    {
      name: "local OpenCode",
      harness: "opencode",
      model: "llama.cpp/qwen3.8-27b",
      profiles: [
        {
          id: "opencode",
          label: "Opencode",
          harness: "opencode",
          model: "llama.cpp/qwen3.8-27b",
        },
      ],
      idlePrimary: "Worker 6 · Qwen3.8 27B",
      idleSecondary: "Qwen3.8 27B · Idle",
    },
    {
      name: "Nous Portal",
      harness: "opencode",
      model: "nous/openai/gpt-sol-latest",
      idlePrimary: "Worker 7 · GPT Sol",
      idleSecondary: "GPT Sol · Idle",
    },
    {
      name: "OpenRouter",
      harness: "opencode",
      model: "openrouter/inclusionai/ling-3.0-flash-fin:free",
      idlePrimary: "Worker 8 · Ling 3.0 Flash Fin",
      idleSecondary: "Ling 3.0 Flash Fin · Idle",
    },
  ];

  it.each(SHAPES)(
    "$name · identity is identical on rail, tile and card",
    (shape) => {
      const profiles = shape.profiles ?? [];
      const number = parseInt(shape.idlePrimary.match(/^Worker (\d+)/)![1], 10);
      const seat = {
        id: `atlas-w${number}`,
        number,
        folder: `C:\\dev\\Atlas-w${number}`,
        label: `Worker ${number}`,
        harness: shape.harness,
        model: shape.model,
      };
      const session: McSession = {
        id: `term-w${number}`,
        harness: shape.harness,
        folder: seat.folder,
        model: shape.model,
      };
      const ctx: RailLabelContext = { profiles };
      const display = seatDisplay(seat, ctx);
      // Card (fleetEligibility* is a pass-through of the shared display):
      expect(fleetEligibilityPrimary(display)).toBe(shape.idlePrimary);
      expect(fleetEligibilitySecondary(display)).toBe(shape.idleSecondary);
      // Tile:
      const tab = seatTileTitle(seat, ctx, null);
      expect(tab).toBe(`${shape.idlePrimary} · idle`);
      // Rail row: the tile-title form (run word · worktree), the same for every
      // shape; an OpenCode seat's run word is its model name.
      expect(railLabel(session, [session], { ...ctx, workers: [seat] })).toBe(
        `${runWord(shape.harness, shape.model)} · Atlas-w${number}`,
      );
      // The exact model id always survives in the accessible details.
      expect(display.modelId).toBe(shape.model);
      expect(fleetEligibilityDetails(display)).toContain(shape.model);
      // Raw provider-prefixed ids never reach a rendered string.
      for (const rendered of [display.primary, display.secondary, tab]) {
        expect(rendered).not.toContain("nous/");
        expect(rendered).not.toContain("openrouter/");
        expect(rendered).not.toContain("llama.cpp/");
      }
    },
  );
});

describe("a New terminal tile's title", () => {
  it("names the project folder, and the task when the terminal is in a task's copy", async () => {
    const values = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
    });
    try {
      const { rememberTerminalPlace } = await import("./terminalPlaces");
      const copy = "C:\\Tasks\\atlas\\fix-the-login-a1b2c3d4";
      expect(terminalTabTitle({ harness: "codex", folder: "C:\\Projects\\Atlas", model: "gpt-6.2-sol" }))
        .toBe("Codex GPT-6.2 Sol · Atlas");
      expect(terminalTabTitle({ harness: "codex", folder: copy, model: "gpt-6.2-sol" }))
        .toBe("Codex GPT-6.2 Sol · fix-the-login-a1b2c3d4");
      rememberTerminalPlace(copy, { projectFolder: "C:\\Projects\\Atlas", label: "Fix the login" });
      expect(terminalTabTitle({ harness: "codex", folder: copy, model: "gpt-6.2-sol" }))
        .toBe("Codex GPT-6.2 Sol · Fix the login");
      expect(terminalTabTitleParts({ harness: "cmd", folder: copy }))
        .toEqual({ harness: "Shell", worktree: "Fix the login", account: "" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("calls the plain shell Shell", () => {
    expect(terminalTabTitle({ harness: "cmd", folder: "C:\\Projects\\Atlas" })).toBe("Shell · Atlas");
  });
});
