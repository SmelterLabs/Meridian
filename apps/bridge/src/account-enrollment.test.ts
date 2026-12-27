import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createDiscoveringAccountBindingRegistry } from "./account-auth.js";
import { AccountStore } from "./account-store.js";
import { singleLoginStatuses } from "./single-login.js";
import type { AccountManager } from "./account-types.js";
import {
  defaultAccountHomeBindings,
  probeAccountIdentity,
  refreshAccountIdentities,
  resolveAccountProbeCommand,
  signInAccount,
  verifyAccount,
} from "./account-enrollment.js";

const temporaryDirectories: string[] = [];

async function tempDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "meridian-account-enrollment-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("defaultAccountHomeBindings", () => {
  it("enrolls only real existing homes under the user profile", async () => {
    const profile = await tempDirectory();
    await mkdir(join(profile, ".claude"));
    await mkdir(join(profile, ".codex-work1"));

    const derived = defaultAccountHomeBindings({ USERPROFILE: profile });

    expect(derived).toEqual({
      bindings: [
        { accountId: "claude_personal", home: join(profile, ".claude") },
        { accountId: "codex_work_1", home: join(profile, ".codex-work1") },
      ],
      allowlistedRoots: [profile],
    });
  });

  it("returns no binding without a profile", () => {
    expect(defaultAccountHomeBindings({})).toEqual({ bindings: [], allowlistedRoots: [] });
  });

  it("does not enroll a symlinked home", async () => {
    const profile = await tempDirectory();
    const outside = await tempDirectory();
    await symlink(outside, join(profile, ".claude"), "junction");

    expect(defaultAccountHomeBindings({ USERPROFILE: profile })).toEqual({
      bindings: [],
      allowlistedRoots: [profile],
    });
  });
});

describe("probeAccountIdentity", () => {
  it.each([
    ["claude verified", "claude", '{"loggedIn": true, "email": "person@example.test"}', { identityVerified: true, state: "ready", email: "person@example.test" }],
    ["claude logged out", "claude", '{"loggedIn": false}', { identityVerified: false, state: "login_required" }],
    ["codex verified", "codex", "Logged in using ChatGPT", { identityVerified: true, state: "ready" }],
    ["codex logged out", "codex", "Not logged in", { identityVerified: false, state: "login_required" }],
  ] as const)("parses %s", async (_name, provider, stdout, expected) => {
    const run = vi.fn().mockResolvedValue({ code: 0, stdout, stderr: "" });
    await expect(probeAccountIdentity({ accountId: provider === "claude" ? "claude_personal" : "codex_personal", provider, home: provider === "codex" ? process.cwd() : "C:\\safe-home", run, timeoutMs: 10 })).resolves.toEqual(expected);
  });

  it("treats logged-out Claude JSON as login-required even when the command exits one", async () => {
    const run = vi.fn().mockResolvedValue({ code: 1, stdout: '{"loggedIn": false}', stderr: "" });

    await expect(probeAccountIdentity({ accountId: "claude_personal", provider: "claude", home: "C:\\safe-home", run, timeoutMs: 10 })).resolves.toEqual({ identityVerified: false, state: "login_required" });
  });

  it("parses Codex login status written to stderr", async () => {
    const run = vi.fn().mockResolvedValue({ code: 0, stdout: "", stderr: "Logged in using ChatGPT" });

    await expect(probeAccountIdentity({ accountId: "codex_personal", provider: "codex", home: process.cwd(), run, timeoutMs: 10 })).resolves.toEqual({ identityVerified: true, state: "ready" });
  });

  it.each([
    ["Not logged in", 1],
    ['CODEX_HOME points to "C:\\\\missing" but that path does not exist', 1],
  ])("treats Codex stderr %s as login-required", async (stderr, code) => {
    const run = vi.fn().mockResolvedValue({ code, stdout: "", stderr });

    await expect(probeAccountIdentity({ accountId: "codex_personal", provider: "codex", home: process.cwd(), run, timeoutMs: 10 })).resolves.toEqual({ identityVerified: false, state: "login_required" });
  });

  it.each([
    ["nonzero", { code: 1, stdout: "", stderr: "" }],
    ["unparseable", { code: 0, stdout: "something else", stderr: "" }],
    ["timeout", new Error("timed out")],
  ])("returns temporary failure for %s probe results", async (_name, response) => {
    const run = vi.fn().mockImplementation(async () => {
      if (response instanceof Error) throw response;
      return response;
    });
    await expect(probeAccountIdentity({ accountId: "claude_personal", provider: "claude", home: "C:\\safe-home", run, timeoutMs: 10 })).resolves.toEqual({ identityVerified: false, state: "temporary_failure" });
  });
});

describe("resolveAccountProbeCommand", () => {
  it("prefers an explicit provider command and marks cmd shims for shell execution", () => {
    expect(resolveAccountProbeCommand("claude", { MERIDIAN_CLAUDE_CLI: "C:\\tools\\claude.cmd" }, () => false)).toEqual({ command: "C:\\tools\\claude.cmd", args: ["auth", "status"], shell: true });
  });

  it("uses an npm cmd shim only when the candidate is a file", () => {
    const shim = "C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd";
    const exists = vi.fn((path: string) => path === shim);

    expect(resolveAccountProbeCommand("claude", { APPDATA: "C:\\Users\\dev\\AppData\\Roaming" }, exists)).toEqual({ command: shim, args: ["auth", "status"], shell: true });
  });

  it("does not treat a directory at the npm shim path as a command", () => {
    const shim = "C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd";
    const exists = vi.fn((path: string) => path !== shim);

    expect(resolveAccountProbeCommand("claude", { APPDATA: "C:\\Users\\dev\\AppData\\Roaming" }, exists)).toEqual({ command: "claude", args: ["auth", "status"], shell: false });
  });
});

describe("refreshAccountIdentities", () => {
  it("re-probes a fresh login-required row and records a newly verified identity", async () => {
    const manager = {
      getAccounts: vi.fn().mockResolvedValue([
        { id: "claude_personal", provider: "claude", label: "Personal", state: "login_required", checkedAt: "2026-09-08T12:09:00.000Z", resetAt: null, identityVerified: false },
      ]),
      updateAccountHealth: vi.fn().mockResolvedValue({}),
    } as unknown as AccountManager;
    const bindings = { resolve: vi.fn(() => "C:\\safe-claude-home"), allowlistedRoots: () => ["C:\\"] };
    const probe = vi.fn().mockResolvedValue({ state: "ready", identityVerified: true });

    await refreshAccountIdentities({ manager, bindings, accountIds: ["claude_personal"], env: {}, probe, now: new Date("2026-09-08T12:10:00.000Z"), staleAfterMs: 5 * 60_000 });

    expect(probe).toHaveBeenCalledOnce();
    expect(manager.updateAccountHealth).toHaveBeenCalledWith("claude_personal", {
      state: "ready", identityVerified: true, checkedAt: "2026-09-08T12:10:00.000Z", resetAt: null, heldUntil: null,
    });
  });

  it("re-probes a fresh temporary-failure row", async () => {
    const manager = {
      getAccounts: vi.fn().mockResolvedValue([
        { id: "codex_personal", provider: "codex", label: "Personal", state: "temporary_failure", checkedAt: "2026-09-08T12:09:00.000Z", resetAt: null, identityVerified: false },
      ]),
      updateAccountHealth: vi.fn().mockResolvedValue({}),
    } as unknown as AccountManager;
    const bindings = { resolve: vi.fn(() => "C:\\safe-codex-home"), allowlistedRoots: () => ["C:\\"] };
    const probe = vi.fn().mockResolvedValue({ state: "temporary_failure", identityVerified: false });

    await refreshAccountIdentities({ manager, bindings, accountIds: ["codex_personal"], env: {}, probe, now: new Date("2026-09-08T12:10:00.000Z"), staleAfterMs: 5 * 60_000 });

    expect(probe).toHaveBeenCalledOnce();
  });

  it("keeps a fresh verified ready row in the cache", async () => {
    const manager = {
      getAccounts: vi.fn().mockResolvedValue([
        { id: "claude_personal", provider: "claude", label: "Personal", state: "ready", checkedAt: "2026-09-08T12:09:00.000Z", resetAt: null, identityVerified: true },
      ]),
      updateAccountHealth: vi.fn().mockResolvedValue({}),
    } as unknown as AccountManager;
    const bindings = { resolve: vi.fn(() => "C:\\safe-claude-home"), allowlistedRoots: () => ["C:\\"] };
    const probe = vi.fn();

    await refreshAccountIdentities({ manager, bindings, accountIds: ["claude_personal"], env: {}, probe, now: new Date("2026-09-08T12:10:00.000Z"), staleAfterMs: 5 * 60_000 });

    expect(probe).not.toHaveBeenCalled();
  });

  it("preserves a fresh exhausted verified bound row during passive identity refresh", async () => {
    const manager = {
      getAccounts: vi.fn().mockResolvedValue([
        { id: "claude_personal", provider: "claude", label: "Personal", state: "exhausted", checkedAt: "2026-09-08T12:08:00.000Z", resetAt: null, identityVerified: true },
      ]),
      updateAccountHealth: vi.fn().mockResolvedValue({}),
    } as unknown as AccountManager;
    const bindings = { resolve: vi.fn(() => "C:\\safe-claude-home"), allowlistedRoots: () => ["C:\\"] };
    const probe = vi.fn();

    await refreshAccountIdentities({ manager, bindings, accountIds: ["claude_personal"], env: {}, probe, now: new Date("2026-09-08T12:10:00.000Z"), staleAfterMs: 5 * 60_000 });

    expect(probe).not.toHaveBeenCalled();
  });

  it("re-probes an exhausted row once stale so a recovered primary becomes eligible again", async () => {
    const manager = {
      getAccounts: vi.fn().mockResolvedValue([
        { id: "claude_personal", provider: "claude", label: "Personal", state: "exhausted", checkedAt: "2026-09-08T12:04:59.999Z", resetAt: null, identityVerified: true },
      ]),
      updateAccountHealth: vi.fn().mockResolvedValue({}),
    } as unknown as AccountManager;
    const bindings = { resolve: vi.fn(() => "C:\\safe-claude-home"), allowlistedRoots: () => ["C:\\"] };
    const probe = vi.fn().mockResolvedValue({ state: "ready", identityVerified: true });

    await refreshAccountIdentities({ manager, bindings, accountIds: ["claude_personal"], env: {}, probe, now: new Date("2026-09-08T12:10:00.000Z"), staleAfterMs: 5 * 60_000 });

    expect(probe).toHaveBeenCalledOnce();
  });

  it("re-probes a stale verified ready row", async () => {
    const manager = {
      getAccounts: vi.fn().mockResolvedValue([
        { id: "claude_personal", provider: "claude", label: "Personal", state: "ready", checkedAt: "2026-09-08T12:04:59.999Z", resetAt: null, identityVerified: true },
      ]),
      updateAccountHealth: vi.fn().mockResolvedValue({}),
    } as unknown as AccountManager;
    const bindings = { resolve: vi.fn(() => "C:\\safe-claude-home"), allowlistedRoots: () => ["C:\\"] };
    const probe = vi.fn().mockResolvedValue({ state: "ready", identityVerified: true });

    await refreshAccountIdentities({ manager, bindings, accountIds: ["claude_personal"], env: {}, probe, now: new Date("2026-09-08T12:10:00.000Z"), staleAfterMs: 5 * 60_000 });

    expect(probe).toHaveBeenCalledOnce();
  });

  it("rediscovers and probes a newly bound home even when its previous health is fresh", async () => {
    const writes: unknown[] = [];
    let bound = false;
    const manager = {
      getAccounts: vi.fn().mockResolvedValue([
        { id: "codex_work_1", provider: "codex", label: "Codex Work 1", state: "login_required", checkedAt: "2026-09-08T12:09:00.000Z", resetAt: null, identityVerified: false },
      ]),
      updateAccountHealth: vi.fn(async (id, update) => { writes.push({ id, ...update }); return {} as any; }),
    } as unknown as AccountManager;
    const bindings = {
      rediscover: vi.fn(() => { bound = true; return ["codex_work_1"] as const; }),
      resolve: vi.fn(() => bound ? "C:\\safe-work1-home" : undefined),
      allowlistedRoots: () => ["C:\\"],
    };
    const probe = vi.fn().mockResolvedValue({ state: "ready", identityVerified: true });

    await refreshAccountIdentities({ manager, bindings, accountIds: ["codex_work_1"], env: {}, probe, now: new Date("2026-09-08T12:10:00.000Z"), staleAfterMs: 5 * 60_000 });

    expect(bindings.rediscover).toHaveBeenCalledOnce();
    expect(probe).toHaveBeenCalledWith(expect.objectContaining({ accountId: "codex_work_1", home: "C:\\safe-work1-home" }));
    // The checks run side by side, so the order of the two writes is not fixed.
    expect([...writes].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))).toEqual([
      { id: "codex_work_1", state: "ready", identityVerified: true, checkedAt: "2026-09-08T12:10:00.000Z", resetAt: null, heldUntil: null },
    ]);
  });

  it("marks unbound accounts login-required, refreshes stale entries, and writes no secret", async () => {
    const writes: unknown[] = [];
    const manager = {
      getAccounts: vi.fn().mockResolvedValue([
        { id: "claude_personal", provider: "claude", label: "Personal", state: "unknown", checkedAt: null, resetAt: null, identityVerified: false },
        { id: "codex_personal", provider: "codex", label: "Personal", state: "ready", checkedAt: "2026-09-08T12:00:00.000Z", resetAt: null, identityVerified: true },
      ]),
      updateAccountHealth: vi.fn(async (id, update) => { writes.push({ id, ...update }); return {} as any; }),
    } as unknown as AccountManager;
    const bindings = { resolve: vi.fn((id: string) => id === "claude_personal" ? "C:\\safe-home" : undefined), allowlistedRoots: () => ["C:\\"] };
    const probe = vi.fn().mockResolvedValue({ state: "ready", identityVerified: true, email: "never-written@example.test" });

    await refreshAccountIdentities({ manager, bindings, accountIds: ["claude_personal", "codex_personal"], env: {}, probe, now: new Date("2026-09-08T12:10:00.000Z"), staleAfterMs: 5 * 60_000 });

    expect(probe).toHaveBeenCalledOnce();
    // The checks run side by side, so the order of the two writes is not fixed.
    expect([...writes].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))).toEqual([
      { id: "claude_personal", state: "ready", identityVerified: true, checkedAt: "2026-09-08T12:10:00.000Z", resetAt: null, heldUntil: null },
      { id: "codex_personal", state: "login_required", identityVerified: false, checkedAt: "2026-09-08T12:10:00.000Z", resetAt: null, heldUntil: null },
    ]);
    expect(JSON.stringify(writes)).not.toMatch(/token|sk-|eyJ|never-written/i);
  });
});

it.each(["claude", "codex"] as const)("isolates %s sign-in and revokes the binding on removal", async (provider) => {
  const profile = await tempDirectory();
  const env = { USERPROFILE: profile, OPENAI_API_KEY: "never-inherit" };
  const store = new AccountStore(profile);
  const { id } = await store.changeAccount({ action: "add", provider, label: "Extra" }, 1);
  const bindings = createDiscoveringAccountBindingRegistry({
    discover: () => defaultAccountHomeBindings(env, undefined, store.registeredAccounts.map((a) => a.id)).bindings,
    allowlistedRoots: [profile],
  });
  const entry = (await store.getAccounts()).find((a) => a.id === id)!;
  expect(bindings.resolve(id)).toBeUndefined();
  const home = join(profile, ".meridian-" + id);
  expect(await signInAccount(entry, bindings, env, async (exe, args, options) => {
    expect(exe).toBe(provider);
    expect(args).toEqual(provider === "claude" ? ["auth", "login"] : ["login"]);
    expect(options?.env?.[provider === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME"]).toBe(home);
    expect(options?.env).not.toHaveProperty("OPENAI_API_KEY");
    return { exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false, aborted: false };
  })).toBe(true);
  await refreshAccountIdentities({
    manager: store, bindings, env, now: new Date(), staleAfterMs: 0,
    probe: async ({ home: boundHome }) => ({ identityVerified: boundHome === home, state: "ready" }),
  });
  expect(await store.getAccounts()).toContainEqual(expect.objectContaining({ id, identityVerified: true }));
  await store.changeAccount({ action: "rename", id, label: "Renamed" }, 2);
  expect(bindings.resolve(id)).toBe(home);
  await writeFile(join(home, "marker"), "kept");
  await store.changeAccount({ action: "remove", id }, 3);
  expect(bindings.resolve(id)).toBeUndefined();
  expect(await readFile(join(home, "marker"), "utf8")).toBe("kept");
});

it("distinguishes install from local authentication without exposing provider data", async () => {
  const home = await tempDirectory();
  const env = { USERPROFILE: home };
  for (const dir of [".local/share/opencode", ".grok", ".gemini/antigravity-cli", ".config/muse"]) {
    await mkdir(join(home, dir), { recursive: true });
  }
  await writeFile(join(home, ".local/share/opencode/auth.json"), '{"provider":{"key":"private"}}');
  await writeFile(join(home, ".grok/auth.json"), '{"refresh_token":"private"}');
  await writeFile(join(home, ".gemini/antigravity-cli/antigravity-oauth-token"), "malformed");
  const rows = await singleLoginStatuses(env, (provider) => provider !== "grok");
  expect(rows).toEqual([
    { provider: "opencode", installed: true, authentication: "configured" },
    { provider: "grok", installed: false, authentication: "configured" },
    { provider: "antigravity", installed: true, authentication: "unknown" },
    { provider: "muse", installed: true, authentication: "missing" },
  ]);
  await writeFile(join(home, ".config/muse/auth.json"), '{"providers":{"meta":{"access_token":"private"}}}');
  await writeFile(join(home, ".gemini/antigravity-cli/antigravity-oauth-token"), '{"token":{"access_token":"private"}}');
  const configured = await singleLoginStatuses(env, () => true);
  expect(configured.every((row) => row.authentication === "configured")).toBe(true);
  expect(JSON.stringify(configured)).not.toContain("private");
});

describe("an account a real request was refused on", () => {
  const NOW = new Date("2026-09-08T12:10:00.000Z");
  const refused = {
    id: "claude_personal", provider: "claude", label: "Personal", state: "payment_required", identityVerified: true,
    checkedAt: "2026-09-08T12:00:00.000Z", resetAt: null, heldUntil: "2026-09-08T18:00:00.000Z",
  } as const;
  const services = (probeResult: { state: string; identityVerified: boolean }, account: Record<string, unknown> = refused) => {
    const manager = {
      getAccounts: vi.fn().mockResolvedValue([account]),
      updateAccountHealth: vi.fn().mockResolvedValue({}),
    } as unknown as AccountManager;
    const bindings = { resolve: vi.fn(() => "C:\\safe-claude-home"), allowlistedRoots: () => ["C:\\"] };
    const probe = vi.fn().mockResolvedValue(probeResult);
    return { manager, bindings, probe, env: {}, now: NOW };
  };

  it("stays out after a sign-in check passes: being signed in says nothing about the payment", async () => {
    const deps = services({ state: "ready", identityVerified: true });
    // The background refresh does not even ask while the hold runs.
    await refreshAccountIdentities({ ...deps, accountIds: ["claude_personal"], staleAfterMs: 5 * 60_000 });
    expect(deps.probe).not.toHaveBeenCalled();
    expect(deps.manager.updateAccountHealth).not.toHaveBeenCalled();
    // A check that does run, and passes, leaves the refusal where it is.
    await verifyAccount(deps, refused);
    expect(deps.probe).toHaveBeenCalledOnce();
    expect(deps.manager.updateAccountHealth).not.toHaveBeenCalled();
  });

  it("is still recorded as signed out when the check finds that", async () => {
    const deps = services({ state: "login_required", identityVerified: false });
    await verifyAccount(deps, refused);
    expect(deps.manager.updateAccountHealth).toHaveBeenCalledWith("claude_personal", { state: "login_required", identityVerified: false });
  });

  it("is tried again when the person presses Verify", async () => {
    const deps = services({ state: "ready", identityVerified: true });
    await verifyAccount(deps, refused, { force: true });
    expect(deps.manager.updateAccountHealth).toHaveBeenCalledWith("claude_personal", {
      state: "ready", identityVerified: true, checkedAt: NOW.toISOString(), resetAt: null, heldUntil: null,
    });
  });

  it("is checked again once the retry interval has passed, with no model request spent", async () => {
    const lapsed = { ...refused, heldUntil: "2026-09-08T12:05:00.000Z" };
    const deps = services({ state: "ready", identityVerified: true }, lapsed);
    await refreshAccountIdentities({ ...deps, accountIds: ["claude_personal"], staleAfterMs: 5 * 60_000 });
    expect(deps.probe).toHaveBeenCalledOnce();
    expect(deps.manager.updateAccountHealth).toHaveBeenCalledWith("claude_personal", {
      state: "ready", identityVerified: true, checkedAt: NOW.toISOString(), resetAt: null, heldUntil: null,
    });
  });
});
