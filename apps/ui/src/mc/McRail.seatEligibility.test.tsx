/** Per-seat eligibility: seat rows on the rail, and their order, standby, roles and persistence in the full list
 *  (renderList: WorkerEligibility with its controls, as the settings window shows it). Shared setup: McRail.fixture.tsx. */
import {
  walk,
  textOf,
  textContent,
  renderRail,
  renderList,
  rerenderList,
  findNode,
  findNodes,
} from "./McRail.fixture";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { publishUsageRoster, resetUsageRosterStoreForTesting } from "./UsageStrip";
import { section3Fixture } from "./usageRoster.fixture";

describe("McRail per-seat eligibility", () => {
  // Replacing a reviewer asks first; these tests answer yes unless one says otherwise.
  beforeEach(() => {
    vi.stubGlobal("window", { ...(globalThis.window ?? {}), confirm: () => true });
  });
  afterEach(() => { vi.unstubAllGlobals(); });
  // A project WITH registered worker seats — the rail ranks SEATS, not harnesses.
  // Two OpenCode seats on different models must rank/stand-by independently.
  const seatProject = {
    name: "Atlas",
    folder: "C:\\dev\\Atlas",
    createdAt: "",
    lastActiveAt: "",
    workers: [
      { id: "atlas-codex", harness: "codex", folder: "C:\\dev\\Atlas-codex", label: "Atlas Codex" },
      {
        id: "atlas-opencode6",
        harness: "opencode",
        folder: "C:\\dev\\Atlas-opencode6",
        label: "Atlas Opencode 6",
        model: "llama.cpp/qwen3.8-27b",
      },
      {
        id: "atlas-opencode7",
        harness: "opencode",
        folder: "C:\\dev\\Atlas-opencode7",
        label: "Atlas Opencode 7",
        model: "openrouter/some/model",
      },
    ],
    seat_eligibility: [
      { id: "atlas-opencode6", standby: false },
      { id: "atlas-codex", standby: true },
      { id: "atlas-opencode7", standby: false },
    ],
  } as any;

  const seatOpts = () => ({
    fleetProject: seatProject,
    onSeatEligibilityChange: vi.fn(),
  });

  it("renders one row per SEAT in stored eligibility order, label · harness · model", () => {
    const tree = renderRail(seatOpts());
    const rows = findNodes(
      tree,
      (node) => node.props?.className?.includes("mc-fleet-prefs-row"),
    );

    // Stored order: opencode6, codex, opencode7 — seats, not harnesses.
    const names = rows.map((row) =>
      textOf(findNode(row, (n) => n.props?.className === "mc-fleet-name")),
    );
    expect(names[0]).toContain("Atlas Opencode 6");
    expect(names[1]).toContain("Atlas Codex");
    expect(names[2]).toContain("Atlas Opencode 7");

    // Idle shows the CONFIGURED row (86akm8td9): the second line names what
    // the seat runs (the model for OpenCode); the no-model Codex seat stays
    // literal.
    const metas = rows.map((row) =>
      textOf(findNode(row, (n) => n.props?.className === "mc-fleet-seat-meta")),
    );
    expect(metas).toEqual(["Qwen3.8 27B · Idle", "Idle", "Model · Idle"]);
    expect(names[0]).toContain("Qwen3.8");
    expect(names[1]).toBe("Atlas Codex");
    expect(names[2]).not.toBe("Atlas Opencode 7");
  });

  it("an idle seat shows its CONFIGURED row — a stale run on a recycled seat id never names it", () => {
    // Live 2026-09-16: w3 was re-created as Grok; the ledger still carried a
    // Sep-14 Codex run on "meridian-w3"; its Grok tile was open. The row said
    // "Worker 3 · Codex" while the tab said Grok. Under 86akm8td9 the idle row
    // names the CONFIGURED Grok row; the stale Codex run never does.
    const tree = renderRail({
      ...seatOpts(),
      rows: [
        {
          id: "chat-w3",
          harness: "grok",
          model: "grok-4.7",
          profileId: "grok",
          folder: "C:\dev\Atlas-w3",
        },
      ],
      fleetProject: {
        ...seatProject,
        workers: [
          {
            id: "atlas-w3",
            number: 3,
            folder: "C:\dev\Atlas-w3",
            label: "Worker 3",
            harness: "grok",
            model: "grok-4.7",
            lastProfileId: "grok",
          },
        ],
        seat_eligibility: [{ id: "atlas-w3", standby: false }],
      },
      profiles: [
        { id: "grok", label: "Grok", harness: "grok", model: "grok-4.7" },
        { id: "codex", label: "Codex", harness: "codex", model: "gpt-5.3-codex-spark" },
      ],
    });
    const row = findNodes(
      tree,
      (node) => node.props?.className?.includes("mc-fleet-prefs-row"),
    )[0];
    expect(textOf(findNode(row, (n) => n.props?.className === "mc-fleet-name"))).toBe(
      "Worker 3 · Grok 4.7",
    );
    expect(textOf(findNode(row, (n) => n.props?.className === "mc-fleet-seat-meta"))).toBe(
      "Grok · Idle",
    );
    expect(textContent(tree)).not.toContain("Worker 3 · Codex");
    // The tile is open, so the row offers no Reopen.
    expect(
      findNode(row, (n) => n.props?.className?.includes("mc-fleet-reopen-btn")),
    ).toBeUndefined();
  });

  it("an idle seat shows its configured row; the recorded profile stays internal (86akm8td9)", () => {
    const tree = renderRail({
      ...seatOpts(),
      fleetProject: {
        ...seatProject,
        workers: [
          {
            id: "atlas-w2",
            number: 2,
            folder: "C:\\dev\\Atlas-w2",
            label: "Worker 2",
            lastProfileId: "grok",
            harness: "grok",
            model: "grok-4.7",
          },
        ],
        seat_eligibility: [{ id: "atlas-w2", standby: false }],
      },
      rows: [],
      profiles: [
        { id: "grok", label: "Grok", harness: "grok", model: "grok-4.7" },
      ],
    });
    const row = findNodes(
      tree,
      (node) => node.props?.className?.includes("mc-fleet-prefs-row"),
    )[0];
    expect(textOf(findNode(row, (n) => n.props?.className === "mc-fleet-name"))).toBe(
      "Worker 2 · Grok 4.7",
    );
    // The secondary carries the harness word; idle stays the run state.
    expect(textOf(findNode(row, (n) => n.props?.className === "mc-fleet-seat-meta"))).toBe(
      "Grok · Idle",
    );
  });

  it("an open tile never overrides an idle seat's configured identity (86akm8td9)", () => {
    const tree = renderRail({
      ...seatOpts(),
      fleetProject: {
        ...seatProject,
        workers: [
          {
            id: "atlas-w3",
            number: 3,
            folder: "C:\\dev\\Atlas-w3",
            label: "Worker 3",
            harness: "antigravity",
            model: "gemini-3.8-flash",
          },
        ],
        seat_eligibility: [{ id: "atlas-w3", standby: false }],
      },
      rows: [
        {
          id: "chat:atlas-w3",
          harness: "antigravity",
          folder: "C:\\dev\\Atlas-w3",
          model: "gemini-3.8-flash",
        },
      ],
      profiles: [
        { id: "grok", label: "Grok", harness: "grok", model: "grok-4.7" },
        {
          id: "antigravity",
          label: "Antigravity",
          harness: "antigravity",
          model: "gemini-3.8-flash",
        },
      ],
    });
    const row = findNodes(
      tree,
      (node) => node.props?.className?.includes("mc-fleet-prefs-row"),
    )[0];
    expect(textOf(findNode(row, (n) => n.props?.className === "mc-fleet-name"))).toBe(
      "Worker 3 · Antigravity 3.8 Flash",
    );
    // The second line always names the harness (the primary can be truncated
    // in the narrow rail), then the run state.
    expect(textOf(findNode(row, (n) => n.props?.className === "mc-fleet-seat-meta"))).toBe(
      "Antigravity · Idle",
    );
  });

  it("idle seats show their configured identity on the rail and roster — Muse and local Qwen stay distinct (86akm8td9)", () => {
    const profiles = [
      {
        id: "muse",
        label: "Muse Spark",
        harness: "opencode",
        model: "opencode/muse-spark-1.3-contributor-free",
      },
      {
        id: "opencode",
        label: "Local Qwen 3.8",
        harness: "opencode",
        model: "llama.cpp/qwen3.8-27b",
      },
    ];
    const tree = renderRail({
      ...seatOpts(),
      fleetProject: {
        ...seatProject,
        workers: [
          {
            id: "atlas-w5",
            number: 5,
            folder: "C:\\dev\\Atlas-w5",
            label: "Worker 5",
            lastProfileId: "muse",
            harness: "opencode",
            model: "opencode/muse-spark-1.3-contributor-free",
          },
          {
            id: "atlas-w6",
            number: 6,
            folder: "C:\\dev\\Atlas-w6",
            label: "Worker 6",
            lastProfileId: "opencode",
            harness: "opencode",
            model: "llama.cpp/qwen3.8-27b",
          },
        ],
        seat_eligibility: [
          { id: "atlas-w5", standby: false },
          { id: "atlas-w6", standby: false },
        ],
      },
      rows: [
        {
          id: "chat:w5",
          harness: "opencode",
          folder: "C:\\dev\\Atlas-w5",
          model: "opencode/muse-spark-1.3-contributor-free",
        },
        {
          id: "chat:w6",
          harness: "opencode",
          folder: "C:\\dev\\Atlas-w6",
          model: "llama.cpp/qwen3.8-27b",
        },
      ],
      profiles,
    });
    const roster = findNodes(
      tree,
      (node) => node.props?.className?.includes("mc-fleet-prefs-row"),
    );
    const rosterNames = roster.map((row) =>
      textOf(findNode(row, (n) => n.props?.className === "mc-fleet-name")),
    );
    const rosterMeta = roster.map((row) =>
      textOf(findNode(row, (n) => n.props?.className === "mc-fleet-seat-meta")),
    );
    expect(rosterNames).toEqual([
      "Worker 5 · Muse Spark",
      "Worker 6 · Local Qwen 3.8",
    ]);
    // For OpenCode the second line names the MODEL, so the two seats stay
    // distinct on both lines.
    expect(rosterMeta).toEqual(["Muse Spark 1.3 · Idle", "Qwen3.8 27B · Idle"]);
    expect(rosterNames[0]).not.toBe(rosterNames[1]);

    const rail = textContent(tree);
    // Rail rows read like tile titles (an OpenCode tile leads with its model);
    // the eligibility roster below keeps the configured identity, Muse and
    // local Qwen distinct.
    expect(rail).toContain("Muse Spark 1.3 · Atlas-w5");
    expect(rail).toContain("Qwen3.8 27B · Atlas-w6");
    expect(rail).toContain("Worker 5 · Muse Spark");
    expect(rail).toContain("Worker 6 · Local Qwen 3.8");
    expect(rail).not.toContain("Codex · Codex");

    // The tooltip is "Worker N · harness · account" only (the maintainer, 2026-09-23):
    // no model ids anywhere in it, and no account for a harness without one.
    expect(roster[0].props.title).toBe("Worker 5 · Opencode");
    expect(roster[1].props.title).toBe("Worker 6 · Opencode");
    expect(roster[0].props.title).not.toMatch(/muse-spark|llama/);
  });

  it("does not render Codex · Codex on a Codex rail or roster row", () => {
    const tree = renderRail({
      ...seatOpts(),
      fleetProject: {
        ...seatProject,
        workers: [
          {
            id: "atlas-w3",
            number: 3,
            folder: "C:\\dev\\Atlas-w3",
            label: "Worker 3",
            lastProfileId: "codex",
            harness: "codex",
            model: "gpt-5.3-codex-spark",
          },
        ],
        seat_eligibility: [{ id: "atlas-w3", standby: false }],
      },
      rows: [
        {
          id: "chat:w3",
          harness: "codex",
          folder: "C:\\dev\\Atlas-w3",
        },
      ],
      profiles: [
        { id: "codex", label: "Codex", harness: "codex", model: "gpt-5.3-codex-spark" },
      ],
    });
    const row = findNodes(
      tree,
      (node) => node.props?.className?.includes("mc-fleet-prefs-row"),
    )[0];
    expect(textOf(findNode(row, (n) => n.props?.className === "mc-fleet-name"))).toBe(
      "Worker 3 · Codex Spark",
    );
    expect(textOf(findNode(row, (n) => n.props?.className === "mc-fleet-seat-meta"))).toBe(
      "Codex · Idle",
    );
    expect(textContent(tree)).toContain("Worker 3 · Codex Spark");
    expect(textContent(tree)).not.toContain("Codex · Codex");
  });

  it("idle rows show their configured identity with the account chip, and no raw ids (86akm8td9)", () => {
    resetUsageRosterStoreForTesting();
    publishUsageRoster(section3Fixture());
    const tree = renderList({
      ...seatOpts(),
      fleetProject: {
        ...seatProject,
        workers: [
          {
            id: "atlas-w2",
            number: 2,
            folder: "C:\\dev\\Atlas-w2",
            label: "Worker 2",
            lastProfileId: "claude",
            harness: "claude",
            model: "opus[1m]",
          },
          {
            id: "atlas-w6",
            number: 6,
            folder: "C:\\dev\\Atlas-w6",
            label: "Worker 6",
            lastProfileId: "opencode-local",
            harness: "opencode",
            model: "llama.cpp/qwen3.8-27b",
          },
        ],
        seat_eligibility: [
          { id: "atlas-w2", standby: false },
          { id: "atlas-w6", standby: false },
        ],
      },
      profiles: [
        { id: "claude", label: "Claude", harness: "claude", model: "opus[1m]" },
        {
          id: "opencode-local",
          label: "Local Qwen 3.8",
          harness: "opencode",
          model: "llama.cpp/qwen3.8-27b",
        },
      ],
    });
    const rows = findNodes(
      tree,
      (node) => node.props?.className?.includes("mc-fleet-prefs-row"),
    );
    const claudeRow = rows.find(
      (row) =>
        textOf(findNode(row, (n) => n.props?.className === "mc-fleet-name")) ===
        "Worker 2 · Claude · Opus",
    );
    const qwenRow = rows.find(
      (row) =>
        textOf(findNode(row, (n) => n.props?.className === "mc-fleet-name")) ===
        "Worker 6 · Local Qwen 3.8",
    );
    // The tooltip is exactly "Worker N · harness · account" (the maintainer, 2026-09-23):
    // no model, no run state, no raw ids.
    expect(claudeRow?.props.title).toBe("Worker 2 · Claude · Personal");
    expect(claudeRow?.props["aria-label"]).toContain("Worker 2 · Claude · Personal, priority");
    expect(claudeRow?.props.title).not.toMatch(/opus|Idle|claude_/);
    expect(textOf(findNode(claudeRow!, (n) => n.props?.className === "mc-fleet-name"))).toBe(
      "Worker 2 · Claude · Opus",
    );
    expect(qwenRow?.props.title).toBe("Worker 6 · Opencode");
    expect(qwenRow?.props.title).not.toMatch(/Claude|Personal|\bWork\b|Idle/i);
    resetUsageRosterStoreForTesting();
  });

  it("marks the per-seat standby state independently of harness", () => {
    const tree = renderRail(seatOpts());
    const rows = findNodes(
      tree,
      (node) => node.props?.className?.includes("mc-fleet-prefs-row"),
    );
    // Row order: opencode6 (eligible), codex (standby), opencode7 (eligible).
    expect(rows[0].props.className).toContain("eligible");
    expect(rows[1].props.className).toContain("standby");
    expect(rows[2].props.className).toContain("eligible");
  });

  it("the standby toggle flips on readback (86akh6pww)", () => {
    // Write path is accepted and untouched: the toggle emits the flip, and a
    // re-rendered prop with standby:true reads back as standby.
    const opts = seatOpts();
    let tree = renderList(opts);
    const toggles = findNodes(tree, (node) => node.type === "input" && node.props?.type === "checkbox");
    expect(toggles[0].props.checked).toBe(true);
    toggles[0].props.onChange();
    expect(opts.onSeatEligibilityChange).toHaveBeenCalledWith([
      { id: "atlas-opencode6", standby: true, reviewer: null },
      { id: "atlas-codex", standby: true, reviewer: null },
      { id: "atlas-opencode7", standby: false, reviewer: null },
    ]);
    // Readback: the saved prop renders the seat as standby.
    tree = renderList({
      ...seatOpts(),
      fleetProject: {
        ...seatProject,
        seat_eligibility: [
          { id: "atlas-opencode6", standby: true },
          { id: "atlas-codex", standby: true },
          { id: "atlas-opencode7", standby: false },
        ],
      },
      onSeatEligibilityChange: vi.fn(),
    });
    const rows = findNodes(
      tree,
      (node) => node.props?.className?.includes("mc-fleet-prefs-row"),
    );
    expect(rows[0].props.className).toContain("standby");
    const readbackToggles = findNodes(tree, (node) => node.type === "input" && node.props?.type === "checkbox");
    expect(readbackToggles[0].props.checked).toBe(false);
    expect(readbackToggles[0].props["aria-label"]).toContain("standby");
  });

  it("toggling a seat calls onSeatEligibilityChange with that seat's standby flipped", () => {
    const opts = seatOpts();
    const tree = renderList(opts);
    const opencode6Toggle = findNode(
      tree,
      (node) =>
        node.type === "input" &&
        typeof node.props?.["aria-label"] === "string" &&
        node.props["aria-label"].includes("Atlas Opencode 6") &&
        node.props["aria-label"].includes("eligible for dispatch"),
    );

    opencode6Toggle.props.onChange();

    // Order unchanged; only opencode6 flips to standby. codex stays standby.
    expect(opts.onSeatEligibilityChange).toHaveBeenCalledWith([
      { id: "atlas-opencode6", standby: true, reviewer: null },
      { id: "atlas-codex", standby: true, reviewer: null },
      { id: "atlas-opencode7", standby: false, reviewer: null },
    ]);
    // The legacy per-harness callback must NOT fire in per-seat mode.
  });

  it("drag-ranks by seat id, persisting the full ordered seat list", () => {
    const opts = seatOpts();
    let tree = renderList(opts);
    let rows = findNodes(
      tree,
      (node) => node.props?.className?.includes("mc-fleet-prefs-row"),
    );

    // Drag the 3rd row (opencode7) to before the 1st (opencode6).
    rows[2].props.onDragStart({
      target: { closest: () => null },
      dataTransfer: { effectAllowed: "", setData: vi.fn() },
    });
    rows[0].props.onDrop({
      preventDefault: vi.fn(),
      clientY: 11,
      currentTarget: { getBoundingClientRect: () => ({ top: 10, height: 40 }) },
      dataTransfer: { getData: () => "atlas-opencode7" },
    });

    expect(opts.onSeatEligibilityChange).toHaveBeenCalledWith([
      { id: "atlas-opencode7", standby: false, reviewer: null },
      { id: "atlas-opencode6", standby: false, reviewer: null },
      { id: "atlas-codex", standby: true, reviewer: null },
    ]);
  });

  it("appends a newly added seat as an eligible row and drops a removed one", () => {
    // Add opencode8 to the roster with NO stored eligibility entry → appends last.
    const added = {
      ...seatProject,
      workers: [
        ...seatProject.workers,
        {
          id: "atlas-opencode8",
          harness: "opencode",
          folder: "C:\\dev\\Atlas-opencode8",
          label: "Atlas Opencode 8",
          model: "zen/model",
        },
      ],
    };
    let tree = renderRail({ ...seatOpts(), fleetProject: added });
    let rows = findNodes(
      tree,
      (node) => node.props?.className?.includes("mc-fleet-prefs-row"),
    );
    const addedNames = rows.map((row) =>
      textOf(findNode(row, (n) => n.props?.className === "mc-fleet-name")),
    );
    expect(addedNames[0]).toContain("Atlas Opencode 6");
    expect(addedNames[1]).toContain("Atlas Codex");
    expect(addedNames[2]).toContain("Atlas Opencode 7");
    expect(addedNames[3]).toContain("Atlas Opencode 8");

    // Remove codex from the roster → its row drops, order otherwise preserved.
    const removed = {
      ...seatProject,
      workers: seatProject.workers.filter((w: any) => w.id !== "atlas-codex"),
    };
    tree = renderRail({ ...seatOpts(), fleetProject: removed });
    rows = findNodes(tree, (node) => node.props?.className?.includes("mc-fleet-prefs-row"));
    const removedNames = rows.map((row) =>
      textOf(findNode(row, (n) => n.props?.className === "mc-fleet-name")),
    );
    expect(removedNames).toHaveLength(2);
    expect(removedNames[0]).toContain("Atlas Opencode 6");
    expect(removedNames[1]).toContain("Atlas Opencode 7");
  });

  it("renders reopenable seats with Reopen button and clicking Reopen invokes onOpenWorker with existing seat", () => {
    const onOpenWorker = vi.fn();
    // Live session matching atlas-codex, so opencode6 and opencode7 are not live and hence reopenable
    const liveRows = [
      { id: "atlas-codex", harness: "codex", folder: "C:\\dev\\Atlas-codex", model: "gpt-5.6-sol-900k" },
    ];
    const tree = renderRail({
      ...seatOpts(),
      rows: liveRows as any,
      onOpenWorker,
    });
    const rows = findNodes(
      tree,
      (node) => node.props?.className?.includes("mc-fleet-prefs-row"),
    );

    // Stored order: opencode6, codex, opencode7
    expect(rows[0].props.className).toContain("reopenable");
    expect(rows[1].props.className).not.toContain("reopenable");
    expect(rows[2].props.className).toContain("reopenable");

    const reopenBtns = findNodes(
      tree,
      (node) => node.props?.className?.includes("mc-fleet-reopen-btn"),
    );
    expect(reopenBtns).toHaveLength(2);

    reopenBtns[0].props.onClick({ stopPropagation: vi.fn() });
    expect(onOpenWorker).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "atlas-opencode6",
        harness: "opencode",
        folder: "C:\\dev\\Atlas-opencode6",
        model: "llama.cpp/qwen3.8-27b",
      }),
    );
  });

  it("open-vs-closed: open OpenCode seat does not show Reopen button, closed seat shows Reopen button, no duplicates", () => {
    const onOpenWorker = vi.fn();
    // Live tile only for atlas-opencode6 (open), no live tile for atlas-opencode7 (closed)
    const liveRows = [
      {
        id: "chat:C:\\dev\\Atlas-opencode6:opencode",
        harness: "opencode",
        folder: "C:\\dev\\Atlas-opencode6",
        model: "llama.cpp/qwen3.8-27b",
      },
      // also atlas-codex is live
      {
        id: "atlas-codex",
        harness: "codex",
        folder: "C:\\dev\\Atlas-codex",
        model: "gpt-5.6-sol-900k",
      },
    ];

    const tree = renderRail({
      ...seatOpts(),
      rows: liveRows as any,
      onOpenWorker,
    });
    const rows = findNodes(
      tree,
      (node) => node.props?.className?.includes("mc-fleet-prefs-row"),
    );

    // Stored order: opencode6, codex, opencode7
    // opencode6 is live -> NOT reopenable
    expect(rows[0].props.className).not.toContain("reopenable");
    // codex is live -> NOT reopenable
    expect(rows[1].props.className).not.toContain("reopenable");
    // opencode7 is not live -> reopenable
    expect(rows[2].props.className).toContain("reopenable");

    const reopenBtns = findNodes(
      tree,
      (node) => node.props?.className?.includes("mc-fleet-reopen-btn"),
    );
    // Exactly 1 reopen button for the closed opencode7 seat
    expect(reopenBtns).toHaveLength(1);

    // Clicking reopen opens the existing closed seat
    reopenBtns[0].props.onClick({ stopPropagation: vi.fn() });
    expect(onOpenWorker).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "atlas-opencode7",
        harness: "opencode",
        folder: "C:\\dev\\Atlas-opencode7",
        model: "openrouter/some/model",
      }),
    );
  });

  it("renders the empty state, and no rows or toggles, when a project has no worker seats", () => {
    // Zero registered seats. The legacy per-harness fields are still on the project
    // and must not resurrect the old Antigravity / Claude / Grok / Codex rows.
    const opts = {
      fleetProject: {
        ...seatProject,
        workers: [],
        seat_eligibility: [],
        fleet_order: ["claude", "codex", "grok", "antigravity"],
        fleet_disabled: ["grok"],
      },
      onSeatEligibilityChange: vi.fn(),
    };
    const tree = renderList(opts);

    const empty = findNode(tree, (node) => node.props?.["data-testid"] === "mc-fleet-empty");
    expect(textOf(empty)).toBe("No workers — use + Add worker");
    expect(
      findNodes(tree, (node) => node.props?.className?.includes("mc-fleet-prefs-row")),
    ).toHaveLength(0);
    expect(
      findNodes(
        tree,
        (node) =>
          node.type === "input" &&
          String(node.props?.["aria-label"] ?? "").includes("eligible for dispatch"),
      ),
    ).toHaveLength(0);
    expect(findNodes(tree, (node) => node.props?.className === "mc-fleet-grip")).toHaveLength(0);
    // The panel still names itself so the empty line has a heading — and none of
    // the old harness names appear inside it (the Apps row is a different thing).
    const panel = findNode(tree, (node) => node.props?.className === "mc-fleet-prefs");
    const panelText: string[] = [];
    walk(panel, (node) => {
      const children = node.props?.children;
      if (typeof children === "string") panelText.push(children);
    });
    expect(panelText).toContain("Worker eligibility");
    expect(panelText.join(" ")).not.toMatch(/Antigravity|Claude|Grok|Codex/);
    expect(opts.onSeatEligibilityChange).not.toHaveBeenCalled();
  });

  // Reviewer roles: two pinned seats at the end of the same list.
  const reviewerProject = {
    ...seatProject,
    workers: [
      { id: "atlas-w6", number: 6, harness: "codex", folder: "C:\\dev\\Atlas-w6", label: "Worker 6" },
      { id: "atlas-w7", number: 7, harness: "claude", folder: "C:\\dev\\Atlas-w7", label: "Worker 7" },
      { id: "atlas-w8", number: 8, harness: "grok", folder: "C:\\dev\\Atlas-w8", label: "Worker 8" },
    ],
    seat_eligibility: [
      { id: "atlas-w6", standby: false },
      { id: "atlas-w7", standby: false },
      { id: "atlas-w8", standby: false },
    ],
  } as any;

  const rowsOf = (tree: unknown) =>
    findNodes(tree as any, (node) => node.props?.className?.includes("mc-fleet-prefs-row"));
  const namesOf = (rows: any[]) =>
    rows.map((row) => textOf(findNode(row, (n) => n.props?.className === "mc-fleet-name")));
  const pickRole = (
    props: Record<string, unknown>,
    seatId: string,
    action: "primary" | "backup" | "none",
  ) => {
    let tree = renderList(props as any);
    findNode(tree, (n) => n.props?.["data-testid"] === `mc-fleet-review-${seatId}-trigger`)
      .props.onClick({ stopPropagation: vi.fn() });
    tree = rerenderList(props as any);
    findNode(tree, (n) => n.props?.["data-testid"] === `mc-fleet-review-${seatId}-${action}`)
      .props.onClick({ stopPropagation: vi.fn() });
    return tree;
  };

  it("role menu sets and clears each role and sends reviewer for every row", () => {
    const onSeatEligibilityChange = vi.fn();
    const props = { fleetProject: reviewerProject, onSeatEligibilityChange };
    pickRole(props, "atlas-w7", "primary");
    expect(onSeatEligibilityChange).toHaveBeenLastCalledWith([
      { id: "atlas-w6", standby: false, reviewer: null },
      { id: "atlas-w8", standby: false, reviewer: null },
      { id: "atlas-w7", standby: false, reviewer: "primary" },
    ]);
    pickRole(
      { fleetProject: { ...reviewerProject, seat_eligibility: [
        { id: "atlas-w6", standby: false },
        { id: "atlas-w8", standby: false },
        { id: "atlas-w7", standby: false, reviewer: "primary" },
      ] }, onSeatEligibilityChange },
      "atlas-w8",
      "backup",
    );
    expect(onSeatEligibilityChange).toHaveBeenLastCalledWith([
      { id: "atlas-w6", standby: false, reviewer: null },
      { id: "atlas-w8", standby: false, reviewer: "backup" },
      { id: "atlas-w7", standby: false, reviewer: "primary" },
    ]);
    // Moving the reviewer to backup clears its primary role in the same save.
    pickRole(
      { fleetProject: { ...reviewerProject, seat_eligibility: [
        { id: "atlas-w6", standby: false },
        { id: "atlas-w8", standby: false, reviewer: "backup" },
        { id: "atlas-w7", standby: false, reviewer: "primary" },
      ] }, onSeatEligibilityChange },
      "atlas-w7",
      "backup",
    );
    expect(onSeatEligibilityChange).toHaveBeenLastCalledWith([
      { id: "atlas-w6", standby: false, reviewer: null },
      { id: "atlas-w8", standby: false, reviewer: null },
      { id: "atlas-w7", standby: false, reviewer: "backup" },
    ]);
    pickRole(
      { fleetProject: { ...reviewerProject, seat_eligibility: [
        { id: "atlas-w6", standby: false },
        { id: "atlas-w7", standby: false, reviewer: "primary" },
      ] }, onSeatEligibilityChange },
      "atlas-w7",
      "none",
    );
    expect(onSeatEligibilityChange).toHaveBeenLastCalledWith([
      { id: "atlas-w6", standby: false, reviewer: null },
      { id: "atlas-w8", standby: false, reviewer: null },
      { id: "atlas-w7", standby: false, reviewer: null },
    ]);
  });

  it("role menu shows the current role checked", () => {
    const props = {
      fleetProject: { ...reviewerProject, seat_eligibility: [
        { id: "atlas-w6", standby: false },
        { id: "atlas-w7", standby: false, reviewer: "primary" },
      ] },
      onSeatEligibilityChange: vi.fn(),
    };
    let tree = renderList(props);
    findNode(tree, (n) => n.props?.["data-testid"] === "mc-fleet-review-atlas-w7-trigger")
      .props.onClick({ stopPropagation: vi.fn() });
    tree = rerenderList(props);
    const primaryItem = findNode(tree, (n) => n.props?.["data-testid"] === "mc-fleet-review-atlas-w7-primary");
    expect(textContent(primaryItem)).toContain("✓ Current role");
    const noneItem = findNode(tree, (n) => n.props?.["data-testid"] === "mc-fleet-review-atlas-w7-none");
    expect(textContent(noneItem)).not.toContain("✓");
  });

  it("replacing a holder asks first and does nothing when the answer is no", () => {
    const asked: string[] = [];
    vi.stubGlobal("window", { confirm: (text: string) => { asked.push(text); return false; } });
    const onSeatEligibilityChange = vi.fn();
    pickRole(
      { fleetProject: { ...reviewerProject, seat_eligibility: [
        { id: "atlas-w6", standby: false, reviewer: "primary" },
        { id: "atlas-w7", standby: false },
        { id: "atlas-w8", standby: false },
      ] }, onSeatEligibilityChange },
      "atlas-w7",
      "primary",
    );
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(/Make .* the reviewer\? Worker 6 will stop being the reviewer\./);
    expect(onSeatEligibilityChange).not.toHaveBeenCalled();
  });

  it("pins backup above primary, badges both, notes who reviews, and locks their drag", () => {
    const onSeatEligibilityChange = vi.fn();
    const tree = renderList({
      fleetProject: { ...reviewerProject, seat_eligibility: [
        { id: "atlas-w7", standby: false, reviewer: "primary" },
        { id: "atlas-w6", standby: false },
        { id: "atlas-w8", standby: false, reviewer: "backup" },
      ] },
      onSeatEligibilityChange,
    });
    const rows = rowsOf(tree);
    expect(namesOf(rows).join("|")).toContain("Worker 6");
    expect(rows.map((row: any) => row.props.className)).toEqual([
      expect.not.stringContaining("reviewer"),
      expect.stringContaining("backup-reviewer"),
      expect.stringContaining("reviewer"),
    ]);
    expect(rows[1].props.draggable).toBe(false);
    expect(rows[2].props.draggable).toBe(false);
    expect(rows[0].props.draggable).toBe(true);
    expect(findNode(rows[2], (n) => n.props?.className === "mc-fleet-review-badge")).toBeTruthy();
    expect(textOf(findNode(rows[2], (n) => n.props?.className === "mc-fleet-review-badge"))).toBe("Reviewer");
    expect(textOf(findNode(rows[1], (n) => n.props?.className?.includes("mc-fleet-review-badge--backup")))).toBe("Backup reviewer");
    expect(findNode(rows[2], (n) => n.props?.className?.includes("mc-fleet-lock"))).toBeTruthy();
    expect(findNode(rows[1], (n) => n.props?.className?.includes("mc-fleet-lock"))).toBeTruthy();
    expect(textOf(findNode(tree, (n) => n.props?.className === "mc-fleet-reviewer-note")))
      .toBe("Worker 7 reviews; Worker 8 is the backup.");

    // Dragging a pinned row is refused; dropping below the primary is a no-op.
    const preventDrag = vi.fn();
    rows[2].props.onDragStart({ target: { closest: () => null }, preventDefault: preventDrag, dataTransfer: { effectAllowed: "", setData: vi.fn() } });
    expect(preventDrag).toHaveBeenCalled();
    rows[0].props.onDragStart({ target: { closest: () => null }, preventDefault: vi.fn(), dataTransfer: { effectAllowed: "", setData: vi.fn() } });
    rows[2].props.onDrop({ preventDefault: vi.fn(), clientY: 49, currentTarget: { getBoundingClientRect: () => ({ top: 10, height: 40 }) }, dataTransfer: { getData: () => "atlas-w6" } });
    expect(onSeatEligibilityChange).not.toHaveBeenCalled();
    // Keyboard move on a pinned row is a no-op too.
    const rowTarget = {};
    rows[2].props.onKeyDown({ key: "ArrowUp", ctrlKey: true, shiftKey: true, altKey: false, target: rowTarget, currentTarget: rowTarget, preventDefault: vi.fn() });
    expect(onSeatEligibilityChange).not.toHaveBeenCalled();
  });

  it("shows the reviewer lines for primary-only and for neither", () => {
    const primaryOnly = renderList({
      fleetProject: { ...reviewerProject, seat_eligibility: [
        { id: "atlas-w6", standby: false },
        { id: "atlas-w7", standby: false, reviewer: "primary" },
      ] },
      onSeatEligibilityChange: vi.fn(),
    });
    expect(textOf(findNode(primaryOnly, (n) => n.props?.className === "mc-fleet-reviewer-note"))).toBe("Worker 7 reviews.");
    const neither = renderList({ fleetProject: reviewerProject, onSeatEligibilityChange: vi.fn() });
    expect(textOf(findNode(neither, (n) => n.props?.className === "mc-fleet-reviewer-note"))).toBe("No reviewer chosen: the PM reviews alone.");
  });

  it("a late Bridge answer does not undo a newer reviewer pick", () => {
    const onSeatEligibilityChange = vi.fn(() => new Promise<void>(() => {}));
    const props = { fleetProject: reviewerProject, onSeatEligibilityChange };
    pickRole(props, "atlas-w7", "primary");
    // Stale prop still has no reviewer; the pending pick stays pinned last.
    let tree = rerenderList(props);
    let rows = rowsOf(tree);
    expect(rows[2].props.className).toContain("reviewer");
    // A second pick builds on the pending one, not the stale prop.
    findNode(tree, (n) => n.props?.["data-testid"] === "mc-fleet-review-atlas-w8-trigger")
      .props.onClick({ stopPropagation: vi.fn() });
    tree = rerenderList(props);
    findNode(tree, (n) => n.props?.["data-testid"] === "mc-fleet-review-atlas-w8-backup")
      .props.onClick({ stopPropagation: vi.fn() });
    expect(onSeatEligibilityChange).toHaveBeenLastCalledWith([
      { id: "atlas-w6", standby: false, reviewer: null },
      { id: "atlas-w8", standby: false, reviewer: "backup" },
      { id: "atlas-w7", standby: false, reviewer: "primary" },
    ]);
  });
});
