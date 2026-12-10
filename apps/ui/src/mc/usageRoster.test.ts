import { describe, expect, it } from "vitest";
import type { AccountMeter } from "../transport/usage";
import {
  accountChipModel,
  accountDisplayName,
  accountState,
  formatResetIn,
  formatResetShort,
  sortAccounts,
  stateLabel,
  stateMark,
  tileAccountForProfile,
  type AccountState,
} from "./usageRoster";
import { section3Fixture } from "./usageRoster.fixture";

const NOW = Date.parse("2026-09-09T19:00:00.000Z");
/** NOW + 153h 54m — the real captured value this slice had to make readable. */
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

describe("sortAccounts", () => {
  it("orders by provider then original (policy) order", () => {
    const sorted = sortAccounts(section3Fixture().accounts);
    expect(sorted.map((row) => row.accountId)).toEqual([
      "claude_personal",
      "claude_personal_2",
      "claude_work",
      "codex_personal",
      "codex_work_1",
    ]);
  });
});

describe("reset formatting", () => {
  it("formatResetIn keeps the exact value, hours never rolling into days", () => {
    expect(formatResetIn("2026-09-09T21:10:00.000Z", NOW)).toBe("2h 10m");
    expect(formatResetIn("2026-09-09T19:40:00.000Z", NOW)).toBe("40m");
    expect(formatResetIn(LONG_RESET, NOW)).toBe("153h 54m");
  });

  it("formatResetShort is what a human reads: 153h 54m becomes 6d 9h", () => {
    expect(formatResetShort(LONG_RESET, NOW)).toBe("6d 9h");
    expect(formatResetShort("2026-09-10T19:00:00.000Z", NOW)).toBe("1d 0h");
    expect(formatResetShort("2026-09-09T21:10:00.000Z", NOW)).toBe("2h 10m");
    expect(formatResetShort("2026-09-09T19:40:00.000Z", NOW)).toBe("40m");
  });

  it("both formatters refuse to invent a value from an unparseable reset", () => {
    expect(formatResetIn("not-a-date", NOW)).toBe("—");
    expect(formatResetShort("not-a-date", NOW)).toBe("—");
  });
});

describe("accountState", () => {
  const cases: ReadonlyArray<[string, AccountMeter, AccountState]> = [
    [
      "ok",
      meter({
        accountId: "a",
        provider: "claude",
        label: "A",
        weekly: { pct: 10, resetAt: LONG_RESET },
        fiveHour: { pct: 4, resetAt: LONG_RESET },
      }),
      "ok",
    ],
    [
      "ok status with a window the roster never supplied",
      meter({ accountId: "a2", provider: "claude", label: "A2", weekly: { pct: 10, resetAt: LONG_RESET } }),
      "unknown",
    ],
    ["near at 90% weekly", meter({ accountId: "b", provider: "claude", label: "B", weekly: { pct: 90, resetAt: LONG_RESET } }), "near"],
    ["stale", meter({ accountId: "c", provider: "claude", label: "C", status: "stale" }), "stale"],
    ["error", meter({ accountId: "d", provider: "claude", label: "D", status: "error" }), "error"],
    ["needs_login", meter({ accountId: "e", provider: "claude", label: "E", status: "needs_login" }), "login"],
    ["unknown", meter({ accountId: "f", provider: "claude", label: "F", status: "unknown" }), "unknown"],
    [
      "capped",
      meter({
        accountId: "g",
        provider: "claude",
        label: "G",
        capped: { until: LONG_RESET, reason: "402 usage balance exhausted" },
      }),
      "capped",
    ],
  ];

  for (const [name, account, expected] of cases) {
    it(`maps ${name} to ${expected}`, () => {
      expect(accountState(account)).toBe(expected);
    });
  }

  it("keeps stale, error and login apart rather than collapsing them", () => {
    const distinct = new Set(["stale", "error", "login"] as AccountState[]);
    expect(new Set([...distinct].map(stateLabel)).size).toBe(3);
    expect(new Set([...distinct].map(stateMark)).size).toBe(3);
  });

  it("every state has its own mark and its own word", () => {
    const all: AccountState[] = ["ok", "near", "capped", "stale", "error", "login", "unknown"];
    expect(new Set(all.map(stateMark)).size).toBe(all.length);
    expect(new Set(all.map(stateLabel)).size).toBe(all.length);
    for (const state of all) expect(stateLabel(state).length).toBeGreaterThan(0);
  });

  it("a window the roster never supplied makes the account unknown, not ok", () => {
    // Card 86akhahrr / 86akhbt2h: status ok, weekly 30, fiveHour null while the
    // provider refused every turn. A window nobody reported is not headroom.
    expect(
      accountState(
        meter({
          accountId: "codex_missing",
          provider: "codex",
          label: "Missing",
          weekly: { pct: 30, resetAt: LONG_RESET },
        }),
      ),
    ).toBe("unknown");
    expect(
      accountState(
        meter({
          accountId: "codex_missing_weekly",
          provider: "codex",
          label: "MissingWeekly",
          fiveHour: { pct: 30, resetAt: LONG_RESET },
        }),
      ),
    ).toBe("unknown");
  });

  it("both windows reported keeps the account ok", () => {
    expect(
      accountState(
        meter({
          accountId: "codex_full",
          provider: "codex",
          label: "Full",
          weekly: { pct: 30, resetAt: LONG_RESET },
          fiveHour: { pct: 8, resetAt: LONG_RESET },
        }),
      ),
    ).toBe("ok");
  });

  it("every stronger state still outranks a missing window", () => {
    const base = { weekly: { pct: 30, resetAt: LONG_RESET }, fiveHour: null } as const;
    const stronger: ReadonlyArray<[Partial<AccountMeter>, AccountState]> = [
      [{ capped: { until: LONG_RESET, reason: "402 usage balance exhausted" } }, "capped"],
      [{ weekly: { pct: 91, resetAt: LONG_RESET } }, "near"],
      [{ status: "error" }, "error"],
      [{ status: "needs_login" }, "login"],
      [{ status: "stale" }, "stale"],
      [{ status: "unknown" }, "unknown"],
    ];
    for (const [overrides, expected] of stronger) {
      const account = meter({
        accountId: "m",
        provider: "codex",
        label: "M",
        ...base,
        ...overrides,
      });
      expect(accountState(account)).toBe(expected);
    }
    // near by profile flag also outranks it
    expect(
      accountState(meter({ accountId: "m", provider: "codex", label: "M", ...base }), [
        { profileId: "p", accountId: "m", nearCap: true, reason: "weekly 91%" },
      ]),
    ).toBe("near");
  });

  it("a profile flagged nearCap pulls its account to near", () => {
    const roster = section3Fixture();
    const account = roster.accounts.find((row) => row.accountId === "codex_work_1")!;
    expect(accountState({ ...account, weekly: { pct: 12, resetAt: LONG_RESET } }, roster.profiles)).toBe(
      "near",
    );
  });
});

describe("accountChipModel", () => {
  const roster = section3Fixture();

  it("ok chip is one compact line: name, the window it summarises, the number — no mark glyph", () => {
    const account = roster.accounts.find((row) => row.accountId === "claude_personal")!;
    const chip = accountChipModel(account, roster.profiles, NOW);
    expect(chip.state).toBe("ok");
    expect(chip.tone).toBe("ok");
    expect(chip.summary).toBe("Claude Personal · weekly 12%");
    expect(chip.weekly.present).toBe(true);
    expect(chip.fiveHour.present).toBe(true);
    expect(chip.fiveHour.detail).toBe(
      "5h · 8% · resets in 1h 5m (exact 1h 5m, 2026-09-09T20:05:00.000Z)",
    );
  });

  it("routine display is human-readable and the detail keeps the exact value", () => {
    const chip = accountChipModel(
      meter({
        accountId: "codex_long",
        provider: "codex",
        label: "Long",
        weekly: { pct: 30, resetAt: LONG_RESET },
      }),
      [],
      NOW,
    );
    expect(chip.weekly.resetText).toBe("6d 9h");
    expect(chip.weekly.exactText).toBe("153h 54m");
    expect(chip.weekly.resetAt).toBe(LONG_RESET);
    expect(chip.weekly.detail).toBe(
      `weekly · 30% · resets in 6d 9h (exact 153h 54m, ${LONG_RESET})`,
    );
    expect(chip.ariaLabel).toContain("153h 54m");
    expect(chip.ariaLabel).toContain(LONG_RESET);
  });

  it("names near cap, capped, stale, error and login in words as well as tone", () => {
    const near = accountChipModel(
      roster.accounts.find((row) => row.accountId === "codex_work_1")!,
      roster.profiles,
      NOW,
    );
    expect(near.summary).toBe("Codex Work · near cap · weekly 91%");

    const capped = accountChipModel(
      roster.accounts.find((row) => row.accountId === "claude_work")!,
      roster.profiles,
      NOW,
    );
    expect(capped.summary).toBe("Claude Work · capped · weekly 5%");
    expect(capped.reason).toBe("402 usage balance exhausted");
    expect(capped.title).toBe("Claude Work · capped · 402 usage balance exhausted");

    const stale = accountChipModel(
      roster.accounts.find((row) => row.accountId === "claude_personal_2")!,
      roster.profiles,
      NOW,
    );
    expect(stale.summary).toBe("Claude P2 · stale · weekly 40%");
    expect(stale.title).toBe("Claude P2 · stale · fetch timed out");

    const error = accountChipModel(
      meter({ accountId: "x", provider: "claude", label: "Err", status: "error", note: "provider 500" }),
      [],
      NOW,
    );
    expect(error.summary).toBe("Claude Err · error · weekly not reported");

    const login = accountChipModel(
      meter({ accountId: "y", provider: "codex", label: "Login", status: "needs_login" }),
      [],
      NOW,
    );
    expect(login.summary).toBe("Codex Login · login required · weekly not reported");
  });

  it("unknown reads unknown — never healthy, never zero", () => {
    const chip = accountChipModel(
      roster.accounts.find((row) => row.accountId === "codex_personal")!,
      roster.profiles,
      NOW,
    );
    expect(chip.state).toBe("unknown");
    expect(chip.summary).toBe("Codex Personal · unknown");
    expect(chip.summary).not.toContain("0%");
    expect(chip.summary).not.toContain("✓");
    expect(chip.weekly.present).toBe(false);
    expect(chip.weekly.pctText).toBe("not reported");
    expect(chip.fiveHour.present).toBe(false);
    expect(chip.detailLines.join(". ")).toContain(
      "the roster has no usage data for this account",
    );
  });

  it("unknown never quotes a percentage even if a stale window survived on the record", () => {
    const chip = accountChipModel(
      meter({
        accountId: "z",
        provider: "codex",
        label: "Blind",
        status: "unknown",
        weekly: { pct: 0, resetAt: LONG_RESET },
      }),
      [],
      NOW,
    );
    expect(chip.summary).toBe("Codex Blind · unknown");
    expect(chip.summary).not.toContain("0%");
  });

  it("a weekly-only account shows the five-hour window absent, not at zero", () => {
    // Card 86akhbt2h: GET /usage reported status ok, weekly 30%, fiveHour empty
    // while the provider was refusing every turn. Absent must read absent.
    const chip = accountChipModel(
      meter({
        accountId: "codex_weekly_only",
        provider: "codex",
        label: "Weekly Only",
        weekly: { pct: 30, resetAt: LONG_RESET },
        fiveHour: null,
      }),
      [],
      NOW,
    );
    // The primary says so too: a window nobody reported is not headroom.
    expect(chip.state).toBe("unknown");
    expect(chip.tone).toBe("unknown");
    expect(chip.summary).toBe("Codex Weekly Only · unknown · weekly 30%");
    expect(chip.summary).not.toContain("✓");
    expect(chip.blindNote).toBe("the roster did not report the 5h window");
    expect(chip.weekly.present).toBe(true);
    expect(chip.fiveHour.present).toBe(false);
    expect(chip.fiveHour.pctText).toBe("not reported");
    expect(chip.fiveHour.detail).toBe("5h · not reported");
    expect(chip.fiveHour.detail).not.toContain("0%");
    expect(chip.fiveHour.resetText).toBeNull();
    expect(chip.fiveHour.resetAt).toBeNull();
  });

  it("an account with no windows at all reads unknown, not ok, and shows no number", () => {
    const chip = accountChipModel(
      meter({ accountId: "bare", provider: "grok", label: "Bare" }),
      [],
      NOW,
    );
    expect(chip.state).toBe("unknown");
    expect(chip.summary).toBe("Grok Bare · unknown · weekly not reported");
    expect(chip.summary).not.toContain("0%");
    expect(chip.blindNote).toBe("the roster did not report the weekly or 5h windows");
  });

  it("every chip has an aria-label carrying both windows", () => {
    for (const account of roster.accounts) {
      const chip = accountChipModel(account, roster.profiles, NOW);
      expect(chip.ariaLabel.length).toBeGreaterThan(0);
      expect(chip.ariaLabel).toContain("weekly ·");
      expect(chip.ariaLabel).toContain("5h ·");
    }
  });
});

describe("tileAccountForProfile", () => {
  const roster = section3Fixture();

  it("returns the same model the strip renders, for a metered profile", () => {
    const chip = tileAccountForProfile(roster, "claude", NOW)!;
    const account = roster.accounts.find((row) => row.accountId === "claude_personal")!;
    const strip = accountChipModel(account, roster.profiles, NOW);
    expect(chip.accountId).toBe("claude_personal");
    expect(chip).toEqual(strip);
  });

  it("returns null for a local profile with no account", () => {
    expect(tileAccountForProfile(roster, "opencode-local", NOW)).toBeNull();
  });
});

describe("accountDisplayName", () => {
  it("prefixes the provider when the Bridge label is only the account name", () => {
    expect(accountDisplayName({ provider: "claude", label: "Personal" })).toBe("Claude Personal");
    expect(accountDisplayName({ provider: "codex", label: "Personal" })).toBe("Codex Personal");
    expect(accountDisplayName({ provider: "claude", label: "Work" })).toBe("Claude Work");
  });

  it("leaves a label alone when it already names the provider", () => {
    expect(accountDisplayName({ provider: "codex", label: "Codex Work 1" })).toBe("Codex Work 1");
    expect(accountDisplayName({ provider: "claude", label: "Claude Personal" })).toBe("Claude Personal");
  });

  it("chip summary and title carry the provider for a bare label", () => {
    const roster = section3Fixture();
    const base = roster.accounts.find((a) => a.accountId === "claude_personal")!;
    const account = { ...base, label: "Personal" };
    const chip = accountChipModel(account, roster.profiles, NOW);
    expect(chip.summary.startsWith("Claude Personal · ")).toBe(true);
    expect(chip.title).toBe("Claude Personal · ok");
    expect(chip.accountName).toBe("Claude Personal");
  });
});
