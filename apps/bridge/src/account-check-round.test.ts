/**
 * A round of sign-in checks runs side by side, is shared by callers that arrive together, and leaves a
 * check that has just failed alone for a short hold. These tests hold that round to what the round that
 * checked the accounts in turn did: `refreshInTurn` below is that earlier round, kept here as the reference.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AccountApi } from "./account-api.js";
import { launchAccountId } from "./account-auth.js";
import {
  boundedLaunchRetry,
  checkAccount,
  FAILED_CHECK_HOLD_MS,
  probeAccountIdentity,
  refreshAccountIdentities,
  shareInFlight,
  verifyAccount,
  type AccountIdentityProbe,
  type ProbeAccountIdentityInput,
} from "./account-enrollment.js";
import { AccountStore } from "./account-store.js";
import { accountHeld, type AccountHealthRecord, type AccountId, type AccountManager } from "./account-types.js";

const NOW = new Date("2026-09-08T12:10:00.000Z");
const STALE_AFTER_MS = 5 * 60_000;
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const IDS = ["claude_personal", "claude_personal_2", "claude_work", "claude_work_2", "codex_personal", "codex_work_1"] as const;
type Probe = (input: ProbeAccountIdentityInput) => Promise<AccountIdentityProbe>;
const READY: AccountIdentityProbe = { state: "ready", identityVerified: true };
const SIGNED_OUT: AccountIdentityProbe = { state: "login_required", identityVerified: false };
const NO_ANSWER: AccountIdentityProbe = { state: "temporary_failure", identityVerified: false };

const folders: string[] = [];
afterEach(async () => {
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

/** A real account store on disk with the six accounts, automatic fallback on, and the given health. */
async function storeWith(health: Partial<Record<AccountId, Partial<AccountHealthRecord>>> = {}): Promise<{ store: AccountStore; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), "meridian-check-round-"));
  folders.push(dir);
  await mkdir(join(dir, "accounts"));
  await writeFile(join(dir, "accounts", "policy.json"), JSON.stringify({
    schemaVersion: 2, revision: 1,
    accounts: IDS.map((id, i) => ({ id, provider: id.startsWith("claude") ? "claude" : "codex", label: `Invented ${i + 1}` })),
    policies: [
      { provider: "codex", primary: "codex_personal", fallbackOrder: ["codex_work_1"], automaticFallback: true },
      { provider: "claude", primary: "claude_personal", fallbackOrder: ["claude_personal_2", "claude_work", "claude_work_2"], automaticFallback: true },
    ],
  }));
  const store = new AccountStore(dir);
  for (const [id, update] of Object.entries(health)) await store.updateAccountHealth(id as AccountId, update ?? {});
  return { store, dir };
}

const bindings = (unbound: readonly string[] = []) => ({
  resolve: (id: AccountId) => (unbound.includes(id) ? undefined : `C:\\homes\\${id}`),
  allowlistedRoots: () => ["C:\\homes"],
});

/** The round as it was: each due account checked in turn, and a failed check repeated by every read. */
async function refreshInTurn(deps: Parameters<typeof refreshAccountIdentities>[0]): Promise<void> {
  const accounts = await deps.manager.getAccounts();
  const newlyBound = new Set(deps.bindings.rediscover?.() ?? []);
  for (const account of accounts) {
    const previous = account.checkedAt ? Date.parse(account.checkedAt) : Number.NaN;
    const resetAt = account.resetAt ? Date.parse(account.resetAt) : Number.NaN;
    const readyStillFresh = account.state === "ready" && Number.isFinite(previous) && deps.now.getTime() - previous <= deps.staleAfterMs;
    const exhaustedStillFresh = account.state === "exhausted" && (
      Number.isFinite(resetAt) ? deps.now.getTime() < resetAt : Number.isFinite(previous) && deps.now.getTime() - previous <= deps.staleAfterMs
    );
    if (!newlyBound.has(account.id) && accountHeld(account, deps.now.getTime())) continue;
    if (!newlyBound.has(account.id) && account.identityVerified && deps.bindings.resolve(account.id) &&
        (readyStillFresh || exhaustedStillFresh)) continue;
    await verifyAccount(deps, account);
  }
}

const healthFile = async (dir: string) => JSON.parse(await readFile(join(dir, "accounts", "health.json"), "utf8")) as Record<string, AccountHealthRecord>;

async function launchAccounts(store: AccountStore, registry = bindings()) {
  const [policy, accounts] = await Promise.all([store.getPolicy(), store.getAccounts()]);
  return Object.fromEntries(policy.policies.map((row) => [row.provider, launchAccountId(row, accounts, registry, NOW.getTime())]));
}

describe("a round of sign-in checks", () => {
  it.runIf(process.platform === "win32")("stops the status process behind a timed-out Windows shim", async () => {
    const { dir } = await storeWith();
    const script = join(dir, "hung.cjs");
    const command = join(dir, "hung.cmd");
    await writeFile(script, `
      require("node:fs").writeFileSync(require("node:path").join(__dirname, "pid"), String(process.pid));
      setTimeout(() => process.exit(0), 15_000);
    `);
    await writeFile(command, `@"${process.execPath}" "${script}" %*\r\n`);
    const result = await probeAccountIdentity({
      accountId: "claude_personal", provider: "claude", home: dir,
      env: { ...process.env, MERIDIAN_CLAUDE_CLI: command }, timeoutMs: 3_000,
    });
    expect(result).toEqual(NO_ANSWER);
    const pid = Number(await readFile(join(dir, "pid"), "utf8"));
    expect(() => process.kill(pid, 0)).toThrow();
  }, 10_000);

  it("gives launches one shared deadline without cutting short a poll or losing a late recovery", async () => {
    const { store } = await storeWith({ claude_personal: { ...NO_ANSWER, checkedAt: ago(61_000) } });
    const primary = (await store.getAccounts()).find((row) => row.id === "claude_personal")!;
    let answer!: () => void;
    const probe = vi.fn<Probe>(() => new Promise((resolve) => { answer = () => resolve(READY); }));
    const deps = { manager: store, bindings: bindings(), env: {}, now: NOW, probe };
    let answered = false;
    const poll = refreshAccountIdentities({ ...deps, staleAfterMs: STALE_AFTER_MS, accountIds: [primary.id] })
      .then(() => { answered = true; });
    await vi.waitFor(() => expect(probe).toHaveBeenCalledOnce());
    const run = vi.fn(() => checkAccount(deps, primary));
    const retry = boundedLaunchRetry(run);
    vi.useFakeTimers();
    try {
      let released = false;
      const first = retry(primary);
      void first.then(() => { released = true; });
      await vi.advanceTimersByTimeAsync(1_999);
      expect(released).toBe(false);
      expect(retry(primary)).toBe(first);
      await vi.advanceTimersByTimeAsync(1);
      expect(released).toBe(true);
      expect(retry(primary)).toBe(first);
      expect(run).toHaveBeenCalledOnce();
      expect(probe).toHaveBeenCalledOnce();
      expect(answered).toBe(false);
    } finally {
      vi.useRealTimers();
      answer();
      await poll;
    }
    expect((await store.getAccounts()).find((row) => row.id === primary.id)).toMatchObject(READY);
  });

  it("releases a timed-out launch retry after a late failure and clears an early finish's timer", async () => {
    const { store } = await storeWith();
    const account = (await store.getAccounts())[0]!;
    let reject!: (reason: Error) => void;
    const run = vi.fn<() => Promise<void>>()
      .mockReturnValueOnce(new Promise<void>((_, fail) => { reject = fail; }))
      .mockResolvedValue(undefined);
    const retry = boundedLaunchRetry(run);
    vi.useFakeTimers();
    try {
      const first = retry(account);
      await vi.advanceTimersByTimeAsync(2_000);
      await first;
      reject(new Error("health write failed"));
      await vi.advanceTimersByTimeAsync(0);
      await retry(account);
      expect(run).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs both status commands through the default probe in overlapping child processes", async () => {
    const { store, dir } = await storeWith();
    const accountIds = ["claude_personal", "codex_personal"] as const;
    const resolve = (id: AccountId) => join(dir, id);
    for (const id of accountIds) await mkdir(resolve(id));
    // Each child needs the other child's marker to answer. Serial execution cannot pass.
    const script = join(dir, "status.cjs");
    await writeFile(script, `
      const fs = require("node:fs");
      const { join } = require("node:path");
      const claude = process.argv.slice(2).join(" ") === "auth status";
      if (!claude && process.argv.slice(2).join(" ") !== "login status") process.exit(2);
      const home = claude ? process.env.CLAUDE_CONFIG_DIR : process.env.CODEX_HOME;
      fs.writeFileSync(join(home, "started"), String(process.pid));
      const peer = join(__dirname, claude ? "codex_personal" : "claude_personal", "started");
      const deadline = Date.now() + 5000;
      const timer = setInterval(() => {
        if (Date.now() > deadline) process.exit(3);
        if (!fs.existsSync(peer)) return;
        clearInterval(timer);
        if (claude) console.log(JSON.stringify({ loggedIn: true }));
        else console.error("Logged in using a stand-in");
      }, 10);
    `);
    const windows = process.platform === "win32";
    const command = join(dir, windows ? "status.cmd" : "status");
    await writeFile(command, windows
      ? `@"${process.execPath}" "${script}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
    await refreshAccountIdentities({
      manager: store, bindings: { resolve, allowlistedRoots: () => [dir] }, accountIds,
      env: { ...process.env, MERIDIAN_CLAUDE_CLI: command, MERIDIAN_CODEX_CLI: command },
      now: NOW, staleAfterMs: STALE_AFTER_MS,
    });
    const health = await healthFile(dir);
    for (const id of accountIds) expect(health[id]).toMatchObject(READY);
  }, 15_000);

  it("shares a launch check with a poll and admits the seventh account only when a slot opens", async () => {
    const { store } = await storeWith();
    await store.changeAccount({ action: "add", provider: "claude", label: "Seventh" }, 1);
    const answers: Array<() => void> = [];
    const probe = vi.fn<Probe>(() => new Promise((resolve) => answers.push(() => resolve(READY))));
    const deps = { manager: store, bindings: bindings(), env: {}, probe, now: NOW };
    const round = refreshAccountIdentities({ ...deps, staleAfterMs: STALE_AFTER_MS });
    await vi.waitFor(() => expect(answers).toHaveLength(6));
    const first = (await store.getAccounts()).find((row) => row.id === probe.mock.calls[0]![0].accountId)!;
    const launch = checkAccount(deps, first);
    answers[0]!();
    await launch;
    await vi.waitFor(() => expect(answers).toHaveLength(7));
    for (const answer of answers.slice(1)) answer();
    await round;
    expect(new Set(probe.mock.calls.map(([input]) => input.accountId)).size).toBe(7);
    expect(probe).toHaveBeenCalledTimes(7);
  });

  it("starts every due check before any has answered, and ends when the last one does", async () => {
    const { store } = await storeWith();
    const answers: Array<() => void> = [];
    const probe = vi.fn<Probe>(() => new Promise((resolve) => answers.push(() => resolve(READY))));
    let done = false;
    const round = refreshAccountIdentities({ manager: store, bindings: bindings(), env: {}, probe, now: NOW, staleAfterMs: STALE_AFTER_MS })
      .then(() => { done = true; });
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(6));
    expect(new Set(probe.mock.calls.map(([input]) => input.home)).size).toBe(6);
    for (const answer of answers.slice(0, 5)) answer();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(done).toBe(false);
    answers[5]!();
    await round;
    expect((await store.getAccounts()).every((account) => account.state === "ready" && account.identityVerified)).toBe(true);
  });

  // The same stored health and the same answers from the CLIs, through the in-turn round and this one.
  const start: Partial<Record<AccountId, Partial<AccountHealthRecord>>> = {
    // Ready and checked a minute ago: not checked again by either round.
    claude_personal: { state: "ready", identityVerified: true, checkedAt: ago(60_000) },
    // Ready but checked six minutes ago: checked again, and found signed out.
    claude_personal_2: { state: "ready", identityVerified: true, checkedAt: ago(6 * 60_000) },
    // Refused by a real request and held: neither round asks.
    claude_work: { state: "payment_required", identityVerified: true, checkedAt: ago(30_000), heldUntil: ago(-3_600_000) },
    // Out of usage until a reset time that has passed, marked 20 seconds ago: checked again at once.
    claude_work_2: { state: "exhausted", identityVerified: true, checkedAt: ago(20_000), resetAt: ago(1_000) },
    // Signed out, last checked two minutes ago: checked again.
    codex_personal: { state: "login_required", identityVerified: false, checkedAt: ago(120_000) },
    // Never checked, and the CLI gives no answer.
  };
  const answersBy: Record<string, AccountIdentityProbe> = {
    claude_personal: READY, claude_personal_2: SIGNED_OUT, claude_work: READY, claude_work_2: READY,
    codex_personal: READY, codex_work_1: NO_ANSWER,
  };
  const probe: Probe = async ({ accountId }) => answersBy[accountId]!;

  it("writes the same health file, and chooses the same launch account, as the in-turn round", async () => {
    const before = await storeWith(start);
    const after = await storeWith(start);
    const asked: string[] = [];
    await refreshInTurn({ manager: before.store, bindings: bindings(), env: {}, probe, now: NOW, staleAfterMs: STALE_AFTER_MS });
    await refreshAccountIdentities({
      manager: after.store, bindings: bindings(), env: {}, now: NOW, staleAfterMs: STALE_AFTER_MS,
      probe: async (input) => { asked.push(input.accountId); return probe(input); },
    });
    expect(asked.sort()).toEqual(["claude_personal_2", "claude_work_2", "codex_personal", "codex_work_1"]);
    expect(await healthFile(after.dir)).toEqual(await healthFile(before.dir));
    expect(await after.store.getAccounts()).toEqual(await before.store.getAccounts());
    expect(await launchAccounts(after.store)).toEqual(await launchAccounts(before.store));
    expect(await launchAccounts(after.store)).toEqual({ claude: "claude_personal", codex: "codex_personal" });
  });

  it("moves a launch to the fallback when the primary is found signed out, as the in-turn round does", async () => {
    const signedOutPrimary: Probe = async ({ accountId }) => (accountId === "claude_personal" || accountId === "codex_personal" ? SIGNED_OUT : READY);
    const before = await storeWith();
    const after = await storeWith();
    await refreshInTurn({ manager: before.store, bindings: bindings(), env: {}, probe: signedOutPrimary, now: NOW, staleAfterMs: STALE_AFTER_MS });
    await refreshAccountIdentities({ manager: after.store, bindings: bindings(), env: {}, probe: signedOutPrimary, now: NOW, staleAfterMs: STALE_AFTER_MS });
    expect(await healthFile(after.dir)).toEqual(await healthFile(before.dir));
    expect(await launchAccounts(after.store)).toEqual({ claude: "claude_personal_2", codex: "codex_work_1" });
    expect(await launchAccounts(after.store)).toEqual(await launchAccounts(before.store));
  });

  it("marks an account with no home folder signed out without starting a CLI, as the in-turn round does", async () => {
    const before = await storeWith();
    const after = await storeWith();
    const count = vi.fn<Probe>(async () => READY);
    await refreshInTurn({ manager: before.store, bindings: bindings(["codex_work_1"]), env: {}, probe: async () => READY, now: NOW, staleAfterMs: STALE_AFTER_MS });
    await refreshAccountIdentities({ manager: after.store, bindings: bindings(["codex_work_1"]), env: {}, probe: count, now: NOW, staleAfterMs: STALE_AFTER_MS });
    expect(count).toHaveBeenCalledTimes(5);
    expect(await healthFile(after.dir)).toEqual(await healthFile(before.dir));
    expect((await healthFile(after.dir)).codex_work_1).toMatchObject({ state: "login_required", identityVerified: false });
  });

  it("cannot undo a rename or bring back a removed account when a slow check answers afterwards", async () => {
    const { store, dir } = await storeWith();
    const answers: Array<() => void> = [];
    const slow = vi.fn<Probe>(() => new Promise((resolve) => answers.push(() => resolve(READY))));
    const round = refreshAccountIdentities({ manager: store, bindings: bindings(), env: {}, probe: slow, now: NOW, staleAfterMs: STALE_AFTER_MS });
    await vi.waitFor(() => expect(slow).toHaveBeenCalledTimes(6));
    await store.changeAccount({ action: "rename", id: "claude_work", label: "Renamed meanwhile" }, 1);
    await store.changeAccount({ action: "remove", id: "claude_work_2" }, 2);
    for (const answer of answers) answer();
    // The removed account's result has nowhere to go; the in-turn round failed the same way.
    await expect(round).rejects.toThrow("Unknown account.");
    const accounts = await store.getAccounts();
    expect(accounts.find((account) => account.id === "claude_work")).toMatchObject({ label: "Renamed meanwhile", state: "ready", identityVerified: true });
    expect(accounts.map((account) => account.id)).not.toContain("claude_work_2");
    expect(Object.keys(await healthFile(dir)).sort()).toEqual(IDS.filter((id) => id !== "claude_work_2").sort());
    expect(accounts.every((account) => account.state === "ready")).toBe(true);
  });

  it("records every other result when one check's result cannot be written", async () => {
    const { store } = await storeWith();
    const manager: AccountManager = {
      getPolicy: () => store.getPolicy(),
      savePolicy: (policy, revision) => store.savePolicy(policy, revision),
      getAccounts: () => store.getAccounts(),
      updateAccountHealth: (id, update) => (id === "claude_personal" ? Promise.reject(new Error("disk refused")) : store.updateAccountHealth(id, update)),
    };
    await expect(refreshAccountIdentities({ manager, bindings: bindings(), env: {}, probe: async () => READY, now: NOW, staleAfterMs: STALE_AFTER_MS }))
      .rejects.toThrow("disk refused");
    const accounts = await store.getAccounts();
    expect(accounts.filter((account) => account.state === "ready").map((account) => account.id).sort())
      .toEqual(IDS.filter((id) => id !== "claude_personal").sort());
    // Never shown as ready without a check that passed and was recorded.
    expect(accounts.find((account) => account.id === "claude_personal")).toMatchObject({ state: "unknown", identityVerified: false });
  });
});

describe("a check that has just failed", () => {
  const round = (store: AccountStore, probe: Probe, now = NOW) =>
    refreshAccountIdentities({ manager: store, bindings: bindings(), env: {}, probe, now, staleAfterMs: STALE_AFTER_MS });

  it("is not repeated by reads inside the hold, and the account is never shown as ready meanwhile", async () => {
    const { store, dir } = await storeWith();
    const probe = vi.fn<Probe>(async ({ accountId }) =>
      accountId === "claude_personal" ? SIGNED_OUT : accountId === "codex_personal" ? NO_ANSWER : READY);
    await round(store, probe);
    expect(probe).toHaveBeenCalledTimes(6);
    const recorded = await healthFile(dir);
    const launch = await launchAccounts(store);
    expect(launch).toEqual({ claude: "claude_personal_2", codex: "codex_work_1" });

    // Even a CLI that would now say "signed in" is not asked: only a check may make an account ready.
    const later = vi.fn<Probe>(async () => READY);
    for (const seconds of [1, 5, 30, 59.999]) await round(store, later, new Date(NOW.getTime() + seconds * 1000));
    expect(later).not.toHaveBeenCalled();
    expect(await healthFile(dir)).toEqual(recorded);
    expect(await launchAccounts(store)).toEqual(launch);
    const shown = await store.getAccounts();
    expect(shown.find((account) => account.id === "claude_personal")).toMatchObject({ state: "login_required", identityVerified: false });
    expect(shown.find((account) => account.id === "codex_personal")).toMatchObject({ state: "temporary_failure", identityVerified: false });

    // When the hold ends the next read checks both again, and only then are they ready.
    await round(store, later, new Date(NOW.getTime() + FAILED_CHECK_HOLD_MS));
    expect(later.mock.calls.map(([input]) => input.accountId).sort()).toEqual(["claude_personal", "codex_personal"]);
    expect((await store.getAccounts()).every((account) => account.state === "ready" && account.identityVerified)).toBe(true);
  });

  it("is checked at once by Verify and by Sign in, whatever the hold", async () => {
    const { store } = await storeWith({ claude_personal: { state: "login_required", identityVerified: false, checkedAt: ago(2_000) } });
    const account = (await store.getAccounts()).find((row) => row.id === "claude_personal")!;
    const probe = vi.fn<Probe>(async () => READY);
    const verified = await verifyAccount({ manager: store, bindings: bindings(), env: {}, probe, now: NOW }, account, { force: true });
    expect(probe).toHaveBeenCalledOnce();
    expect(verified).toMatchObject({ state: "ready", identityVerified: true, checkedAt: NOW.toISOString() });
  });

  it("does not replace what Verify recorded while the check was out", async () => {
    const { store } = await storeWith();
    let answer!: () => void;
    const slow = vi.fn<Probe>(() => new Promise((resolve) => { answer = () => resolve(SIGNED_OUT); }));
    const deps = { manager: store, bindings: bindings(), env: {}, staleAfterMs: STALE_AFTER_MS };
    const running = refreshAccountIdentities({ ...deps, probe: slow, now: NOW, accountIds: ["claude_personal"] });
    await vi.waitFor(() => expect(slow).toHaveBeenCalledOnce());
    // The person signs in and presses Verify while the round's check, started before that, is still out.
    const account = (await store.getAccounts()).find((row) => row.id === "claude_personal")!;
    const verifiedAt = new Date(NOW.getTime() + 2_000);
    await verifyAccount({ ...deps, probe: async () => READY, now: verifiedAt }, account, { force: true });
    answer();
    await running;
    expect((await store.getAccounts()).find((row) => row.id === "claude_personal"))
      .toMatchObject({ state: "ready", identityVerified: true, checkedAt: verifiedAt.toISOString() });
  });

  it("does not lift a refusal a real request recorded while the check was out", async () => {
    const { store } = await storeWith();
    let answer!: () => void;
    const slow = vi.fn<Probe>(() => new Promise((resolve) => { answer = () => resolve(READY); }));
    const running = refreshAccountIdentities({
      manager: store, bindings: bindings(), env: {}, staleAfterMs: STALE_AFTER_MS, probe: slow, now: NOW, accountIds: ["claude_personal"],
    });
    await vi.waitFor(() => expect(slow).toHaveBeenCalledOnce());
    const refusal = { state: "exhausted", identityVerified: true, checkedAt: ago(-1_000), resetAt: ago(-3_600_000), heldUntil: ago(-3_600_000) } as const;
    await store.updateAccountHealth("claude_personal", refusal);
    answer();
    await running;
    expect((await store.getAccounts()).find((row) => row.id === "claude_personal")).toMatchObject(refusal);
  });

  it("is checked at once when the account's home folder has just appeared", async () => {
    const { store } = await storeWith({ claude_personal: { state: "login_required", identityVerified: false, checkedAt: ago(2_000) } });
    const probe = vi.fn<Probe>(async () => READY);
    await refreshAccountIdentities({
      manager: store, env: {}, probe, now: NOW, staleAfterMs: STALE_AFTER_MS, accountIds: ["claude_personal"],
      bindings: { ...bindings(), rediscover: () => ["claude_personal"] },
    });
    expect(probe).toHaveBeenCalledOnce();
  });

  it("does not hold back the end of a usage limit, a hold left by a real request, or a first check", async () => {
    const { store } = await storeWith({
      // The provider's reset time passed a second ago; the limit was recorded 20 seconds ago.
      claude_personal: { state: "exhausted", identityVerified: true, checkedAt: ago(20_000), resetAt: ago(1_000) },
      // Stored as ready without a verified login: never trusted, so checked.
      claude_work: { state: "ready", identityVerified: false, checkedAt: ago(20_000) },
      // Checked in the future: the clock was set back.
      codex_personal: { state: "login_required", identityVerified: false, checkedAt: ago(-30_000) },
    });
    const probe = vi.fn<Probe>(async () => READY);
    await round(store, probe);
    expect(probe.mock.calls.map(([input]) => input.accountId).sort()).toEqual([...IDS].sort());
  });
});

describe("callers that ask at the same moment", () => {
  it("share one round, and the next caller after it starts a new one", async () => {
    let end!: () => void;
    const run = vi.fn(() => new Promise<void>((resolve) => { end = resolve; }));
    const shared = shareInFlight(run);
    const callers = [shared(), shared(), shared()];
    expect(run).toHaveBeenCalledOnce();
    end();
    await Promise.all(callers);
    const next = shared();
    expect(run).toHaveBeenCalledTimes(2);
    end();
    await next;
  });

  it("all hear of a failed round, and the next caller tries again", async () => {
    const run = vi.fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("round failed"))
      .mockResolvedValueOnce(undefined);
    const shared = shareInFlight(run);
    const callers = [shared(), shared()];
    await expect(callers[0]).rejects.toThrow("round failed");
    await expect(callers[1]).rejects.toThrow("round failed");
    await expect(shared()).resolves.toBeUndefined();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("a round that throws before its first wait is reported to its callers, not thrown at them", async () => {
    const shared = shareInFlight(() => { throw new Error("no round"); });
    await expect(shared()).rejects.toThrow("no round");
    await expect(shared()).rejects.toThrow("no round");
  });

  it("three reads of the accounts start six checks, and each answers only after the checks", async () => {
    const { store } = await storeWith();
    const answers: Array<() => void> = [];
    const probe = vi.fn<Probe>(() => new Promise((resolve) => answers.push(() => resolve(READY))));
    const api = new AccountApi({
      accountManager: store,
      profilesStore: { withSnapshot: async (use) => use(null) },
      accountBindings: bindings(),
      maxBodyBytes: 64 * 1024,
      singleLogins: async () => [],
      refreshIdentities: shareInFlight(() =>
        refreshAccountIdentities({ manager: store, bindings: bindings(), env: {}, probe, now: new Date(), staleAfterMs: STALE_AFTER_MS })),
    });
    const bodies: string[] = [];
    const read = () => api.handleGetAccounts({} as IncomingMessage, {
      setHeader() {}, getHeader() {}, writeHead() { return this; },
      end(text?: string) { bodies.push(text ?? ""); return this; },
    } as unknown as ServerResponse);
    const reads = [read(), read(), read()];
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(6));
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Nothing is answered from what is stored while the checks are out.
    expect(bodies).toEqual([]);
    for (const answer of answers) answer();
    await Promise.all(reads);
    expect(probe).toHaveBeenCalledTimes(6);
    expect(bodies).toHaveLength(3);
    for (const body of bodies) {
      const { accounts } = JSON.parse(body) as { accounts: Array<{ state: string; identityVerified: boolean }> };
      expect(accounts.every((account) => account.state === "ready" && account.identityVerified)).toBe(true);
    }
  });
});
