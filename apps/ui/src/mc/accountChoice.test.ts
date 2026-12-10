import { describe, expect, it } from "vitest";
import {
  accountLabel,
  accountShortLabel,
  accountsForHarness,
  defaultWorkerProfile,
  folderLeaf,
  harnessHasAccounts,
  readRememberedAccountId,
  readSeatAccountId,
  readSeatAccountChoice,
  resolveAccountId,
  resolveAccountIdWithSource,
  seatAccountStorageKey,
  seatChoiceStorageKey,
  tileTitleWithAccount,
  writeSeatAccountId,
} from "./accountChoice";
import {
  publishSeatRoster,
  resetSeatRosterForTesting,
} from "./seatPresentation";
import type { RailProfile } from "./railLabel";

const ACCOUNTS = [
  { id: "codex_personal", label: "Codex Personal", provider: "codex" },
  { id: "codex_work_1", label: "Codex Work 1", provider: "codex" },
  { id: "claude_personal", label: "Claude Personal", provider: "claude" },
  { id: "claude_personal_2", label: "Claude Personal 2", provider: "claude" },
  { id: "claude_work", label: "Claude Work", provider: "claude" },
];

const PROFILES: RailProfile[] = [
  { id: "codex-planner", label: "Codex Planner", harness: "codex", model: "gpt-6" },
  { id: "codex-fast", label: "Codex Fast", harness: "codex", model: "gpt-6-mini" },
  { id: "codex", label: "Codex", harness: "codex", model: "gpt-6" },
  { id: "opencode", label: "OpenCode", harness: "opencode", model: "llama.cpp/qwen" },
  { id: "grok-a", label: "Grok A", harness: "grok", model: "grok-4.7" },
];

function fakeStorage() {
  const store = new Map<string, string>();
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
    store,
  };
}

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

  it("resolves the remembered account, else the *_personal default, else the first", () => {
    expect(resolveAccountId(ACCOUNTS, "claude", "claude_work")).toBe("claude_work");
    expect(resolveAccountId(ACCOUNTS, "claude", null)).toBe("claude_personal");
    expect(resolveAccountId(ACCOUNTS, "codex", "claude_work")).toBe("codex_personal");
    expect(resolveAccountId(ACCOUNTS.filter((a) => a.id === "claude_work"), "claude", "deleted")).toBe("claude_work");
    expect(resolveAccountId(ACCOUNTS, "grok", "claude_work")).toBeNull();
    // Store not loaded yet: the remembered id for this harness, else the default.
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
    // The seat's explicit pick beats the policy primary.
    expect(resolveAccountId(ACCOUNTS, "codex", "codex_personal", "codex_work_1")).toBe("codex_personal");
    // An explicit null primary means "no policy": house default.
    expect(resolveAccountId(ACCOUNTS, "codex", null, null)).toBe("codex_personal");
  });

  it("reads the policy primary from the cached roster when the argument is omitted", () => {
    resetSeatRosterForTesting();
    publishSeatRoster({
      workers: [],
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
    publishSeatRoster({
      workers: [],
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
    resetSeatRosterForTesting();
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
    expect(tileTitleWithAccount("claude", "w2", "Work")).toBe("claude · w2 · Work");
    expect(tileTitleWithAccount("grok", "w7", "")).toBe("grok · w7");
    expect(folderLeaf("C:\\Projects\\Meridian\\w2")).toBe("w2");
    expect(folderLeaf("C:/dev/Atlas/")).toBe("Atlas");
  });

  it("picks the harness's default worker profile: id equal to the harness, else the first worker one", () => {
    expect(defaultWorkerProfile(PROFILES, "codex")?.id).toBe("codex");
    expect(defaultWorkerProfile(PROFILES, "grok")?.id).toBe("grok-a");
    expect(defaultWorkerProfile(PROFILES, "opencode")?.id).toBe("opencode");
    expect(defaultWorkerProfile(PROFILES, "muse")).toBeNull();
    expect(defaultWorkerProfile(PROFILES, "")).toBeNull();
  });

  it("remembers the explicit seat choice in the seatChoice key, not the legacy key", () => {
    const storage = fakeStorage();
    expect(readSeatAccountId("C:\\Projects\\Meridian\\w2", storage)).toBeNull();
    writeSeatAccountId("C:\\Projects\\Meridian\\w2", "claude_work", storage);
    expect(readSeatAccountId("c:/projects/meridian/w2/", storage)).toBe("claude_work");
    expect(readSeatAccountChoice("C:\\Projects\\Meridian\\w2", storage)).toBe("claude_work");
    expect(readSeatAccountId("C:\\Projects\\Meridian", storage)).toBeNull();
    expect(readRememberedAccountId("C:\\Projects\\Meridian\\w2", "claude", storage)).toBe("claude_work");
    // A harness without accounts never inherits a remembered choice for the same folder.
    expect(readRememberedAccountId("C:\\Projects\\Meridian\\w2", "cmd", storage)).toBeNull();
    expect(readRememberedAccountId("C:\\Projects\\Meridian", "codex", storage)).toBeNull();
    expect([...storage.store.keys()]).toEqual([seatChoiceStorageKey("C:\\Projects\\Meridian\\w2")]);
    // A legacy launch-written key is not the seat's explicit choice...
    storage.store.set(seatAccountStorageKey("C:\\Projects\\Meridian\\w2"), "claude_personal");
    expect(readSeatAccountId("C:\\Projects\\Meridian\\w2", storage)).toBe("claude_work");
    expect(readSeatAccountChoice("C:\\Projects\\Meridian\\w2", storage)).toBe("claude_work");
    // ...but reattach/revive fall back to it when no explicit pick exists.
    writeSeatAccountId("C:\\Projects\\Meridian\\w2", null, storage);
    expect(readSeatAccountId("C:\\Projects\\Meridian\\w2", storage)).toBeNull();
    expect(readRememberedAccountId("C:\\Projects\\Meridian\\w2", "claude", storage)).toBe("claude_personal");
  });

  it("tolerates a storage that throws", () => {
    const broken = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => {},
    };
    expect(readSeatAccountId("C:\\x", broken)).toBeNull();
    expect(() => writeSeatAccountId("C:\\x", "claude_work", broken)).not.toThrow();
  });
});

describe("resolveAccountIdWithSource", () => {
  it("names the winning branch for every resolution path", () => {
    expect(resolveAccountIdWithSource(ACCOUNTS, "codex", "codex_work_1")).toEqual({ id: "codex_work_1", source: "seat-choice" });
    expect(resolveAccountIdWithSource(ACCOUNTS, "codex", null, "codex_work_1")).toEqual({ id: "codex_work_1", source: "account-policy" });
    expect(resolveAccountIdWithSource(ACCOUNTS, "claude", null)).toEqual({ id: "claude_personal", source: "harness-default" });
    expect(resolveAccountIdWithSource(ACCOUNTS.filter((a) => a.id === "claude_work"), "claude", "deleted")).toEqual({ id: "claude_work", source: "first-account" });
    expect(resolveAccountIdWithSource(ACCOUNTS, "grok", null)).toEqual({ id: null, source: null });
  });

  it("attributes unloaded-store resolutions as remembered or default", () => {
    expect(resolveAccountIdWithSource([], "codex", "codex_work_1")).toEqual({ id: "codex_work_1", source: "remembered-unloaded" });
    expect(resolveAccountIdWithSource(undefined, "claude", null)).toEqual({ id: "claude_personal", source: "default-unloaded" });
    expect(resolveAccountIdWithSource([], "codex", "claude_work")).toEqual({ id: "codex_personal", source: "default-unloaded" });
  });

  it("reads the roster policy primary with an account-policy source", () => {
    resetSeatRosterForTesting();
    try {
      publishSeatRoster({ workers: [], profiles: [], accounts: ACCOUNTS,
        accountPolicy: { enabled: true, policies: [{ provider: "codex", primary: "codex_work_1", fallbackOrder: [], automaticFallback: false }] } });
      expect(resolveAccountIdWithSource(ACCOUNTS, "codex", null)).toEqual({ id: "codex_work_1", source: "account-policy" });
    } finally {
      resetSeatRosterForTesting();
    }
  });
});
