import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import type { AccountCapped, AccountMeter, UsageRoster } from "../transport/usage";
import { accountChipModel, cappedDetailLine } from "./usageRoster";
import { AccountDetailRow, TileAccountChip } from "./UsageStrip";

const NOW = Date.parse("2026-09-09T12:00:00.000Z");
/** `now + REFUSAL_DEFAULT_MS`: the roster's standing horizon, invented by it. */
const INVENTED = "2026-09-09T13:00:00.000Z";
/** A real future instant the provider itself wrote. */
const PROVIDER_FUTURE = "2026-09-09T14:00:00.000Z";
/** A real instant the provider wrote that has already lapsed. */
const PROVIDER_LAPSED = "2026-09-09T11:30:00.000Z";

const GROK_402 =
  "API error (status 402 Payment Required): Grok Build usage balance exhausted";

function meter(capped: AccountCapped): AccountMeter {
  return {
    accountId: "claude_work",
    provider: "claude",
    label: "Claude Work",
    status: "ok",
    weekly: { pct: 5, resetAt: "2026-09-09T21:40:00.000Z" },
    fiveHour: { pct: 8, resetAt: "2026-09-09T16:00:00.000Z" },
    credits: null,
    note: null,
    source: "refusal",
    capped,
  };
}

function rosterFor(account: AccountMeter): UsageRoster {
  return {
    at: "2026-09-09T12:00:00.000Z",
    refreshedAt: "2026-09-09T12:00:00.000Z",
    accounts: [account],
    profiles: [
      { profileId: "grok-default", accountId: account.accountId, nearCap: true, reason: "capped" },
    ],
  };
}

/** The rendered account chip, exactly as the tile mounts it. */
function renderChip(account: AccountMeter): string {
  return renderToStaticMarkup(
    <TileAccountChip profileId="grok-default" roster={rosterFor(account)} now={NOW} />,
  );
}

/** The rendered expanded-strip row for the same account. */
function renderDetailRow(account: AccountMeter): string {
  return renderToStaticMarkup(
    <AccountDetailRow chip={accountChipModel(account, rosterFor(account).profiles, NOW)} />,
  );
}

describe("account chip cap provenance (86akhd82x)", () => {
  it("never presents the roster's invented horizon as the provider's cap expiry", () => {
    // The defect: `until` here is `now + 60m`, manufactured by the roster
    // because the refusal text named no instant. Saying "capped until <that>"
    // tells the maintainer the provider promised a reset it never mentioned.
    const account = meter({
      until: INVENTED,
      reason: GROK_402,
      untilFromProvider: false,
      resetAt: null,
      statedReset: null,
    });

    const chip = renderChip(account);
    const row = renderDetailRow(account);

    expect(chip).not.toContain(`capped until ${INVENTED}`);
    expect(row).not.toContain(`capped until ${INVENTED}`);
    // The reset is named unknown, and the horizon is still visible — labelled
    // as the roster's own hold, not as the provider's word.
    expect(chip).toContain("provider gave no reset time");
    expect(chip).toContain(`held until ${INVENTED}`);
    expect(row).toContain("provider gave no reset time");
    expect(row).toContain(`held until ${INVENTED}`);
  });

  it("still shows a real provider instant as the cap expiry", () => {
    // `parseRefusalUntil` matched a future instant in the refusal text, so
    // `until` IS the provider's word and reads as the expiry, with no second
    // horizon clause to explain because there is no divergence.
    const account = meter({
      until: PROVIDER_FUTURE,
      reason: `${GROK_402}; retry at ${PROVIDER_FUTURE}`,
      untilFromProvider: true,
      resetAt: null,
      statedReset: null,
    });

    const chip = renderChip(account);
    const row = renderDetailRow(account);

    expect(chip).toContain(`capped until ${PROVIDER_FUTURE} (provider reset)`);
    expect(row).toContain(`capped until ${PROVIDER_FUTURE} (provider reset)`);
    expect(chip).not.toContain("held until");
    expect(chip).not.toContain("no reset time");
  });

  it("shows a classifier resetAt that arrives without untilFromProvider", () => {
    // The two provenance signals are independent: a `usage_limit_exceeded`
    // refusal can carry a parseable `resetAt` while `until` is the roster's.
    const account = meter({
      until: INVENTED,
      reason: "usage_limit_exceeded",
      untilFromProvider: false,
      resetAt: PROVIDER_FUTURE,
      statedReset: null,
    });

    expect(renderChip(account)).toContain(
      `capped · provider reset ${PROVIDER_FUTURE} · held until ${INVENTED}`,
    );
  });

  it("keeps a LAPSED provider instant apart from the live horizon", () => {
    // The divergence that FAILed the parent card's review: the classifier
    // reads an ISO with no future check, so `resetAt` can already be past
    // while the hold runs to the standing default. Announcing only the lapsed
    // instant would read as "the cap is already over".
    const account = meter({
      until: INVENTED,
      reason: "usage_limit_exceeded: try again at 2026-09-09T11:30:00.000Z",
      untilFromProvider: false,
      resetAt: PROVIDER_LAPSED,
      statedReset: null,
    });

    const chip = renderChip(account);
    const row = renderDetailRow(account);

    // The lapsed instant is named as the PROVIDER's reset, never as the expiry.
    expect(chip).not.toContain(`capped until ${PROVIDER_LAPSED}`);
    expect(chip).toContain(`provider reset ${PROVIDER_LAPSED}`);
    // ...and the horizon that is actually still in force stays visible.
    expect(chip).toContain(`held until ${INVENTED}`);
    expect(row).toContain(`provider reset ${PROVIDER_LAPSED}`);
    expect(row).toContain(`held until ${INVENTED}`);
  });

  it("quotes the provider's wording when that is all it gave", () => {
    const account = meter({
      until: INVENTED,
      reason: "usage_limit_exceeded",
      untilFromProvider: false,
      resetAt: null,
      statedReset: "Sep 13th, 2026 2:51 AM",
    });

    const chip = renderChip(account);

    expect(chip).not.toContain(`capped until ${INVENTED}`);
    // Quoted, because a wording is not an instant — and the horizon beside it.
    expect(chip).toContain("provider said &quot;Sep 13th, 2026 2:51 AM&quot;");
    expect(chip).toContain(`held until ${INVENTED}`);
  });

  it("derives nothing itself: identical fields render identically at any clock", () => {
    // The UI must read provenance, never infer it. Two renders of the same
    // `capped` six hours apart — one where `until` is ahead of the clock, one
    // where it has lapsed — must produce the same line, because nothing about
    // what the provider said changed.
    const capped: AccountCapped = {
      until: INVENTED,
      reason: GROK_402,
      untilFromProvider: false,
      resetAt: null,
      statedReset: null,
    };
    const early = accountChipModel(meter(capped), [], NOW);
    const late = accountChipModel(meter(capped), [], NOW + 6 * 60 * 60_000);
    expect(late.cappedDetail).toBe(early.cappedDetail);
    // And the same instant carried as the provider's word reads differently —
    // proof the flag, not the timestamp, is what is being read.
    expect(cappedDetailLine({ ...capped, untilFromProvider: true })).not.toBe(
      cappedDetailLine(capped),
    );
  });

  it("treats a legacy capped record with no provenance as not the provider's word", () => {
    // A roster served by an older Bridge omits the fields entirely. Absent
    // provenance is not provider-derived — the same rule the Bridge applies to
    // a legacy refusal record.
    const legacy = { until: INVENTED, reason: GROK_402 } as AccountCapped;
    expect(cappedDetailLine(legacy)).toBe(
      `capped · provider gave no reset time · held until ${INVENTED}`,
    );
    expect(renderChip(meter(legacy))).not.toContain(`capped until ${INVENTED}`);
  });

  it("keeps the capped state, reason and missing-window reporting intact", () => {
    // Must-not-regress: the cap line is an ADDITION. Tone, state word, reason
    // and the absent-window rule all still say what they said.
    const account = meter({
      until: INVENTED,
      reason: GROK_402,
      untilFromProvider: false,
      resetAt: null,
      statedReset: null,
    });
    const model = accountChipModel(account, rosterFor(account).profiles, NOW);
    expect(model.state).toBe("capped");
    expect(model.tone).toBe("capped");
    expect(model.reason).toBe(GROK_402);
    expect(model.summary).toBe("Claude Work · capped · weekly 5%");

    const blind = accountChipModel(
      { ...account, fiveHour: null },
      rosterFor(account).profiles,
      NOW,
    );
    // A window nobody reported is still unknown, never 0% and never a skip —
    // and `capped` still wins the state word ahead of it.
    expect(blind.missingWindows).toEqual(["fiveHour"]);
    expect(blind.state).toBe("capped");

    const uncapped = accountChipModel({ ...account, capped: null }, [], NOW);
    expect(uncapped.cappedDetail).toBeNull();
    expect(renderDetailRow({ ...account, capped: null })).not.toContain("mc-usage-detail-capped");
  });
});
