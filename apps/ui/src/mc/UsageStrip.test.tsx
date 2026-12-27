import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import {
  UsageClientError,
  type AccountMeter,
  type UsageRoster,
} from "../transport/usage";
import { section3Fixture } from "./usageRoster.fixture";

let stateCursor = 0;
let states: unknown[] = [];
let effectCursor = 0;
let effectDeps: unknown[][] = [];
let effectCleanups: Array<(() => void) | void> = [];

vi.mock("react", async (importOriginal) => {
  const original = await importOriginal<typeof import("react")>();
  return {
    ...original,
    useEffect: (effect: () => void | (() => void), deps?: unknown[]) => {
      const index = effectCursor++;
      const prevDeps = effectDeps[index];
      const changed =
        !prevDeps ||
        !deps ||
        deps.length !== prevDeps.length ||
        deps.some((d, i) => !Object.is(d, prevDeps[i]));
      if (changed) {
        effectCleanups[index]?.();
        effectDeps[index] = deps ? [...deps] : [];
        effectCleanups[index] = effect();
      }
    },
    useState: (initial: unknown) => {
      const index = stateCursor++;
      if (states.length <= index) {
        states[index] =
          typeof initial === "function" ? (initial as () => unknown)() : initial;
      }
      const setState = (next: unknown) => {
        states[index] =
          typeof next === "function"
            ? (next as (previous: unknown) => unknown)(states[index])
            : next;
      };
      return [states[index], setState];
    },
  };
});

import {
  USAGE_POLL_MS,
  USAGE_REFRESH_MS,
  USAGE_REREAD_DELAYS_MS,
  USAGE_STRIP_OPEN_KEY,
  UsageStrip,
  TileAccountChip,
  getCachedUsageRoster,
  publishFolderProfile,
  resetUsageRosterStoreForTesting,
  subscribeUsageRoster,
} from "./UsageStrip";

function clearStoredOpen() {
  try {
    if (typeof localStorage !== "undefined") localStorage.removeItem(USAGE_STRIP_OPEN_KEY);
  } catch {
    // no web storage in this environment; the strip defaults to collapsed
  }
}

function resetHooks() {
  for (const cleanup of effectCleanups) cleanup?.();
  stateCursor = 0;
  states = [];
  effectCursor = 0;
  effectDeps = [];
  effectCleanups = [];
}

function rerender(props: Parameters<typeof UsageStrip>[0] = {}) {
  stateCursor = 0;
  effectCursor = 0;
  return UsageStrip(props);
}

function walk(node: ReactNode, visit: (node: any) => void) {
  if (Array.isArray(node)) {
    node.forEach((child) => walk(child, visit));
    return;
  }
  if (!node || typeof node !== "object") return;
  visit(node);
  const children = (node as any).props?.children;
  if (Array.isArray(children)) children.forEach((child) => walk(child, visit));
  else walk(children, visit);
}

function findNode(tree: ReactNode, predicate: (node: any) => boolean) {
  let found: any;
  walk(tree, (node) => {
    if (!found && predicate(node)) found = node;
  });
  return found;
}

function findAll(tree: ReactNode, predicate: (node: any) => boolean) {
  const found: any[] = [];
  walk(tree, (node) => {
    if (predicate(node)) found.push(node);
  });
  return found;
}

function textContent(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textContent).join("");
  if (!node || typeof node !== "object") return "";
  const children = (node as any).props?.children;
  if (Array.isArray(children)) return children.map(textContent).join("");
  return textContent(children);
}

function byTestId(tree: ReactNode, testId: string) {
  return findAll(tree, (node) => node.props?.["data-testid"] === testId);
}

function makeClient(roster: UsageRoster = section3Fixture(), overrides: Record<string, unknown> = {}) {
  return {
    getUsageRoster: vi.fn(async () => roster),
    refreshUsageRoster: vi.fn(async () => roster),
    ...overrides,
  };
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

const NOW = Date.parse("2026-09-09T19:00:00.000Z");
/** NOW + 153h 54m — a real captured value. */
const LONG_RESET = "2026-09-16T04:54:00.000Z";

function meter(
  partial: Partial<AccountMeter> & Pick<AccountMeter, "accountId" | "provider" | "label">,
): AccountMeter {
  return {
    status: "ok",
    weekly: null,
    fiveHour: null,
    credits: null,
    note: null,
    source: "fetched",
    capped: null,
    ...partial,
  };
}

/** One account per distinguishable state, plus the weekly-only shape. */
function statesFixture(): UsageRoster {
  return {
    at: "2026-09-09T19:00:00.000Z",
    refreshedAt: "2026-09-09T19:00:00.000Z",
    accounts: [
      meter({
        accountId: "claude_near",
        provider: "claude",
        label: "Near",
        weekly: { pct: 91, resetAt: LONG_RESET },
      }),
      meter({
        accountId: "claude_stale",
        provider: "claude",
        label: "Stale",
        status: "stale",
        weekly: { pct: 40, resetAt: "2026-09-09T22:00:00.000Z" },
        note: "fetch timed out",
      }),
      meter({
        accountId: "claude_error",
        provider: "claude",
        label: "Err",
        status: "error",
        note: "provider returned 500",
      }),
      meter({
        accountId: "codex_login",
        provider: "codex",
        label: "Login",
        status: "needs_login",
        note: "run codex login",
      }),
      meter({
        accountId: "codex_blind",
        provider: "codex",
        label: "Blind",
        status: "unknown",
        source: "none",
      }),
      // The weekly-only shape: the roster says ok with a weekly number and no
      // fiveHour at all. The missing window must not read as headroom.
      meter({
        accountId: "codex_weekly_only",
        provider: "codex",
        label: "Weekly Only",
        weekly: { pct: 30, resetAt: LONG_RESET },
        fiveHour: null,
      }),
    ],
    profiles: [
      { profileId: "codex", accountId: "codex_weekly_only", nearCap: false, reason: null },
      { profileId: "codex-blind", accountId: "codex_blind", nearCap: false, reason: null },
      { profileId: "claude", accountId: "claude_near", nearCap: false, reason: null },
      { profileId: "opencode-local", accountId: null, nearCap: false, reason: null },
    ],
  };
}

/** Mount, settle, expand the strip by clicking its toggle, and return the tree. */
async function renderExpanded(roster: UsageRoster) {
  const client = makeClient(roster);
  UsageStrip({ client: client as any, now: () => NOW });
  await flush();
  let tree = rerender({ client: client as any, now: () => NOW });
  const toggle = findNode(tree, (node) => node.props?.["data-testid"] === "mc-usage-toggle");
  expect(toggle.props["aria-expanded"]).toBe(false);
  toggle.props.onClick();
  tree = rerender({ client: client as any, now: () => NOW });
  return { tree, client };
}

describe("UsageStrip", () => {
  beforeEach(() => {
    resetHooks();
    clearStoredOpen();
  });

  afterEach(() => {
    resetHooks();
    clearStoredOpen();
    resetUsageRosterStoreForTesting();
  });

  it("does not notify folder-profile consumers when the same profile is republished", () => {
    let notifications = 0;
    const unsubscribe = subscribeUsageRoster(() => {
      notifications += 1;
    });

    publishFolderProfile("C:\\dev\\Arbor-w6", "opencode");
    publishFolderProfile("c:/dev/arbor-w6", "opencode");

    unsubscribe();
    expect(notifications).toBe(1);
  });

  it("renders one compact chip per account in provider then policy order", async () => {
    const client = makeClient();
    UsageStrip({ client: client as any, now: () => NOW });
    await flush();
    const tree = rerender({ client: client as any, now: () => NOW });
    const chips = byTestId(tree, "mc-usage-chip");
    expect(chips.map((chip) => chip.props["data-account-id"])).toEqual([
      "claude_personal",
      "claude_personal_2",
      "claude_work",
      "codex_personal",
      "codex_work_1",
    ]);
    expect(textContent(chips[0])).toBe("Claude Personal · weekly 12%");
    // Compact: no reset text and no second line in the tile-sized indicator.
    expect(textContent(chips[0])).not.toContain("resets in");
    expect(chips[0].props["aria-label"]).toContain("resets in");
  });

  // TEST 1 — the tile indicator and the expanded strip cannot disagree.
  it("tile indicator and expanded strip render the same provider, account, window and state", async () => {
    const roster = statesFixture();
    const { tree } = await renderExpanded(roster);

    const stripChip = byTestId(tree, "mc-usage-chip").find(
      (chip) => chip.props["data-account-id"] === "codex_weekly_only",
    );
    const detailRow = byTestId(tree, "mc-usage-detail-row").find(
      (row) => row.props["data-account-id"] === "codex_weekly_only",
    );
    const tileTree = TileAccountChip({ profileId: "codex", roster, now: NOW });
    const tileChip = findNode(
      tileTree,
      (node) => node.props?.["data-testid"] === "mc-tile-account-chip",
    );

    expect(tileChip.props["data-account-id"]).toBe(stripChip.props["data-account-id"]);
    expect(tileChip.props["data-provider"]).toBe("codex");
    expect(stripChip.props["data-provider"]).toBe("codex");
    expect(detailRow.props["data-provider"]).toBe("codex");
    expect(tileChip.props["data-state"]).toBe(stripChip.props["data-state"]);
    expect(detailRow.props["data-state"]).toBe(tileChip.props["data-state"]);
    // Same summarised window, same summary string, off the same model.
    expect(tileChip.props["data-window"]).toBe("weekly");
    expect(stripChip.props["data-window"]).toBe("weekly");
    expect(textContent(tileChip)).toBe(textContent(stripChip));
    // The roster never supplied this account's five-hour window, so the
    // primary reads unknown on both surfaces — the known weekly number is
    // still quoted, because it is known.
    expect(textContent(tileChip)).toBe("Codex Weekly Only · unknown · weekly 30%");
    expect(textContent(detailRow)).toContain("Codex Weekly Only");
    expect(textContent(findNode(detailRow, (node: any) => node.props?.["data-testid"] === "mc-usage-detail-state"))).toBe("unknown");
    expect(textContent(detailRow)).toContain("weekly · 30%");
  });

  // TEST 2 — 153h 54m is unreadable; 6d 9h is not. The exact value survives.
  it("renders a 153h 54m reset as 6d 9h routinely, with the exact value in details", async () => {
    const { tree } = await renderExpanded(statesFixture());
    const detailRow = byTestId(tree, "mc-usage-detail-row").find(
      (row) => row.props["data-account-id"] === "codex_weekly_only",
    );
    const weekly = byTestId(detailRow, "mc-usage-detail-window").find(
      (node) => node.props["data-window"] === "weekly",
    );
    expect(textContent(weekly)).toContain("resets in 6d 9h");
    expect(textContent(weekly)).toContain("exact 153h 54m");
    expect(textContent(weekly)).toContain(LONG_RESET);
    // The chip's accessible name carries the same exact value.
    const chip = byTestId(tree, "mc-usage-chip").find(
      (node) => node.props["data-account-id"] === "codex_weekly_only",
    );
    expect(chip.props["aria-label"]).toContain("exact 153h 54m");
    expect(chip.props["aria-label"]).toContain(LONG_RESET);
  });

  // TEST 3 — four states, four different words (the strip renders the word, never a mark glyph).
  it("near cap, stale, error and login required each read distinctly in text, not colour", async () => {
    const { tree } = await renderExpanded(statesFixture());
    const chips = Object.fromEntries(
      byTestId(tree, "mc-usage-chip").map((chip) => [chip.props["data-account-id"], chip]),
    );

    expect(textContent(chips.claude_near)).toContain("near cap");
    expect(textContent(chips.claude_stale)).toContain("stale");
    expect(textContent(chips.claude_error)).toContain("error");
    expect(textContent(chips.codex_login)).toContain("login required");

    const chipStates = ["claude_near", "claude_stale", "claude_error", "codex_login"].map(
      (id) => chips[id].props["data-state"],
    );
    expect(chipStates).toEqual(["near", "stale", "error", "login"]);

    // Distinct classes too, but the words above are what carries the meaning.
    expect(new Set(chipStates.map((state) => `mc-usage-chip--${state}`)).size).toBe(4);
    for (const id of ["claude_near", "claude_stale", "claude_error", "codex_login"]) {
      expect(String(chips[id].props.className)).toContain(
        `mc-usage-chip--${chips[id].props["data-state"]}`,
      );
    }

    // The expanded rows say the same four words.
    const rows = Object.fromEntries(
      byTestId(tree, "mc-usage-detail-row").map((row) => [row.props["data-account-id"], row]),
    );
    expect(textContent(rows.claude_near)).toContain("near cap");
    expect(textContent(rows.claude_stale)).toContain("stale");
    expect(textContent(rows.claude_error)).toContain("error");
    expect(textContent(rows.codex_login)).toContain("login required");
    expect(textContent(rows.codex_login)).toContain("run codex login");
  });

  // TEST 4 — unknown is unknown. Not healthy, not zero.
  it("renders status: unknown as unknown — never as healthy and never as 0%", async () => {
    const { tree } = await renderExpanded(statesFixture());
    const chip = byTestId(tree, "mc-usage-chip").find(
      (node) => node.props["data-account-id"] === "codex_blind",
    );
    const row = byTestId(tree, "mc-usage-detail-row").find(
      (node) => node.props["data-account-id"] === "codex_blind",
    );
    const tileChip = findNode(
      TileAccountChip({ profileId: "codex-blind", roster: statesFixture(), now: NOW }),
      (node) => node.props?.["data-testid"] === "mc-tile-account-chip",
    );

    for (const node of [chip, tileChip]) {
      expect(node.props["data-state"]).toBe("unknown");
      expect(textContent(node)).toBe("Codex Blind · unknown");
      expect(textContent(node)).not.toContain("0%");
      expect(textContent(node)).not.toContain("ok");
      expect(textContent(node)).not.toContain("✓");
    }
    expect(textContent(findNode(row, (node: any) => node.props?.["data-testid"] === "mc-usage-detail-state"))).toBe("unknown");
    expect(textContent(row)).not.toContain("0%");
    expect(textContent(row)).toContain("the roster has no usage data for this account");
    expect(textContent(row)).toContain("weekly · not reported");
    expect(textContent(row)).toContain("5h · not reported");
  });

  // TEST 5 — weekly data, no fiveHour: absent, not zero.
  it("renders a missing five-hour window as absent, not as zero usage", async () => {
    const { tree } = await renderExpanded(statesFixture());
    const row = byTestId(tree, "mc-usage-detail-row").find(
      (node) => node.props["data-account-id"] === "codex_weekly_only",
    );
    const windows = byTestId(row, "mc-usage-detail-window");
    const weekly = windows.find((node) => node.props["data-window"] === "weekly");
    const fiveHour = windows.find((node) => node.props["data-window"] === "fiveHour");

    expect(weekly.props["data-present"]).toBe("true");
    expect(textContent(weekly)).toContain("30%");

    expect(fiveHour.props["data-present"]).toBe("false");
    expect(textContent(fiveHour)).toBe("5h · not reported");
    expect(textContent(fiveHour)).not.toContain("0%");
    expect(String(fiveHour.props.className)).toContain("mc-usage-detail-window--absent");
  });

  // TEST 6 — the tile indicator stays small and yields to identity.
  it("keeps the tile indicator to one short line that cannot displace identity", async () => {
    const tileTree = TileAccountChip({ profileId: "claude", roster: statesFixture(), now: NOW });
    const tileChip = findNode(
      tileTree,
      (node) => node.props?.["data-testid"] === "mc-tile-account-chip",
    );
    // One summary span, no reset text, no second (five-hour) line.
    const spans = findAll(tileChip, (node) => node.props?.className === "mc-usage-chip-summary");
    expect(spans).toHaveLength(1);
    expect(textContent(tileChip)).not.toContain("resets in");
    expect(textContent(tileChip)).not.toContain("exact");
    expect(textContent(tileChip).split("\n")).toHaveLength(1);
    expect(textContent(tileChip).length).toBeLessThanOrEqual(40);
    // Full detail is still reachable without taking header width.
    expect(tileChip.props["aria-label"]).toContain("resets in");
    expect(tileChip.props.title).toContain("Claude Near");
    // The chip, not the identity, is what shrinks in a narrow header.
    expect(String(tileChip.props.className)).toContain("mc-usage-chip--tile");
  });

  // TEST 7 — 363c6ab: chips name their provider.
  it("still names the provider on every chip and detail row (363c6ab)", async () => {
    const { tree } = await renderExpanded(section3Fixture());
    const chips = byTestId(tree, "mc-usage-chip");
    for (const chip of chips) {
      const provider = chip.props["data-provider"] as string;
      const word = provider.charAt(0).toUpperCase() + provider.slice(1);
      expect(textContent(chip)).toContain(word);
    }
    const byId = Object.fromEntries(chips.map((chip) => [chip.props["data-account-id"], chip]));
    expect(textContent(byId.claude_personal)).toContain("Claude Personal");
    expect(textContent(byId.codex_personal)).toContain("Codex Personal");
    // A bare Bridge label still gets its provider word in front.
    const bare: UsageRoster = {
      ...section3Fixture(),
      accounts: section3Fixture().accounts.map((account) =>
        account.accountId === "claude_personal" ? { ...account, label: "Personal" } : account,
      ),
    };
    const bareTile = findNode(
      TileAccountChip({ profileId: "claude", roster: bare, now: NOW }),
      (node) => node.props?.["data-testid"] === "mc-tile-account-chip",
    );
    expect(textContent(bareTile)).toContain("Claude Personal");
  });

  it("the quota toggle opens and closes the one detail panel", async () => {
    const client = makeClient(statesFixture());
    UsageStrip({ client: client as any, now: () => NOW });
    await flush();
    let tree = rerender({ client: client as any, now: () => NOW });
    expect(byTestId(tree, "mc-usage-detail")).toHaveLength(0);
    expect(tree.props["data-expanded"]).toBe("false");

    const toggle = findNode(tree, (node) => node.props?.["data-testid"] === "mc-usage-toggle");
    expect(toggle.props["aria-controls"]).toBe("mc-usage-detail");
    expect(textContent(toggle)).toBe("▸ Quota");
    toggle.props.onClick();

    tree = rerender({ client: client as any, now: () => NOW });
    expect(byTestId(tree, "mc-usage-detail")).toHaveLength(1);
    expect(byTestId(tree, "mc-usage-detail-row")).toHaveLength(6);
    expect(tree.props["data-expanded"]).toBe("true");
    const openToggle = findNode(tree, (node) => node.props?.["data-testid"] === "mc-usage-toggle");
    expect(openToggle.props["aria-expanded"]).toBe(true);
    expect(textContent(openToggle)).toBe("▾ Quota");

    openToggle.props.onClick();
    tree = rerender({ client: client as any, now: () => NOW });
    expect(byTestId(tree, "mc-usage-detail")).toHaveLength(0);
  });

  it("refresh button calls refreshUsageRoster", async () => {
    const client = makeClient();
    UsageStrip({ client: client as any, now: () => NOW });
    await flush();
    const tree = rerender({ client: client as any, now: () => NOW });
    const button = findNode(tree, (node) => node.props?.["data-testid"] === "mc-usage-refresh");
    await button.props.onClick();
    await flush();
    expect(client.refreshUsageRoster).toHaveBeenCalledTimes(1);
  });

  it("polls five seconds past cache expiry and clears the interval on unmount", async () => {
    vi.useFakeTimers();
    const client = makeClient();
    UsageStrip({ client: client as any, now: () => NOW });
    await flush();
    expect(client.getUsageRoster).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(USAGE_REFRESH_MS + 4_999);
    await flush();
    expect(client.getUsageRoster).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(client.getUsageRoster).toHaveBeenCalledTimes(2);

    resetHooks();
    await vi.advanceTimersByTimeAsync(USAGE_POLL_MS * 2);
    await flush();
    expect(client.getUsageRoster).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it("shows usage unavailable when GET /usage returns 404", async () => {
    const client = makeClient(section3Fixture(), {
      getUsageRoster: vi.fn(async () => {
        throw new UsageClientError("Not found", 404);
      }),
    });
    UsageStrip({ client: client as any, now: () => NOW });
    await flush();
    const tree = rerender({ client: client as any, now: () => NOW });
    const line = findNode(tree, (node) => node.props?.["data-testid"] === "mc-usage-unavailable");
    expect(textContent(line)).toBe("usage unavailable");
    expect(byTestId(tree, "mc-usage-chip")).toHaveLength(0);
    expect(byTestId(tree, "mc-usage-toggle")).toHaveLength(0);
  });

  it("shows a quiet empty line when the roster has no metered accounts", async () => {
    const empty: UsageRoster = {
      at: "2026-09-09T19:00:00.000Z",
      refreshedAt: "2026-09-09T19:00:00.000Z",
      accounts: [],
      profiles: [],
    };
    const client = makeClient(empty);
    UsageStrip({ client: client as any, now: () => NOW });
    await flush();
    const tree = rerender({ client: client as any, now: () => NOW });
    const line = findNode(tree, (node) => node.props?.["data-testid"] === "mc-usage-empty");
    expect(textContent(line)).toBe("usage: no metered accounts");
  });
});

describe("TileAccountChip", () => {
  it("shows the running profile's account chip for a metered profile", () => {
    const tree = TileAccountChip({
      profileId: "claude",
      roster: section3Fixture(),
      now: NOW,
    });
    const chip = findNode(tree, (node) => node.props?.["data-testid"] === "mc-tile-account-chip");
    expect(chip).toBeTruthy();
    expect(textContent(chip)).toContain("Claude Personal");
  });

  it("renders nothing for a local profile with no account", () => {
    const tree = TileAccountChip({
      profileId: "opencode-local",
      roster: section3Fixture(),
      now: NOW,
    });
    expect(tree).toBeNull();
  });
});

/**
 * Every account here is missing its five-hour window except
 * `claude_full`; only the otherwise-ok one may change state. Every stronger
 * state must still win.
 */
function missingWindowFixture(): UsageRoster {
  const weekly30 = { pct: 30, resetAt: LONG_RESET };
  return {
    at: "2026-09-09T19:00:00.000Z",
    refreshedAt: "2026-09-09T19:00:00.000Z",
    accounts: [
      // The reported shape: status ok, weekly 30, fiveHour null.
      meter({ accountId: "codex_missing", provider: "codex", label: "Missing", weekly: weekly30 }),
      meter({
        accountId: "codex_capped",
        provider: "codex",
        label: "Capped",
        weekly: weekly30,
        capped: { until: LONG_RESET, reason: "402 usage balance exhausted" },
      }),
      meter({
        accountId: "codex_near",
        provider: "codex",
        label: "Near",
        weekly: { pct: 91, resetAt: LONG_RESET },
      }),
      // near because its profile is flagged, not because of its own number
      meter({ accountId: "codex_flagged", provider: "codex", label: "Flagged", weekly: weekly30 }),
      meter({
        accountId: "codex_error",
        provider: "codex",
        label: "Err",
        status: "error",
        weekly: weekly30,
      }),
      meter({
        accountId: "codex_login",
        provider: "codex",
        label: "Login",
        status: "needs_login",
        weekly: weekly30,
      }),
      meter({
        accountId: "codex_stale",
        provider: "codex",
        label: "Stale",
        status: "stale",
        weekly: weekly30,
      }),
      // The control: both windows reported, so it stays healthy.
      meter({
        accountId: "claude_full",
        provider: "claude",
        label: "Full",
        weekly: { pct: 12, resetAt: LONG_RESET },
        fiveHour: { pct: 8, resetAt: "2026-09-09T20:05:00.000Z" },
      }),
    ],
    profiles: [
      { profileId: "p-missing", accountId: "codex_missing", nearCap: false, reason: null },
      { profileId: "p-capped", accountId: "codex_capped", nearCap: false, reason: null },
      { profileId: "p-near", accountId: "codex_near", nearCap: false, reason: null },
      { profileId: "p-flagged", accountId: "codex_flagged", nearCap: true, reason: "weekly 91%" },
      { profileId: "p-error", accountId: "codex_error", nearCap: false, reason: null },
      { profileId: "p-login", accountId: "codex_login", nearCap: false, reason: null },
      { profileId: "p-stale", accountId: "codex_stale", nearCap: false, reason: null },
      { profileId: "p-full", accountId: "claude_full", nearCap: false, reason: null },
    ],
  };
}

/** [accountId, profileId, the state both surfaces must report]. */
const MISSING_WINDOW_STATES: ReadonlyArray<readonly [string, string, string]> = [
  ["codex_missing", "p-missing", "unknown"],
  ["codex_capped", "p-capped", "capped"],
  ["codex_near", "p-near", "near"],
  ["codex_flagged", "p-flagged", "near"],
  ["codex_error", "p-error", "error"],
  ["codex_login", "p-login", "login"],
  ["codex_stale", "p-stale", "stale"],
  ["claude_full", "p-full", "ok"],
];

describe("a window the roster never supplied", () => {
  beforeEach(() => {
    resetHooks();
    clearStoredOpen();
  });

  afterEach(() => {
    resetHooks();
    clearStoredOpen();
    resetUsageRosterStoreForTesting();
  });

  // TEST 1 — the reported case: status ok, weekly 30, fiveHour null.
  it("reads unknown in the tile chip and the strip summary, not healthy", async () => {
    const roster = missingWindowFixture();
    const { tree } = await renderExpanded(roster);
    const stripChip = byTestId(tree, "mc-usage-chip").find(
      (node) => node.props["data-account-id"] === "codex_missing",
    );
    const row = byTestId(tree, "mc-usage-detail-row").find(
      (node) => node.props["data-account-id"] === "codex_missing",
    );
    const tileChip = findNode(
      TileAccountChip({ profileId: "p-missing", roster, now: NOW }),
      (node) => node.props?.["data-testid"] === "mc-tile-account-chip",
    );

    for (const node of [stripChip, tileChip]) {
      expect(node.props["data-state"]).toBe("unknown");
      expect(node.props["data-tone"]).toBe("unknown");
      expect(String(node.props.className)).toContain("mc-usage-chip--unknown");
      expect(String(node.props.className)).not.toContain("mc-usage-chip--ok");
      expect(textContent(node)).toContain("unknown");
      expect(textContent(node)).not.toContain("✓");
    }
    expect(row.props["data-state"]).toBe("unknown");
    expect(textContent(findNode(row, (node: any) => node.props?.["data-testid"] === "mc-usage-detail-state"))).toBe("unknown");
  });

  // TEST 2 — an account that reported both windows is untouched.
  it("leaves an account that reported both windows reading ok", async () => {
    const roster = missingWindowFixture();
    const { tree } = await renderExpanded(roster);
    const stripChip = byTestId(tree, "mc-usage-chip").find(
      (node) => node.props["data-account-id"] === "claude_full",
    );
    const tileChip = findNode(
      TileAccountChip({ profileId: "p-full", roster, now: NOW }),
      (node) => node.props?.["data-testid"] === "mc-tile-account-chip",
    );
    for (const node of [stripChip, tileChip]) {
      expect(node.props["data-state"]).toBe("ok");
      expect(textContent(node)).toBe("Claude Full · weekly 12%");
    }
  });

  // TEST 3 — precedence: every stronger state still wins over the new case.
  it("keeps capped, near, error, login and stale ahead of the missing window", async () => {
    const roster = missingWindowFixture();
    const { tree } = await renderExpanded(roster);
    const chips = Object.fromEntries(
      byTestId(tree, "mc-usage-chip").map((chip) => [chip.props["data-account-id"], chip]),
    );
    const rows = Object.fromEntries(
      byTestId(tree, "mc-usage-detail-row").map((row) => [row.props["data-account-id"], row]),
    );
    for (const [accountId, , expected] of MISSING_WINDOW_STATES) {
      expect(chips[accountId].props["data-state"]).toBe(expected);
      expect(rows[accountId].props["data-state"]).toBe(expected);
    }
  });

  // TEST 4 — no invented numbers anywhere.
  it("renders the window the roster never supplied as not reported, never as 0%", async () => {
    const roster = missingWindowFixture();
    const { tree } = await renderExpanded(roster);
    for (const [accountId, profileId] of MISSING_WINDOW_STATES) {
      if (accountId === "claude_full") continue;
      const row = byTestId(tree, "mc-usage-detail-row").find(
        (node) => node.props["data-account-id"] === accountId,
      );
      const fiveHour = byTestId(row, "mc-usage-detail-window").find(
        (node) => node.props["data-window"] === "fiveHour",
      );
      expect(fiveHour.props["data-present"]).toBe("false");
      expect(textContent(fiveHour)).toBe("5h · not reported");
      // No percentage, and no reset time, is attached to the absent window.
      expect(textContent(fiveHour)).not.toMatch(/%/);
      expect(textContent(fiveHour)).not.toContain("resets in");
      expect(textContent(row)).not.toMatch(/5h · \d/);
      const tileChip = findNode(
        TileAccountChip({ profileId, roster, now: NOW }),
        (node) => node.props?.["data-testid"] === "mc-tile-account-chip",
      );
      expect(textContent(tileChip)).not.toContain("5h");
      // The weekly number the roster did supply is still the one shown.
      expect(textContent(row)).toContain("weekly · ");
    }
  });

  // TEST 5 — the one-model property, across every case above.
  it("tile chip and expanded strip agree on state and summary for every case", async () => {
    const roster = missingWindowFixture();
    const { tree } = await renderExpanded(roster);
    for (const [accountId, profileId, expected] of MISSING_WINDOW_STATES) {
      const stripChip = byTestId(tree, "mc-usage-chip").find(
        (node) => node.props["data-account-id"] === accountId,
      );
      const row = byTestId(tree, "mc-usage-detail-row").find(
        (node) => node.props["data-account-id"] === accountId,
      );
      const tileChip = findNode(
        TileAccountChip({ profileId, roster, now: NOW }),
        (node) => node.props?.["data-testid"] === "mc-tile-account-chip",
      );
      expect(tileChip.props["data-state"]).toBe(stripChip.props["data-state"]);
      expect(tileChip.props["data-tone"]).toBe(stripChip.props["data-tone"]);
      expect(row.props["data-state"]).toBe(stripChip.props["data-state"]);
      expect(tileChip.props["data-state"]).toBe(expected);
      expect(textContent(tileChip)).toBe(textContent(stripChip));
      expect(tileChip.props["aria-label"]).toBe(stripChip.props["aria-label"]);
    }
  });
});

describe("a reading older than the refresh period", () => {
  beforeEach(() => {
    resetHooks();
    clearStoredOpen();
    vi.useFakeTimers();
  });

  afterEach(() => {
    resetHooks();
    clearStoredOpen();
    resetUsageRosterStoreForTesting();
    vi.useRealTimers();
  });

  /** The section-3 roster as the Bridge would answer it `ageMs` after it was read. */
  function aged(ageMs: number): UsageRoster {
    const roster = section3Fixture();
    return { ...roster, at: new Date(Date.parse(roster.refreshedAt) + ageMs).toISOString() };
  }

  function ageLine(tree: ReactNode): string | null {
    const line = findNode(tree, (node) => node.props?.["data-testid"] === "mc-usage-age");
    return line ? textContent(line) : null;
  }

  it("shows the chips at once with how old they are, and reads again until a current reading arrives", async () => {
    const answers = [aged(12 * 60_000), aged(12 * 60_000 + 4_000), aged(0)];
    const client = makeClient(section3Fixture(), {
      getUsageRoster: vi.fn(async () => answers.shift() ?? aged(0)),
    });
    UsageStrip({ client: client as any, now: () => NOW });
    await flush();
    let tree = rerender({ client: client as any, now: () => NOW });
    expect(byTestId(tree, "mc-usage-chip")).toHaveLength(5);
    expect(ageLine(tree)).toBe("Last updated 12 min ago");
    // The task tiles show no age, so an old reading is never handed to them.
    expect(getCachedUsageRoster()).toBeNull();

    await vi.advanceTimersByTimeAsync(USAGE_REREAD_DELAYS_MS[0]! - 1);
    expect(client.getUsageRoster).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(client.getUsageRoster).toHaveBeenCalledTimes(2);
    tree = rerender({ client: client as any, now: () => NOW });
    expect(ageLine(tree)).toBe("Last updated 12 min ago");

    await vi.advanceTimersByTimeAsync(USAGE_REREAD_DELAYS_MS[1]!);
    await flush();
    expect(client.getUsageRoster).toHaveBeenCalledTimes(3);
    tree = rerender({ client: client as any, now: () => NOW });
    expect(ageLine(tree)).toBeNull();
    expect(byTestId(tree, "mc-usage-chip")).toHaveLength(5);
    expect(getCachedUsageRoster()).not.toBeNull();

    // A current reading ends the re-reads: nothing more until the next timed read.
    await vi.advanceTimersByTimeAsync(USAGE_POLL_MS - USAGE_REREAD_DELAYS_MS[0]! - USAGE_REREAD_DELAYS_MS[1]! - 1);
    expect(client.getUsageRoster).toHaveBeenCalledTimes(3);
  });

  it.each([
    [59 * 60_000, "Last updated 59 min ago"],
    [5 * 60 * 60_000, "Last updated 5 h ago"],
    [3 * 24 * 60 * 60_000, "Last updated 3 d ago"],
  ])("says how old a reading %i ms old is in the largest unit that fits", async (ageMs, text) => {
    const client = makeClient(aged(ageMs));
    UsageStrip({ client: client as any, now: () => NOW });
    await flush();
    expect(ageLine(rerender({ client: client as any, now: () => NOW }))).toBe(text);
  });

  it("does not flag the routine timed read, which is one refresh period old, but still reads again for the new figures", async () => {
    const client = makeClient(aged(USAGE_REFRESH_MS));
    UsageStrip({ client: client as any, now: () => NOW });
    await flush();
    const tree = rerender({ client: client as any, now: () => NOW });
    expect(ageLine(tree)).toBeNull();
    expect(getCachedUsageRoster()).not.toBeNull();
    await vi.advanceTimersByTimeAsync(USAGE_REREAD_DELAYS_MS[0]!);
    await flush();
    expect(client.getUsageRoster).toHaveBeenCalledTimes(2);
  });

  it("does not read again for a reading inside the refresh period", async () => {
    const client = makeClient(aged(USAGE_REFRESH_MS - 1));
    UsageStrip({ client: client as any, now: () => NOW });
    await flush();
    await vi.advanceTimersByTimeAsync(USAGE_REFRESH_MS - 1);
    expect(client.getUsageRoster).toHaveBeenCalledTimes(1);
    expect(ageLine(rerender({ client: client as any, now: () => NOW }))).toBeNull();
  });

  it("stops reading again when the waits run out, so a Bridge that cannot refresh is not polled without end", async () => {
    const client = makeClient(aged(2 * 24 * 60 * 60_000));
    UsageStrip({ client: client as any, now: () => NOW });
    await flush();
    await vi.advanceTimersByTimeAsync(USAGE_REFRESH_MS - 1);
    await flush();
    // The first read and one per wait; the waits add up to less than a refresh period.
    expect(client.getUsageRoster).toHaveBeenCalledTimes(1 + USAGE_REREAD_DELAYS_MS.length);
    expect(USAGE_REREAD_DELAYS_MS.reduce((sum, ms) => sum + ms, 0)).toBeLessThan(USAGE_REFRESH_MS);
    expect(ageLine(rerender({ client: client as any, now: () => NOW }))).toBe("Last updated 2 d ago");

    // Each later timed read gets the same bounded set of re-reads, never more.
    await vi.advanceTimersByTimeAsync(USAGE_POLL_MS);
    await flush();
    expect(client.getUsageRoster).toHaveBeenCalledTimes(2 * (1 + USAGE_REREAD_DELAYS_MS.length));
  });

  it("drops a waiting re-read when the strip goes away", async () => {
    const client = makeClient(aged(12 * 60_000));
    UsageStrip({ client: client as any, now: () => NOW });
    await flush();
    resetHooks();
    await vi.advanceTimersByTimeAsync(USAGE_REFRESH_MS * 2);
    expect(client.getUsageRoster).toHaveBeenCalledTimes(1);
  });

  it("the Refresh button's answer is current: the age line goes and the tiles are handed the reading", async () => {
    const client = makeClient(aged(12 * 60_000), { refreshUsageRoster: vi.fn(async () => aged(0)) });
    UsageStrip({ client: client as any, now: () => NOW });
    await flush();
    let tree = rerender({ client: client as any, now: () => NOW });
    expect(ageLine(tree)).toBe("Last updated 12 min ago");
    await findNode(tree, (node) => node.props?.["data-testid"] === "mc-usage-refresh").props.onClick();
    await flush();
    tree = rerender({ client: client as any, now: () => NOW });
    expect(ageLine(tree)).toBeNull();
    expect(getCachedUsageRoster()).not.toBeNull();
  });

  it("keeps the tiles on the last current reading while an old one is on the strip", async () => {
    const answers = [aged(0), aged(20 * 60_000)];
    const client = makeClient(section3Fixture(), {
      getUsageRoster: vi.fn(async () => answers.shift() ?? aged(20 * 60_000)),
    });
    UsageStrip({ client: client as any, now: () => NOW });
    await flush();
    const current = getCachedUsageRoster();
    expect(current).not.toBeNull();
    await vi.advanceTimersByTimeAsync(USAGE_POLL_MS);
    await flush();
    expect(ageLine(rerender({ client: client as any, now: () => NOW }))).toBe("Last updated 20 min ago");
    expect(getCachedUsageRoster()).toBe(current);
  });

  it("keeps the oldest stale age visible after a failed refresh, without polling again until due", async () => {
    const kept = aged(2 * 24 * 60 * 60_000);
    const old = { ...kept, accounts: kept.accounts.filter((account) => account.status === "ok") };
    const failed = {
      ...old,
      refreshedAt: old.at,
      accounts: old.accounts.map((account, index) => ({
        ...account,
        status: "stale" as const,
        readAt: index === 1 ? old.refreshedAt : new Date(Date.parse(old.at) - 600_000).toISOString(),
      })),
    };
    const recovered = { ...old, refreshedAt: old.at };
    const answers = [old, failed, recovered];
    const client = makeClient(old, { getUsageRoster: vi.fn(async () => answers.shift()!) });
    const props = { client, now: () => 0 };
    UsageStrip(props);
    await flush();
    expect(ageLine(rerender(props))).toBe("Last updated 2 d ago");
    const wait = USAGE_REREAD_DELAYS_MS[0]!;
    await vi.advanceTimersByTimeAsync(wait);
    expect(ageLine(rerender(props))).toBe("Some figures last read 2 d ago");
    expect(getCachedUsageRoster()?.accounts[0]?.status).toBe("stale");
    await vi.advanceTimersByTimeAsync(USAGE_POLL_MS - wait - 1);
    expect(client.getUsageRoster).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(ageLine(rerender(props))).toBeNull();
    expect(getCachedUsageRoster()?.accounts[0]?.status).toBe("ok");
  });

  it("a stale account says how long ago its figures were read, in the strip, detail row and chip's description", async () => {
    vi.useRealTimers();
    const roster: UsageRoster = {
      at: "2026-09-09T19:00:00.000Z",
      refreshedAt: "2026-09-09T19:00:00.000Z",
      accounts: [
        meter({
          accountId: "claude_stale",
          provider: "claude",
          label: "Offline",
          status: "stale",
          weekly: { pct: 40, resetAt: LONG_RESET },
          note: "fetch failed",
          readAt: "2026-09-07T19:00:00.000Z",
        }),
        meter({
          accountId: "claude_ok",
          provider: "claude",
          label: "Fine",
          weekly: { pct: 12, resetAt: LONG_RESET },
          fiveHour: { pct: 3, resetAt: LONG_RESET },
          readAt: "2026-09-09T19:00:00.000Z",
        }),
      ],
      profiles: [],
    };
    const { tree } = await renderExpanded(roster);
    expect(ageLine(tree)).toBe("Some figures last read 2 d ago");
    const chips = byTestId(tree, "mc-usage-chip");
    expect(textContent(chips[0])).toBe("Claude Offline · stale · weekly 40%");
    expect(chips[0].props["aria-label"]).toContain("figures last read 2 d ago");
    expect(chips[1].props["aria-label"]).not.toContain("figures last read");
    expect(byTestId(tree, "mc-usage-detail-age").map(textContent)).toEqual(["figures last read 2 d ago"]);
  });
});
