import { describe, expect, it } from "vitest";
import {
  accountLabel,
  accountShortLabel,
  accountsForHarness,
  harnessHasAccounts,
  resolveAccountId,
  tileTitleWithAccount,
} from "./accountChoice";
import {
  publishLaunchRoster,
  resetLaunchRosterForTesting,
} from "./launchRoster";

const ACCOUNTS = [
  { id: "codex_personal", label: "Codex Personal", provider: "codex" },
  { id: "codex_work_1", label: "Codex Work 1", provider: "codex" },
  { id: "claude_personal", label: "Claude Personal", provider: "claude" },
  { id: "claude_personal_2", label: "Claude Personal 2", provider: "claude" },
  { id: "claude_work", label: "Claude Work", provider: "claude" },
];

describe("account choice", () => {
  it("offers accounts only for claude and codex, matched by provider", () => {
    expect(harnessHasAccounts("claude")).toBe(true);
    expect(harnessHasAccounts("opencode")).toBe(false);
    expect(accountsForHarness(ACCOUNTS, "claude").map((a) => a.id)).toEqual([
      "claude_personal",
      "claude_personal_2",
      "claude_work",
    ]);
    expect(accountsForHarness(ACCOUNTS, "grok")).toEqual([]);
    expect(accountsForHarness(undefined, "claude")).toEqual([]);
  });

  it("resolves the picked account, else the *_personal default, else the first", () => {
    expect(resolveAccountId(ACCOUNTS, "claude", "claude_work")).toBe("claude_work");
    expect(resolveAccountId(ACCOUNTS, "claude", null)).toBe("claude_personal");
    expect(resolveAccountId(ACCOUNTS, "codex", "claude_work")).toBe("codex_personal");
    expect(resolveAccountId(ACCOUNTS.filter((a) => a.id === "claude_work"), "claude", "deleted")).toBe("claude_work");
    expect(resolveAccountId(ACCOUNTS, "grok", "claude_work")).toBeNull();
    // Store not loaded yet: the picked id for this harness, else the default.
    expect(resolveAccountId([], "claude", null)).toBe("claude_personal");
    expect(resolveAccountId(undefined, "codex", "codex_work_1")).toBe("codex_work_1");
    expect(resolveAccountId([], "codex", "claude_work")).toBe("codex_personal");
    expect(resolveAccountId([], "grok", null)).toBeNull();
  });

  it("resolves the policy primary over the house default, and the explicit pick over the policy", () => {
    // The policy primary beats the house default and the first account.
    expect(resolveAccountId(ACCOUNTS, "codex", null, "codex_work_1")).toBe("codex_work_1");
    expect(resolveAccountId(ACCOUNTS, "claude", null, "claude_work")).toBe("claude_work");
    // A primary the store does not offer falls through to the house default.
    expect(resolveAccountId(ACCOUNTS, "codex", null, "codex_gone")).toBe("codex_personal");
    // A stored pick the store no longer offers also falls through to the policy.
    expect(resolveAccountId(ACCOUNTS, "codex", "codex_gone", "codex_work_1")).toBe("codex_work_1");
    // The explicit pick beats the policy primary.
    expect(resolveAccountId(ACCOUNTS, "codex", "codex_personal", "codex_work_1")).toBe("codex_personal");
    // An explicit null primary means "no policy": house default.
    expect(resolveAccountId(ACCOUNTS, "codex", null, null)).toBe("codex_personal");
  });

  it("reads the policy primary from the cached roster when the argument is omitted", () => {
    resetLaunchRosterForTesting();
    publishLaunchRoster({
      profiles: [],
      accounts: ACCOUNTS,
      accountPolicy: {
        enabled: true,
        policies: [
          { provider: "codex", primary: "codex_work_1", fallbackOrder: ["codex_personal"], automaticFallback: true },
          { provider: "claude", primary: "claude_work", fallbackOrder: [], automaticFallback: false },
        ],
      },
    });
    expect(resolveAccountId(ACCOUNTS, "codex", null)).toBe("codex_work_1");
    expect(resolveAccountId(ACCOUNTS, "claude", null)).toBe("claude_work");
    // The explicit pick still beats the cached policy.
    expect(resolveAccountId(ACCOUNTS, "codex", "codex_personal")).toBe("codex_personal");
    // Routing switched off in the dialog: the policy no longer resolves.
    publishLaunchRoster({
      profiles: [],
      accounts: ACCOUNTS,
      accountPolicy: {
        enabled: false,
        policies: [
          { provider: "codex", primary: "codex_work_1", fallbackOrder: ["codex_personal"], automaticFallback: true },
          { provider: "claude", primary: "claude_work", fallbackOrder: [], automaticFallback: false },
        ],
      },
    });
    expect(resolveAccountId(ACCOUNTS, "codex", null)).toBe("codex_personal");
    resetLaunchRosterForTesting();
  });

  it("labels: full label from the store, short label without the provider word", () => {
    expect(accountLabel(ACCOUNTS, "claude_work")).toBe("Claude Work");
    expect(accountLabel(ACCOUNTS, "gone")).toBe("gone");
    expect(accountLabel(ACCOUNTS, null)).toBe("");
    expect(accountShortLabel("Claude Work", "claude")).toBe("Work");
    expect(accountShortLabel("Codex Personal 2", "codex")).toBe("Personal 2");
    expect(accountShortLabel("Claude", "claude")).toBe("Claude");
    expect(accountShortLabel("Claude Work")).toBe("Work");
    // An id standing in for a label humanizes its suffix.
    expect(accountShortLabel("codex_personal", "codex")).toBe("Personal");
    expect(accountShortLabel("claude_personal_2", "claude")).toBe("Personal 2");
    expect(accountShortLabel("codex_work_1", "codex")).toBe("Work 1");
    expect(tileTitleWithAccount("claude", "atlas", "Work")).toBe("claude · atlas · Work");
    expect(tileTitleWithAccount("grok", "atlas", "")).toBe("grok · atlas");
  });
});
