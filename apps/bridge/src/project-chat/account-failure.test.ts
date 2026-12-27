import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ChatBackendError } from "./acp.js";
import {
  NO_ACCOUNT_LEFT, accountFailureOfError, classifyAccountFailure, classifyAccountReply, isAccountFailureText, parseAccountResetTime,
} from "./account-failure.js";
import { carryClaudeSession } from "./session-carry.js";

const NOW = new Date("2026-12-07T10:00:00.000Z");
const REFUSED = "Claude Code can't use your Claude subscription, usually because your plan has ended or a payment is past due · Pay or renew in your account settings (if you just paid, try again shortly)";

describe("classifyAccountFailure", () => {
  it("reads the CLI's structured error before its sentence", () => {
    // What the real Claude CLI answers for a lapsed subscription.
    expect(classifyAccountFailure(REFUSED, { status: 403, code: "oauth_not_allowed_for_organization", type: "permission_error" }, NOW))
      .toMatchObject({ kind: "payment", resetAt: null });
    expect(classifyAccountFailure("Something went wrong", { code: "oauth_org_not_allowed" })?.kind).toBe("payment");
    expect(classifyAccountFailure("Request failed", { status: 402 })?.kind).toBe("payment");
    expect(classifyAccountFailure("Request failed", { type: "billing_error" })?.kind).toBe("payment");
    expect(classifyAccountFailure("Request failed", { status: 401, type: "authentication_error" })?.kind).toBe("signed_out");
    // Codex names its own.
    expect(classifyAccountFailure("stopped", { code: "usageLimitExceeded" })?.kind).toBe("usage_limit");
    expect(classifyAccountFailure("stopped", { code: "unauthorized" })?.kind).toBe("signed_out");
  });

  it.each([
    [REFUSED, "payment"],
    ["Your subscription has expired.", "payment"],
    ["Your credit balance is too low to access the API.", "payment"],
    ["You exceeded your current quota, please check your plan and billing details.", "payment"],
    ["You've hit your Fable limit · resets Dec 19, 1pm (UTC).", "usage_limit"],
    ["You have hit your usage limit.", "usage_limit"],
    ["You've reached your weekly limit.", "usage_limit"],
    ["You've hit your usage limit. Try again in 3 hours 12 minutes.", "usage_limit"],
    ["Claude usage limit reached|1796641200", "usage_limit"],
    ["Credit limit exceeded", "usage_limit"],
    ["Invalid API key · Please run /login", "signed_out"],
    ["OAuth token has expired. Please run /login", "signed_out"],
    ["Your refresh token was already used. Please log out and sign in again.", "signed_out"],
    ["Not logged in", "signed_out"],
  ] as const)("recognises %j as %s", (said, kind) => {
    expect(classifyAccountFailure(said, undefined, NOW)?.kind).toBe(kind);
  });

  it.each([
    ["API Error: 529 Overloaded", { status: 529, type: "overloaded_error" }],
    ["API Error: 500 Internal server error", { status: 500, type: "api_error" }],
    ["The server is overloaded, usage limit checks are unavailable", { status: 503 }],
    ["503 Service Unavailable: payment required check failed", undefined],
    ["502 Bad Gateway while checking not logged in state", undefined],
    ["stream disconnected", { code: "responseStreamDisconnected" }],
    ["HTTP 429 Too Many Requests", undefined],
    ["Transient rate limit error", undefined],
    ["Disk quota exceeded", undefined],
    ["fetch failed: ECONNRESET", undefined],
    ["spawn claude ENOENT", undefined],
    ["I can't help with that request.", undefined],
    ["Model not supported", undefined],
    ["Random syntax error in file", undefined],
    ["", undefined],
  ] as const)("does not take %j for an account failure", (said, detail) => {
    expect(classifyAccountFailure(said, detail, NOW)).toBeNull();
  });

  it("reads the reset time only where one is stated", () => {
    expect(parseAccountResetTime("You've hit your Fable limit · resets Dec 19, 1pm (UTC).", NOW)).toBe("2026-12-19T13:00:00.000Z");
    expect(parseAccountResetTime("limit reached, resets 3:30pm (UTC)", NOW)).toBe("2026-12-07T15:30:00.000Z");
    // A time already past today is tomorrow's; a date already past this year is next year's.
    expect(parseAccountResetTime("resets 9am (UTC)", NOW)).toBe("2026-12-08T09:00:00.000Z");
    expect(parseAccountResetTime("resets Jan 2, 9am (UTC)", NOW)).toBe("2027-01-02T09:00:00.000Z");
    expect(parseAccountResetTime("Try again in 3 hours 12 minutes.", NOW)).toBe("2026-12-07T13:12:00.000Z");
    expect(parseAccountResetTime("Claude usage limit reached|1796641200", NOW)).toBe(new Date(1796641200 * 1000).toISOString());
    expect(parseAccountResetTime("You have hit your usage limit.", NOW)).toBeNull();
    expect(classifyAccountFailure(REFUSED, undefined, NOW)?.resetAt).toBeNull();
  });

  it("reads a driver's error, with what the CLI classified", () => {
    expect(accountFailureOfError(new ChatBackendError(REFUSED, { status: 403, code: "oauth_not_allowed_for_organization" }))?.kind).toBe("payment");
    expect(accountFailureOfError(new ChatBackendError("API Error: 529 Overloaded", { status: 529 }))).toBeNull();
    expect(accountFailureOfError(new Error(REFUSED))).toBeNull();
  });

  it("knows its own message that no account was left", () => {
    expect(isAccountFailureText(`${NO_ACCOUNT_LEFT} Personal reached its usage limit.`)).toBe(true);
    expect(isAccountFailureText(REFUSED)).toBe(true);
    expect(isAccountFailureText("The reviewer stopped before finishing the review.")).toBe(false);
    expect(isAccountFailureText(null)).toBe(false);
  });
});

describe("classifyAccountReply", () => {
  it("takes a turn whose only reply is the CLI's account sentence", () => {
    expect(classifyAccountReply(["You've hit your Fable limit · resets Dec 19, 1pm (UTC)."], NOW))
      .toMatchObject({ kind: "usage_limit", resetAt: "2026-12-19T13:00:00.000Z" });
    expect(classifyAccountReply([REFUSED])?.kind).toBe("payment");
    expect(classifyAccountReply(["Invalid API key · Please run /login"])?.kind).toBe("signed_out");
    expect(classifyAccountReply([{ text: "Please run /login to sign in again.", synthetic: true }], { requireSynthetic: true, now: NOW })?.kind).toBe("signed_out");
  });

  it("never takes a model's reply that only talks about limits, billing or logins", () => {
    for (const reply of [
      "Please run /login to sign in again.",
      "Here is how the billing page works: when a subscription has expired, the user sees a payment required banner.",
      "I added a check so that when you've hit your usage limit the app shows the reset time.",
      "The test asserts the message \"You've hit your Fable limit\" is rendered.",
      "To fix the 401, please run /login in the terminal and try again.",
      "Usage limits: the daily limit resets at 1pm. Payment is past due after 30 days.",
      `You've hit your Fable limit. ${"That sentence is what the fixture prints, and the rest of this reply explains the change at length. ".repeat(8)}`,
    ]) {
      expect(classifyAccountReply([reply]), reply).toBeNull();
    }
    // When the CLI marks its own error frames as synthetic (Claude), an unmarked reply never triggers rollover.
    expect(classifyAccountReply([{ text: "Usage limit reached." }], { requireSynthetic: true, now: NOW })).toBeNull();
    expect(classifyAccountReply([{ text: "Credit balance is too low." }], { requireSynthetic: true, now: NOW })).toBeNull();
    expect(classifyAccountReply([{ text: "Please run /login to sign in again." }], { requireSynthetic: true, now: NOW })).toBeNull();
    // Nor when the turn said anything else as well: work was done, and this is part of a reply.
    expect(classifyAccountReply(["I edited the file.", "You've hit your Fable limit · resets 1pm."])).toBeNull();
    expect(classifyAccountReply([])).toBeNull();
  });
});

describe("carryClaudeSession", () => {
  const dirs: string[] = [];
  afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
  const homes = () => {
    const root = mkdtempSync(join(tmpdir(), "meridian-carry-"));
    dirs.push(root);
    const from = join(root, "from");
    const to = join(root, "to");
    mkdirSync(join(from, "projects", "C--work-demo"), { recursive: true });
    mkdirSync(to);
    return { from, to };
  };

  it("copies the session and what its subagents wrote to the other home, leaving the first as it was", () => {
    const { from, to } = homes();
    writeFileSync(join(from, "projects", "C--work-demo", "session-0001.jsonl"), "{\"type\":\"user\"}\n");
    mkdirSync(join(from, "projects", "C--work-demo", "session-0001", "subagents"), { recursive: true });
    writeFileSync(join(from, "projects", "C--work-demo", "session-0001", "subagents", "a.jsonl"), "{}\n");
    expect(carryClaudeSession("session-0001", from, to, "C:\\work\\demo")).toBe(true);
    expect(readFileSync(join(to, "projects", "C--work-demo", "session-0001.jsonl"), "utf8")).toBe("{\"type\":\"user\"}\n");
    expect(readFileSync(join(to, "projects", "C--work-demo", "session-0001", "subagents", "a.jsonl"), "utf8")).toBe("{}\n");
    expect(readFileSync(join(from, "projects", "C--work-demo", "session-0001.jsonl"), "utf8")).toBe("{\"type\":\"user\"}\n");
  });

  it("carries nothing when there is no session file, or the id is not a session's", () => {
    const { from, to } = homes();
    expect(carryClaudeSession("session-0002", from, to, "C:\\work\\demo")).toBe(false);
    writeFileSync(join(from, "projects", "C--work-demo", "session-0001.jsonl"), "{}\n");
    expect(carryClaudeSession("..\\session-0001", from, to, "C:\\work\\demo")).toBe(false);
    expect(carryClaudeSession("session-0001", from, from, "C:\\work\\demo")).toBe(false);
  });
});
