import type { AccountMeter, ProfileQuota, UsageRoster } from "../transport/usage";

function meter(
  partial: Partial<AccountMeter> & Pick<AccountMeter, "accountId" | "provider" | "label">,
): AccountMeter {
  return {
    status: "ok",
    weekly: { pct: 10, resetAt: "2026-09-09T21:10:00.000Z" },
    fiveHour: null,
    credits: null,
    note: null,
    source: "fetched",
    capped: null,
    ...partial,
  };
}

/** Five section-3 accounts, shuffled across providers; policy order within each provider. */
export function section3Fixture(): UsageRoster {
  return {
    at: "2026-09-09T19:00:00.000Z",
    refreshedAt: "2026-09-09T19:00:00.000Z",
    accounts: [
      meter({
        accountId: "codex_personal",
        provider: "codex",
        label: "Codex Personal",
        status: "unknown",
        weekly: null,
        source: "none",
      }),
      meter({
        accountId: "claude_personal",
        provider: "claude",
        label: "Claude Personal",
        weekly: { pct: 12, resetAt: "2026-09-09T21:10:00.000Z" },
        fiveHour: { pct: 8, resetAt: "2026-09-09T20:05:00.000Z" },
      }),
      meter({
        accountId: "claude_personal_2",
        provider: "claude",
        label: "Claude P2",
        status: "stale",
        weekly: { pct: 40, resetAt: "2026-09-09T22:00:00.000Z" },
        note: "fetch timed out",
      }),
      meter({
        accountId: "codex_work_1",
        provider: "codex",
        label: "Codex Work",
        weekly: { pct: 91, resetAt: "2026-09-10T01:00:00.000Z" },
      }),
      meter({
        accountId: "claude_work",
        provider: "claude",
        label: "Claude Work",
        weekly: { pct: 5, resetAt: "2026-09-09T21:40:00.000Z" },
        capped: { until: "2026-09-09T20:00:00.000Z", reason: "402 usage balance exhausted" },
      }),
    ],
    profiles: [
      { profileId: "claude", accountId: "claude_personal", nearCap: false, reason: null },
      { profileId: "claude-2", accountId: "claude_personal_2", nearCap: false, reason: null },
      { profileId: "codex", accountId: "codex_work_1", nearCap: true, reason: "weekly 91%" },
      { profileId: "opencode-local", accountId: null, nearCap: false, reason: null },
      { profileId: "grok", accountId: "claude_work", nearCap: false, reason: "capped" },
    ] satisfies ProfileQuota[],
  };
}
