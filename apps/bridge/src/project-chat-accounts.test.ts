import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectChatEvent } from "../../../shared/contracts/project-chat.js";
import { createAccountBindingRegistry } from "./account-auth.js";
import * as capacity from "../../../shared/test-capacity.mjs";
import * as enrollment from "./account-enrollment.js";
import { AccountStore, DurableAccountManager } from "./account-store.js";
import { DEFAULT_ACCOUNT_POLICY, type AccountPolicyDocument } from "./account-types.js";
import { loadConfig } from "./config.js";
import { ModelsCatalog } from "./models-catalog.js";
import { ProfilesStore } from "./profiles.js";
import { ACCOUNT_FAILURE_WORDS, NO_ACCOUNT_LEFT } from "./project-chat/account-failure.js";
import type { ChatSpawnFn, ChatSpawnRequest } from "./project-chat/cli-drivers.js";
import { createBridgeServer, type BridgeServer } from "./server.js";
import { UsageRosterService } from "./usage/roster.js";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "project-chat", "fake-cli.mjs");
const TOKEN = "test-chat-accounts-token";

const dirs: string[] = [];
const servers: BridgeServer[] = [];

function tempDir(prefix = "meridian-chat-acct-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (servers.length) {
    await servers.pop()!.close();
  }
  while (dirs.length) {
    try {
      rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Git worktrees on Windows can briefly hold handles during temp cleanup.
    }
  }
});

interface SpawnRecord {
  provider: ChatSpawnRequest["provider"];
  modelId: string;
  resumeId: string | undefined;
  env: NodeJS.ProcessEnv;
}

async function startHarness(opts: {
  initialStore?: Record<string, unknown>;
  gitInit?: boolean;
  /** What the project's registry row has saved under `project_settings`. */
  projectSettings?: Record<string, unknown>;
  /** The model name the fake CLI is started with; absent, the model the Bridge asked for. */
  fakeModel?: () => string | undefined;
  /** Awaited before each write of an account's health: holds a turn in the middle of changing accounts. */
  healthGate?: () => Promise<void> | void;
} = {}) {
  const root = tempDir();
  const appDataDir = join(root, "appdata");
  const projectDir = join(root, "proj");
  const taskHome = join(root, "tasks");
  const homesRoot = join(root, "homes");
  const claudePersonal = join(homesRoot, ".claude");
  const claudeWork = join(homesRoot, ".claude-work");
  const codexPersonal = join(homesRoot, ".codex");
  const codexWork1 = join(homesRoot, ".codex-work1");
  for (const dir of [appDataDir, projectDir, taskHome, claudePersonal, claudeWork, codexPersonal, codexWork1]) {
    mkdirSync(dir, { recursive: true });
  }
  if (opts.gitInit) {
    const git = (args: string[]) => execFileSync("git", args, { cwd: projectDir, stdio: "pipe" });
    git(["init", "-b", "main"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "Test"]);
    writeFileSync(join(projectDir, "README.md"), "# Demo\n", "utf8");
    git(["add", "README.md"]);
    git(["commit", "-m", "initial"]);
  }
  writeFileSync(join(claudePersonal, "oauth-token.txt"), "sk-ant-oat-personal-token\n", "utf8");
  writeFileSync(join(claudeWork, "oauth-token.txt"), "sk-ant-oat-work-token\n", "utf8");

  if (opts.initialStore) {
    writeFileSync(join(appDataDir, "project-chat.json"), JSON.stringify(opts.initialStore), "utf8");
  }

  const registryPath = join(root, "projects.json");
  writeFileSync(
    registryPath,
    JSON.stringify([{
      key: "demo", name: "Demo", folder: projectDir,
      ...(opts.projectSettings ? { project_settings: opts.projectSettings } : {}),
    }]),
    "utf8",
  );

  const accountStore = new AccountStore(appDataDir);
  mkdirSync(join(appDataDir, "accounts"));
  writeFileSync(accountStore.policyFilePath, JSON.stringify({ ...DEFAULT_ACCOUNT_POLICY, enabled: false }));
  const durable = new DurableAccountManager(accountStore);
  for (const accountId of ["claude_personal", "claude_work", "codex_personal", "codex_work_1"] as const) {
    await durable.updateAccountHealth(accountId, {
      state: "ready",
      identityVerified: true,
      checkedAt: "2026-12-07T00:00:00.000Z",
    });
  }
  const accountManager = new Proxy(durable, {
    get(target, prop) {
      if (prop === "updateAccountHealth") {
        return async (...args: Parameters<DurableAccountManager["updateAccountHealth"]>) => {
          await opts.healthGate?.();
          return target.updateAccountHealth(...args);
        };
      }
      const value = Reflect.get(target, prop) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });

  const accountBindings = createAccountBindingRegistry(
    [
      { accountId: "claude_personal", home: claudePersonal },
      { accountId: "claude_work", home: claudeWork },
      { accountId: "codex_personal", home: codexPersonal },
      { accountId: "codex_work_1", home: codexWork1 },
    ],
    { allowlistedRoots: [homesRoot] },
  );

  const spawns: SpawnRecord[] = [];
  const projectChatSpawn: ChatSpawnFn = (req) => {
    spawns.push({
      provider: req.provider,
      modelId: req.modelId,
      resumeId: req.resumeId,
      env: { ...req.env },
    });
    return spawn(process.execPath, [FAKE_CLI, req.provider, opts.fakeModel?.() ?? req.modelId, req.resumeId ?? ""], {
      cwd: req.cwd,
      env: req.env,
      shell: false,
      windowsHide: true,
      stdio: "pipe",
    });
  };

  const config = loadConfig({ MERIDIAN_APP_DATA: appDataDir, MERIDIAN_TASK_HOME: taskHome });
  const bridge = createBridgeServer({
    config,
    token: TOKEN,
    accountManager,
    accountBindings,
    profilesStore: new ProfilesStore(appDataDir),
    usageRoster: new UsageRosterService({ bindings: accountBindings, fetch: async () => new Response("{}") }),
    modelsCatalog: new ModelsCatalog(appDataDir),
    registryPath,
    projectChatSpawn,
  });
  servers.push(bridge);

  await new Promise<void>((resolve) => bridge.server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = bridge.server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  const authHeaders = { Authorization: `Bearer ${TOKEN}` };

  async function api(path: string, init: RequestInit = {}) {
    return fetch(`${baseUrl}${path}`, {
      ...init,
      headers: {
        ...authHeaders,
        ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
    });
  }

  async function openStream(session?: string) {
    const controller = new AbortController();
    const qs = session ? `project=demo&session=${encodeURIComponent(session)}` : "project=demo";
    const res = await fetch(`${baseUrl}/project-chat/stream?${qs}`, {
      headers: authHeaders,
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const queue: ProjectChatEvent[] = [];

    async function nextEvent(timeoutMs = 5_000): Promise<ProjectChatEvent> {
      const deadline = Date.now() + timeoutMs;
      while (true) {
        if (queue.length > 0) return queue.shift()!;
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error("Timed out waiting for project-chat stream event");
        const chunk = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Stream read timeout")), remaining)),
        ]);
        if (chunk.done) throw new Error("Stream ended unexpectedly");
        buffer += decoder.decode(chunk.value, { stream: true });
        for (let idx = buffer.indexOf("\n"); idx !== -1; idx = buffer.indexOf("\n")) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (line) queue.push(JSON.parse(line) as ProjectChatEvent);
        }
      }
    }

    async function waitFor(predicate: (event: ProjectChatEvent) => boolean, timeoutMs = 5_000): Promise<ProjectChatEvent[]> {
      const seen: ProjectChatEvent[] = [];
      const deadline = Date.now() + timeoutMs;
      while (true) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error("Timed out waiting for matching event");
        const event = await nextEvent(remaining);
        seen.push(event);
        if (predicate(event)) return seen;
      }
    }

    return {
      nextEvent,
      waitFor,
      close: () => controller.abort(),
    };
  }

  async function switchPrimary(provider: "claude" | "codex", primary: string) {
    const getRes = await api("/accounts");
    expect(getRes.status).toBe(200);
    const { policy } = (await getRes.json()) as { policy: AccountPolicyDocument };
    const nextPolicy: AccountPolicyDocument = {
      ...policy,
      enabled: true,
      policies: policy.policies.map((entry) =>
        entry.provider === provider
          ? {
              ...entry,
              primary: primary as typeof entry.primary,
              fallbackOrder:
                provider === "codex"
                  ? [primary === "codex_personal" ? "codex_work_1" : "codex_personal"]
                  : [],
            }
          : entry,
      ),
    };
    const putRes = await api("/accounts/policy", {
      method: "PUT",
      body: JSON.stringify({ expectedRevision: policy.revision, policy: nextPolicy }),
    });
    expect(putRes.status).toBe(200);
    return (await putRes.json()) as { ok: true; policy: AccountPolicyDocument };
  }

  return {
    api,
    openStream,
    switchPrimary,
    accountStore,
    spawns,
    projectRow: () => (JSON.parse(readFileSync(registryPath, "utf8")) as Record<string, unknown>[])[0]!,
    homes: { claudePersonal, claudeWork, codexPersonal, codexWork1 },
  };
}

it("authenticates test capacity and reports waiting tasks without disclosing queue paths", async () => {
  const h = await startHarness({ gitInit: true });
  const created = await h.api("/project-chat/session/create", { method: "POST", body: JSON.stringify({ project: "demo", title: "Capacity" }) });
  const { session } = await created.json() as { session: { folder: string; id: string } };
  const status = { limit: 3, waiting: [join(session.folder, "apps"), `${session.folder}-other`], running: ["unrelated"] };
  const read = vi.spyOn(capacity, "capacityStatus").mockReturnValue(status);
  const save = vi.spyOn(capacity, "setCapacity").mockImplementation(limit => { status.limit = limit; });
  try {
    const path = "/test-capacity";
    for (const method of ["GET", "POST"]) {
      expect((await h.api(path, { method, headers: { Authorization: "" } })).status).toBe(401);
    }
    expect(await (await h.api(path)).json()).toEqual({ limit: 3, waiting: 2, running: 1 });
    const post = (limit: unknown) => h.api(path, { method: "POST", body: JSON.stringify({ limit }) });
    for (const invalid of [0, 65, 1.5, "3", null]) expect((await post(invalid)).status).toBe(400);
    expect(save).not.toHaveBeenCalled();
    expect(await (await post(64)).json()).toEqual({ limit: 64, waiting: 2, running: 1 });
    const list = async () => (await h.api("/project-chat/sessions?project=demo")).json();
    expect(await list()).toMatchObject({ sessions: expect.arrayContaining([expect.objectContaining({ id: session.id, waitingForTests: true })]) });
    // Waiting with no slot of its own: the row says how full the line is, in counts and never in paths.
    const waitingRow = { id: session.id, waitingForTests: true, testSlots: { inUse: 1, limit: 64 } };
    const first = await list();
    expect(first).toMatchObject({ sessions: expect.arrayContaining([expect.objectContaining(waitingRow)]) });
    expect(JSON.stringify(first)).not.toMatch(/unrelated|runningTests/);
    const settled = (check: (text: string) => void) =>
      vi.waitFor(async () => check(JSON.stringify(await list())), { timeout: 3000, interval: 300 });
    // The copy holds a slot (in a sub-folder) while a second command of its own is in line: it is testing.
    status.running = ["unrelated", join(session.folder, "apps", "ui")];
    await settled(text => {
      expect(text).toContain('"runningTests":true');
      expect(text).not.toMatch(/waitingForTests|testSlots/);
    });
    // A holder with nothing in line reads the same.
    status.waiting = [`${session.folder}-other`];
    await settled(text => expect(text).toContain('"runningTests":true'));
    status.running = [`${session.folder}-other`];
    await settled(text => expect(text).not.toMatch(/runningTests|waitingForTests|testSlots/));
    // A busy or unreadable ledger still returns the task list, without test state.
    status.waiting = [session.folder];
    await settled(text => expect(text).toContain("waitingForTests"));
    read.mockImplementation(() => { throw new Error("database is locked"); });
    await settled(text => {
      expect(text).toContain(session.id);
      expect(text).not.toMatch(/runningTests|waitingForTests|testSlots/);
    });
    // A remote test run holds zero local slots yet still marks the task row as running or waiting.
    read.mockReturnValue({ limit: 3, waiting: [], running: [] });
    const remote = { waiting: [session.folder], running: [] as string[] };
    const readRemote = vi.spyOn(capacity, "remoteStatus").mockReturnValue(remote);
    try {
      expect(await (await h.api(path)).json()).toEqual({ limit: 3, waiting: 0, running: 0 });
      await settled(text => {
        expect(text).toContain('"waitingForTests":true');
        expect(text).not.toMatch(/runningTests|testSlots/);
      });
      remote.waiting = [];
      remote.running = [join(session.folder, "apps", "bridge")];
      await settled(text => {
        expect(text).toContain('"runningTests":true');
        expect(text).not.toMatch(/waitingForTests|testSlots/);
      });
      expect(await (await h.api(path)).json()).toEqual({ limit: 3, waiting: 0, running: 0 });
    } finally {
      readRemote.mockRestore();
    }
  } finally {
    save.mockRestore();
    read.mockRestore();
  }
});

describe("ProjectChat account switching", () => {
  it("continues sequential turns on the verified fallback while one primary check is hung", async () => {
    const h = await startHarness();
    const policy = await h.accountStore.getPolicy();
    const claude = policy.policies.find((p) => p.provider === "claude")!;
    claude.automaticFallback = true;
    claude.fallbackOrder = ["claude_work"];
    await h.accountStore.savePolicy(policy, policy.revision);
    const stream = await h.openStream();
    let finish!: () => void;
    const hung = new Promise<void>((resolve) => { finish = resolve; });
    const check = vi.spyOn(enrollment, "checkAccount").mockReturnValue(hung);
    try {
      await stream.nextEvent();
      await h.accountStore.updateAccountHealth("claude_personal", {
        state: "temporary_failure", identityVerified: false, checkedAt: new Date().toISOString(),
      });
      for (let turn = 0; turn < 2; turn++) {
        const send = await h.api("/project-chat/send", {
          method: "POST", body: JSON.stringify({ project: "demo", text: "env", attachments: [] }),
        });
        expect(send.status).toBe(200);
        await stream.waitFor((e) => e.type === "turn" && e.state === "finished");
        expect(h.spawns.at(-1)?.env.CLAUDE_CONFIG_DIR).toBe(h.homes.claudeWork);
      }
      expect(check).toHaveBeenCalledOnce();
    } finally {
      finish();
      check.mockRestore();
      stream.close();
    }
  });

  it.each([
    ["temporary_failure", true, false, "claudePersonal"],
    ["login_required", true, false, "claudePersonal"],
    ["temporary_failure", false, false, "claudeWork"],
    ["login_required", true, true, "claudeWork"],
  ] as const)("rechecks a failed primary before routing a turn (%s, recovered %s, provider hold %s)", async (state, recovered, held, home) => {
    const h = await startHarness();
    const policy = await h.accountStore.getPolicy();
    const claude = policy.policies.find((p) => p.provider === "claude")!;
    claude.automaticFallback = true;
    claude.fallbackOrder = ["claude_work"];
    await h.accountStore.savePolicy(policy, policy.revision);
    const check = vi.spyOn(enrollment, "checkAccount").mockImplementation(async (deps, account) => {
      await enrollment.verifyAccount({
        ...deps, probe: async () => recovered
          ? { state: "ready", identityVerified: true }
          : { state: "temporary_failure", identityVerified: false },
      }, account);
    });
    const stream = await h.openStream();
    try {
      await stream.nextEvent();
      await h.accountStore.updateAccountHealth("claude_personal", {
        state, identityVerified: false, checkedAt: new Date(Date.now() - 1000).toISOString(),
        heldUntil: held ? new Date(Date.now() + 60_000).toISOString() : null,
      });
      const send = await h.api("/project-chat/send", {
        method: "POST", body: JSON.stringify({ project: "demo", text: "env", attachments: [] }),
      });
      expect(send.status).toBe(200);
      await stream.waitFor((e) => e.type === "turn" && e.state === "finished");
      expect(check.mock.calls.map(([, account]) => account.id)).toEqual(held ? [] : ["claude_personal"]);
      expect(h.spawns.at(-1)?.env.CLAUDE_CONFIG_DIR).toBe(h.homes[home]);
    } finally {
      check.mockRestore();
      stream.close();
    }
  });

  it("uses the first healthy fallback for both chat and terminal defaults and returns to a recovered primary", async () => {
    const h = await startHarness();
    const policy = await h.accountStore.getPolicy();
    const claude = policy.policies.find((p) => p.provider === "claude")!;
    claude.automaticFallback = true;
    claude.fallbackOrder = ["claude_work_2", "claude_work"];
    await h.accountStore.savePolicy(policy, policy.revision);
    await h.accountStore.updateAccountHealth("claude_personal", { state: "exhausted" });
    expect(await (await h.api("/accounts")).json()).toMatchObject({ launchAccounts: { claude: "claude_work" } });
    const stream = await h.openStream();
    try {
      await stream.nextEvent();
      for (const home of [h.homes.claudeWork, h.homes.claudePersonal]) {
        const send = await h.api("/project-chat/send", {
          method: "POST", body: JSON.stringify({ project: "demo", text: "env", attachments: [] }),
        });
        expect(send.status).toBe(200);
        await stream.waitFor((e) => e.type === "turn" && e.state === "finished");
        expect(h.spawns.at(-1)?.env.CLAUDE_CONFIG_DIR).toBe(home);
        expect(h.spawns.at(-1)?.resumeId).toBeUndefined();
        await h.accountStore.updateAccountHealth("claude_personal", { state: "ready" });
      }
      expect((await h.accountStore.getPolicy()).policies).toEqual(policy.policies);
    } finally {
      stream.close();
    }
  });

  it("runs a chat, a task, a review and parallel plan steps on the global account, whatever an earlier version saved for the project", async () => {
    let reviewing = false;
    // The row an earlier version left: this project pinned to the account that is no longer the primary.
    const h = await startHarness({
      gitInit: true,
      projectSettings: { accounts: { claude: "claude_personal" }, terminalShell: "pwsh" },
      fakeModel: () => (reviewing ? "fake-reviewer" : undefined),
    });
    await h.switchPrimary("claude", "claude_work");
    const onlyGlobal = (from: number, atLeast: number) => {
      const homes = h.spawns.slice(from).map((s) => s.env.CLAUDE_CONFIG_DIR);
      expect(homes.length).toBeGreaterThanOrEqual(atLeast);
      expect(new Set(homes)).toEqual(new Set([h.homes.claudeWork]));
    };
    const turn = async (session?: string) => {
      const stream = await h.openStream(session);
      try {
        const first = await stream.nextEvent();
        const res = await h.api("/project-chat/send", {
          method: "POST", body: JSON.stringify({ project: "demo", ...(session ? { session } : {}), text: "env", attachments: [] }),
        });
        expect(res.status).toBe(200);
        await stream.waitFor((e) => e.type === "turn" && e.state === "finished");
        return first;
      } finally {
        stream.close();
      }
    };
    const createTask = async (body: Record<string, unknown>) => {
      const res = await h.api("/project-chat/session/create", { method: "POST", body: JSON.stringify({ project: "demo", ...body }) });
      expect(res.status).toBe(200);
      return ((await res.json()) as { session: { id: string; folder: string } }).session;
    };

    // Project Chat.
    const snapshot = await turn();
    onlyGlobal(0, 1);

    // A task.
    const task = await createTask({ title: "Pinned project task" });
    let mark = h.spawns.length;
    await turn(task.id);
    onlyGlobal(mark, 1);

    // Its review.
    const git = (args: string[]) => execFileSync("git", args, { cwd: task.folder, stdio: "pipe" });
    writeFileSync(join(task.folder, "README.md"), "# Demo, changed\n", "utf8");
    git(["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-am", "change"]);
    const model = snapshot.type === "snapshot" ? snapshot.models.find((m) => m.id.startsWith("claude:"))?.id : undefined;
    expect(model).toBeTruthy();
    mark = h.spawns.length;
    reviewing = true;
    const started = await h.api("/project-chat/review/start", {
      method: "POST", body: JSON.stringify({ project: "demo", session: task.id, model }),
    });
    expect(started.status).toBe(200);
    await expect.poll(async () => {
      const res = await h.api(`/project-chat/review?project=demo&session=${task.id}`);
      return ((await res.json()) as { latest?: { status?: string } }).latest?.status;
    }, { timeout: 15_000 }).toBe("completed");
    reviewing = false;
    onlyGlobal(mark, 1);

    // Parallel plan steps, each in its own copy.
    const plan = await createTask({
      title: "Pinned project plan",
      planSteps: ["a", "b"].map((id) => ({ id, title: `Part ${id}`, prompt: `Do part ${id}`, dependsOn: [] })),
    });
    mark = h.spawns.length;
    const startPlan = await h.api("/project-chat/plan/start", { method: "POST", body: JSON.stringify({ project: "demo", session: plan.id }) });
    expect(startPlan.status).toBe(200);
    await expect.poll(async () => {
      const res = await h.api("/project-chat/sessions?project=demo");
      const { sessions } = (await res.json()) as { sessions: { id: string; plan?: { state: string } }[] };
      return sessions.find((s) => s.id === plan.id)?.plan?.state;
    }, { timeout: 20_000 }).toBe("completed");
    onlyGlobal(mark, 2);

    // Nothing above rewrote the row. Saving an unrelated setting succeeds and leaves the pin out.
    expect(h.projectRow().project_settings).toEqual({ accounts: { claude: "claude_personal" }, terminalShell: "pwsh" });
    const saved = await h.api("/projects/settings?project=demo", { method: "PATCH", body: JSON.stringify({ reviewLane: "deep" }) });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ terminalShell: "pwsh", reviewLane: "deep" });
    expect(h.projectRow().project_settings).toEqual({ terminalShell: "pwsh", reviewLane: "deep" });
  }, 60_000);

  it("switches an open Claude chat to the newly selected account without resuming the old account session", async () => {
    const h = await startHarness();
    const stream = await h.openStream();
    try {
      const initialSnap = await stream.nextEvent();
      expect(initialSnap.type).toBe("snapshot");

      // Turn 1: runs under claude_personal.
      const send1 = await h.api("/project-chat/send", {
        method: "POST",
        body: JSON.stringify({ project: "demo", text: "env", attachments: [] }),
      });
      expect(send1.status).toBe(200);
      const events1 = await stream.waitFor((e) => e.type === "turn" && e.state === "finished");
      const reply1 = events1.find((e) => e.type === "message" && e.message.role === "assistant");
      expect(reply1 && reply1.type === "message" ? reply1.message.text : "").toContain(h.homes.claudePersonal);
      expect(h.spawns).toHaveLength(1);
      expect(h.spawns[0]!.env.CLAUDE_CONFIG_DIR).toBe(h.homes.claudePersonal);
      expect(h.spawns[0]!.env.CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-ant-oat-personal-token");

      // Turn 2 without switching accounts: reuses the live driver (still 1 spawn).
      const send2 = await h.api("/project-chat/send", {
        method: "POST",
        body: JSON.stringify({ project: "demo", text: "env", attachments: [] }),
      });
      expect(send2.status).toBe(200);
      await stream.waitFor((e) => e.type === "turn" && e.state === "finished");
      expect(h.spawns).toHaveLength(1);

      // Switch Claude primary account in Settings -> Accounts to claude_work.
      await h.switchPrimary("claude", "claude_work");

      // Turn 3: must spawn a fresh CLI under claude_work, with no stale resumeId from claude_personal.
      const send3 = await h.api("/project-chat/send", {
        method: "POST",
        body: JSON.stringify({ project: "demo", text: "hello after switch", attachments: [] }),
      });
      expect(send3.status).toBe(200);
      const events3 = await stream.waitFor((e) => e.type === "turn" && e.state === "finished");
      expect(h.spawns).toHaveLength(2);
      expect(h.spawns[1]!.provider).toBe("claude");
      expect(h.spawns[1]!.env.CLAUDE_CONFIG_DIR).toBe(h.homes.claudeWork);
      expect(h.spawns[1]!.env.CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-ant-oat-work-token");
      expect(h.spawns[1]!.resumeId).toBeUndefined();
      // Transcript from prior turns is preserved across the account switch and includes a notice naming both accounts.
      const snapAfterSwitch = events3.find((e) => e.type === "snapshot");
      expect(snapAfterSwitch && snapAfterSwitch.type === "snapshot" ? snapAfterSwitch.messages.length : 0).toBeGreaterThanOrEqual(4);
      const notices = snapAfterSwitch && snapAfterSwitch.type === "snapshot"
        ? snapAfterSwitch.messages.filter((m) => m.role === "notice").map((m) => m.text)
        : [];
      expect(notices.some((text) => /Personal/.test(text) && /Work/.test(text))).toBe(true);
    } finally {
      stream.close();
    }
  });

  it("switches an open Codex chat to the newly selected account without resuming the old thread", async () => {
    const h = await startHarness();
    const stream = await h.openStream();
    try {
      const snap = await stream.nextEvent();
      expect(snap.type).toBe("snapshot");
      const codexModel = snap.type === "snapshot" ? snap.models.find((m) => m.id.startsWith("codex:"))?.id : undefined;
      expect(codexModel).toBeTruthy();

      const switchModelRes = await h.api("/project-chat/model", {
        method: "POST",
        body: JSON.stringify({ project: "demo", model: codexModel }),
      });
      expect(switchModelRes.status).toBe(200);
      await stream.waitFor((e) => e.type === "snapshot");

      // Turn 1 under codex_personal.
      const send1 = await h.api("/project-chat/send", {
        method: "POST",
        body: JSON.stringify({ project: "demo", text: "hi codex", attachments: [] }),
      });
      expect(send1.status).toBe(200);
      const events1 = await stream.waitFor((e) => e.type === "turn" && e.state === "finished");
      const reply1 = events1.find((e) => e.type === "message" && e.message.role === "assistant");
      expect(reply1 && reply1.type === "message" ? reply1.message.text : "").toContain(h.homes.codexPersonal);
      const codexSpawnsBefore = h.spawns.filter((s) => s.provider === "codex");
      expect(codexSpawnsBefore).toHaveLength(1);
      expect(codexSpawnsBefore[0]!.env.CODEX_HOME).toBe(h.homes.codexPersonal);

      // Switch Codex primary account to codex_work_1.
      await h.switchPrimary("codex", "codex_work_1");

      // Turn 2 must restart Codex under codex_work_1 with no stale resumeId.
      const send2 = await h.api("/project-chat/send", {
        method: "POST",
        body: JSON.stringify({ project: "demo", text: "hi codex work1", attachments: [] }),
      });
      expect(send2.status).toBe(200);
      const events2 = await stream.waitFor((e) => e.type === "turn" && e.state === "finished");
      const reply2 = events2.find((e) => e.type === "message" && e.message.role === "assistant");
      expect(reply2 && reply2.type === "message" ? reply2.message.text : "").toContain(h.homes.codexWork1);
      const codexSpawnsAfter = h.spawns.filter((s) => s.provider === "codex");
      expect(codexSpawnsAfter).toHaveLength(2);
      expect(codexSpawnsAfter[1]!.env.CODEX_HOME).toBe(h.homes.codexWork1);
      expect(codexSpawnsAfter[1]!.env.CODEX_ACCOUNT_ID).toBe("codex_work_1");
      expect(codexSpawnsAfter[1]!.resumeId).toBeUndefined();
    } finally {
      stream.close();
    }
  });

  it("does not interrupt an in-flight turn on account switch and applies the new account on the next turn", async () => {
    const h = await startHarness();
    const stream = await h.openStream();
    try {
      await stream.nextEvent();

      const sendWait = await h.api("/project-chat/send", {
        method: "POST",
        body: JSON.stringify({ project: "demo", text: "wait", attachments: [] }),
      });
      expect(sendWait.status).toBe(200);
      const startEvents = await stream.waitFor((e) => e.type === "message" && e.message.role === "assistant");
      const runningTurn = startEvents.find((e) => e.type === "turn" && e.state === "running");
      const turnId = runningTurn && runningTurn.type === "turn" ? runningTurn.turnId : "";
      expect(turnId).toBeTruthy();

      // Switch account mid-turn and open a second stream: must not kill the active turn.
      await h.switchPrimary("claude", "claude_work");
      const stream2 = await h.openStream();
      try {
        const snap2 = await stream2.nextEvent();
        expect(snap2.type).toBe("snapshot");
        if (snap2.type === "snapshot") expect(snap2.turnId).toBe(turnId);
        expect(h.spawns).toHaveLength(1);
      } finally {
        stream2.close();
      }

      // Cancel the in-flight turn, then send a new message: the new turn picks up claude_work.
      const cancelRes = await h.api("/project-chat/cancel", {
        method: "POST",
        body: JSON.stringify({ project: "demo", turnId }),
      });
      expect(cancelRes.status).toBe(200);
      await stream.waitFor((e) => e.type === "turn" && e.state === "interrupted");

      const sendAfter = await h.api("/project-chat/send", {
        method: "POST",
        body: JSON.stringify({ project: "demo", text: "after cancel", attachments: [] }),
      });
      expect(sendAfter.status).toBe(200);
      await stream.waitFor((e) => e.type === "turn" && e.state === "finished");
      expect(h.spawns).toHaveLength(2);
      expect(h.spawns[1]!.env.CLAUDE_CONFIG_DIR).toBe(h.homes.claudeWork);
      expect(h.spawns[1]!.resumeId).toBeUndefined();
    } finally {
      stream.close();
    }
  });

  it("drops a legacy persisted sessionId without accountId when switching accounts before opening", async () => {
    const h = await startHarness({
      initialStore: {
        demo: {
          provider: "claude",
          model: "claude:claude-opus-5-5",
          sessionId: "legacy-personal-session",
          messages: [
            { id: "u1", role: "user", text: "Earlier question" },
            { id: "a1", role: "assistant", text: "Earlier answer" },
          ],
        },
      },
    });

    // Switch account before opening the chat.
    await h.switchPrimary("claude", "claude_work");

    const stream = await h.openStream();
    try {
      await stream.nextEvent();
      const sendRes = await h.api("/project-chat/send", {
        method: "POST",
        body: JSON.stringify({ project: "demo", text: "next question", attachments: [] }),
      });
      expect(sendRes.status).toBe(200);
      await stream.waitFor((e) => e.type === "turn" && e.state === "finished");
      expect(h.spawns).toHaveLength(1);
      expect(h.spawns[0]!.env.CLAUDE_CONFIG_DIR).toBe(h.homes.claudeWork);
      expect(h.spawns[0]!.resumeId).toBeUndefined();
    } finally {
      stream.close();
    }
  });

  it("starts a saved Codex chat's CLI on the newly selected account behind its saved conversation, with the notice and the handoff brief", async () => {
    const h = await startHarness({
      initialStore: {
        demo: {
          provider: "codex",
          model: "codex:gpt-6.3-astra",
          accountId: "codex_personal",
          sessionId: "thread-on-personal",
          messages: [
            { id: "u1", role: "user", text: "Earlier question" },
            { id: "a1", role: "assistant", text: "Earlier answer" },
          ],
        },
      },
    });
    await h.switchPrimary("codex", "codex_work_1");

    const stream = await h.openStream();
    try {
      // Shown as it was saved, before any CLI is chosen or started.
      const saved = await stream.nextEvent();
      expect(saved.type === "snapshot" && saved.messages.map(({ text }) => text)).toEqual(["Earlier question", "Earlier answer"]);
      // The CLI then starts on the selected account, as a new session: the other account's thread is not asked for.
      // Only the line the start wrote is sent after it: the conversation does not travel twice.
      const after = await stream.waitFor((e) => e.type === "message");
      expect(after.map((e) => e.type)).toEqual(["message"]);
      const said = after.at(-1)!;
      expect(said.type === "message" && [said.message.role, said.mode]).toEqual(["notice", "replace"]);
      expect(said.type === "message" && said.message.text)
        .toMatch(/^Switched account from .+ to .+\. Starting a new CLI session with a handoff brief\.$/);
      expect(h.spawns).toHaveLength(1);
      expect(h.spawns[0]!.env.CODEX_HOME).toBe(h.homes.codexWork1);
      expect(h.spawns[0]!.resumeId).toBeUndefined();

      const sendRes = await h.api("/project-chat/send", {
        method: "POST",
        body: JSON.stringify({ project: "demo", text: "[fake:echo-prompt] next question", attachments: [] }),
      });
      expect(sendRes.status).toBe(200);
      const events = await stream.waitFor((e) => e.type === "turn" && e.state === "finished");
      const reply = events.filter((e) => e.type === "message" && e.message.role === "assistant").at(-1);
      const text = reply && reply.type === "message" ? reply.message.text : "";
      expect(text).toContain(`HOME=${h.homes.codexWork1}`);
      expect(text).toContain("Continuing this conversation in a new CLI session. Prior messages:");
      expect(text).toContain("Earlier answer");
      expect(h.spawns).toHaveLength(1);
    } finally {
      stream.close();
    }
  });

  it("moves an open task to the new primary on normal send, model change, and plan Retry step with handoff brief and notice", async () => {
    const h = await startHarness({ gitInit: true });

    // 1. Task with normal send after primary switch.
    const create1 = await h.api("/project-chat/session/create", {
      method: "POST",
      body: JSON.stringify({ project: "demo", title: "Account switch task" }),
    });
    expect(create1.status).toBe(200);
    const { session: task1 } = (await create1.json()) as { session: { id: string } };
    const stream1 = await h.openStream(task1.id);
    try {
      await stream1.nextEvent();
      const send1 = await h.api("/project-chat/send", {
        method: "POST",
        body: JSON.stringify({ project: "demo", session: task1.id, text: "first turn on personal", attachments: [] }),
      });
      expect(send1.status).toBe(200);
      await stream1.waitFor((e) => e.type === "turn" && e.state === "finished");
      expect(h.spawns.at(-1)?.env.CLAUDE_CONFIG_DIR).toBe(h.homes.claudePersonal);

      await h.switchPrimary("claude", "claude_work");

      const send2 = await h.api("/project-chat/send", {
        method: "POST",
        body: JSON.stringify({ project: "demo", session: task1.id, text: "[fake:echo-prompt] second turn", attachments: [] }),
      });
      expect(send2.status).toBe(200);
      const events2 = await stream1.waitFor((e) => e.type === "turn" && e.state === "finished");
      expect(h.spawns.at(-1)?.env.CLAUDE_CONFIG_DIR).toBe(h.homes.claudeWork);
      expect(h.spawns.at(-1)?.resumeId).toBeUndefined();
      const snap2 = events2.find((e) => e.type === "snapshot");
      const switchNotices = snap2 && snap2.type === "snapshot"
        ? snap2.messages.filter((m) => m.role === "notice").map((m) => m.text)
        : [];
      expect(switchNotices.some((t) => /Personal/.test(t) && /Work/.test(t))).toBe(true);
      const reply2 = events2.find((e) => e.type === "message" && e.message.role === "assistant");
      const replyText2 = reply2 && reply2.type === "message" ? reply2.message.text : "";
      expect(replyText2).toContain("## Handoff Brief");
      expect(replyText2).toContain(h.homes.claudeWork);
    } finally {
      stream1.close();
    }

    // 2. Task with same-provider model change after primary switch back to personal.
    const create2 = await h.api("/project-chat/session/create", {
      method: "POST",
      body: JSON.stringify({ project: "demo", title: "Model change after account switch" }),
    });
    expect(create2.status).toBe(200);
    const { session: task2 } = (await create2.json()) as { session: { id: string } };
    const stream2 = await h.openStream(task2.id);
    try {
      const initial2 = await stream2.nextEvent();
      const claudeModels = initial2.type === "snapshot"
        ? initial2.models.filter((m) => m.id.startsWith("claude:"))
        : [];
      const altModel = claudeModels.find((m) => initial2.type === "snapshot" && m.id !== initial2.model)?.id;
      expect(altModel).toBeTruthy();

      const first = await h.api("/project-chat/send", {
        method: "POST",
        body: JSON.stringify({ project: "demo", session: task2.id, text: "turn on work", attachments: [] }),
      });
      expect(first.status).toBe(200);
      await stream2.waitFor((e) => e.type === "turn" && e.state === "finished");
      expect(h.spawns.at(-1)?.env.CLAUDE_CONFIG_DIR).toBe(h.homes.claudeWork);

      await h.switchPrimary("claude", "claude_personal");

      const modelRes = await h.api("/project-chat/model", {
        method: "POST",
        body: JSON.stringify({ project: "demo", session: task2.id, model: altModel }),
      });
      expect(modelRes.status).toBe(200);
      const modelEvents = await stream2.waitFor((e) => e.type === "model");
      const snapAfterModel = modelEvents.find((e) => e.type === "snapshot");
      const noticesAfterModel = snapAfterModel && snapAfterModel.type === "snapshot"
        ? snapAfterModel.messages.filter((m) => m.role === "notice").map((m) => m.text)
        : [];
      expect(noticesAfterModel.some((t) => /Work/.test(t) && /Personal/.test(t))).toBe(true);

      const nextTurn = await h.api("/project-chat/send", {
        method: "POST",
        body: JSON.stringify({ project: "demo", session: task2.id, text: "[fake:echo-prompt] after model change", attachments: [] }),
      });
      expect(nextTurn.status).toBe(200);
      const nextEvents = await stream2.waitFor((e) => e.type === "turn" && e.state === "finished");
      expect(h.spawns.at(-1)?.env.CLAUDE_CONFIG_DIR).toBe(h.homes.claudePersonal);
      expect(h.spawns.at(-1)?.resumeId).toBeUndefined();
      const nextReply = nextEvents.find((e) => e.type === "message" && e.message.role === "assistant");
      const nextReplyText = nextReply && nextReply.type === "message" ? nextReply.message.text : "";
      expect(nextReplyText).toContain("## Handoff Brief");
      expect(nextReplyText).toContain("Switched account from Work to Personal");
    } finally {
      stream2.close();
    }
  });
});

/** How each kind of account failure is asked of the fake CLI, and what it leaves on the account. */
const KINDS = [
  { marker: "payment", state: "payment_required", words: ACCOUNT_FAILURE_WORDS.payment },
  { marker: "limit", state: "exhausted", words: ACCOUNT_FAILURE_WORDS.usage_limit },
  { marker: "login", state: "login_required", words: ACCOUNT_FAILURE_WORDS.signed_out },
] as const;

describe("account rollover in the middle of work", () => {
  type Harness = Awaited<ReturnType<typeof startHarness>>;
  type Message = { id: string; role: string; text: string; status?: string };

  /** Personal is the primary; `order` is what may be used automatically after it. */
  async function allowFallback(h: Harness, order: string[] = ["claude_work"], provider: "claude" | "codex" = "claude") {
    const policy = await h.accountStore.getPolicy();
    const row = policy.policies.find((p) => p.provider === provider)!;
    row.automaticFallback = true;
    row.fallbackOrder = order as typeof row.fallbackOrder;
    await h.accountStore.savePolicy(policy, policy.revision);
  }
  async function messagesOf(h: Harness, session?: string): Promise<Message[]> {
    const stream = await h.openStream(session);
    try {
      const snap = await stream.nextEvent();
      return snap.type === "snapshot" ? (snap.messages as Message[]) : [];
    } finally {
      stream.close();
    }
  }
  /** Sends one message and waits for its turn to end; answers how it ended. */
  async function turn(h: Harness, text: string, session?: string) {
    const stream = await h.openStream(session);
    try {
      await stream.nextEvent();
      const res = await h.api("/project-chat/send", {
        method: "POST", body: JSON.stringify({ project: "demo", ...(session ? { session } : {}), text, attachments: [] }),
      });
      expect(res.status).toBe(200);
      const events = await stream.waitFor((e) => e.type === "turn" && (e.state === "finished" || e.state === "failed" || e.state === "interrupted"), 15_000);
      const last = events.at(-1)!;
      return { state: last.type === "turn" ? last.state : "", events };
    } finally {
      stream.close();
    }
  }
  async function createTask(h: Harness, body: Record<string, unknown>) {
    const res = await h.api("/project-chat/session/create", { method: "POST", body: JSON.stringify({ project: "demo", ...body }) });
    expect(res.status).toBe(200);
    return ((await res.json()) as { session: { id: string; folder: string } }).session;
  }
  async function planOf(h: Harness, id: string) {
    const res = await h.api("/project-chat/sessions?project=demo");
    const { sessions } = (await res.json()) as { sessions: { id: string; plan?: { state: string; steps: { status: string; error?: string }[] } }[] };
    return sessions.find((s) => s.id === id)?.plan;
  }
  const homesOf = (h: Harness, from = 0) => h.spawns.slice(from).map((s) => s.env.CLAUDE_CONFIG_DIR);
  const stateOf = async (h: Harness, id: string) => (await h.accountStore.getAccounts()).find((a) => a.id === id)?.state;
  const rolledNotices = (messages: Message[]) => messages.filter((m) => m.role === "notice" && /Carrying on with account Work/.test(m.text));

  describe.each(KINDS)("when the account answers with a $marker failure", ({ marker, state, words }) => {
    const ask = `[fake:acct-${marker}] [fake:acct-edit] [fake:echo-prompt] do the thing`;

    it.each(["chat", "task"] as const)("carries a %s turn on with the next account: one message, one notice, the work kept", async (where) => {
      const h = await startHarness({ gitInit: true });
      await allowFallback(h);
      const task = where === "task" ? await createTask(h, { title: "Rollover task" }) : undefined;
      const { state: ended } = await turn(h, ask, task?.id);
      expect(ended).toBe("finished");
      // Each account was asked once: the one that failed, then the one that took over.
      expect(homesOf(h)).toEqual([h.homes.claudePersonal, h.homes.claudeWork]);
      expect(await stateOf(h, "claude_personal")).toBe(state);
      expect(await stateOf(h, "claude_work")).toBe("ready");

      const messages = await messagesOf(h, task?.id);
      // The person's message is there once, and one notice says who stopped, why and who took over.
      expect(messages.filter((m) => m.role === "user" && m.text.includes("do the thing"))).toHaveLength(1);
      const notices = rolledNotices(messages);
      expect(notices).toHaveLength(1);
      expect(notices[0]!.text).toContain(`Account Personal ${words}`);
      expect(messages.some((m) => /Switched account/.test(m.text))).toBe(false);
      // The CLI's own sentence about the account is not left behind as a reply.
      expect(messages.some((m) => m.role === "assistant" && /hit your Fable limit|can't use your Claude subscription|Failed to authenticate/.test(m.text))).toBe(false);
      // What the first session said and did is kept, and the new session is told to go on from it.
      expect(messages.some((m) => m.role === "assistant" && m.text.includes("Started the work"))).toBe(true);
      const reply = messages.filter((m) => m.role === "assistant").at(-1)!.text;
      expect(reply).toContain(`HOME=${h.homes.claudeWork}`);
      expect(reply).toContain("stopped partway");
      expect(reply).toContain("do not redo finished work");
      expect(reply).toContain("Started the work");
      expect(reply).toContain("do the thing");
      const folder = task?.folder ?? dirname(h.homes.claudePersonal).replace(/homes$/, "proj");
      expect(readFileSync(join(folder, "rollover-edit.txt"), "utf8")).toBe("made-by:.claude\n");
    }, 30_000);

    it("keeps a sequential plan running: the step is done, not failed", async () => {
      const h = await startHarness({ gitInit: true });
      await allowFallback(h);
      const task = await createTask(h, {
        title: "Sequential rollover",
        planSteps: [{ title: "Step one", prompt: ask }, { title: "Step two", prompt: "do step two" }],
      });
      const start = await h.api("/project-chat/plan/start", { method: "POST", body: JSON.stringify({ project: "demo", session: task.id }) });
      expect(start.status).toBe(200);
      await expect.poll(async () => (await planOf(h, task.id))?.state, { timeout: 25_000 }).toBe("completed");
      expect((await planOf(h, task.id))!.steps.map((s) => s.status)).toEqual(["done", "done"]);
      expect(homesOf(h)[0]).toBe(h.homes.claudePersonal);
      expect(new Set(homesOf(h, 1))).toEqual(new Set([h.homes.claudeWork]));
      expect(await stateOf(h, "claude_personal")).toBe(state);
      const messages = await messagesOf(h, task.id);
      expect(rolledNotices(messages)).toHaveLength(1);
      expect(messages.some((m) => m.status === "failed")).toBe(false);
      expect(readFileSync(join(task.folder, "rollover-edit.txt"), "utf8")).toBe("made-by:.claude\n");
    }, 40_000);

    it("keeps parallel plan steps running when they fail on the same account at once", async () => {
      const h = await startHarness({ gitInit: true });
      await allowFallback(h);
      const task = await createTask(h, {
        title: "Parallel rollover",
        planSteps: ["a", "b"].map((id) => ({ id, title: `Part ${id}`, prompt: `[fake:acct-${marker}] [fake:echo-prompt] do part ${id}`, dependsOn: [] })),
      });
      const start = await h.api("/project-chat/plan/start", { method: "POST", body: JSON.stringify({ project: "demo", session: task.id }) });
      expect(start.status).toBe(200);
      await expect.poll(async () => (await planOf(h, task.id))?.state, { timeout: 30_000 }).toBe("completed");
      expect((await planOf(h, task.id))!.steps.map((s) => s.status)).toEqual(["done", "done"]);
      // Only the account that failed is marked; the one that took both steps over is untouched.
      expect(await stateOf(h, "claude_personal")).toBe(state);
      expect(await stateOf(h, "claude_work")).toBe("ready");
      expect(homesOf(h)).toContain(h.homes.claudePersonal);
      expect(homesOf(h).filter((home) => home === h.homes.claudeWork).length).toBeGreaterThanOrEqual(2);
      const messages = await messagesOf(h, task.id);
      expect(rolledNotices(messages).length).toBeGreaterThanOrEqual(1);
      expect(messages.some((m) => m.status === "failed")).toBe(false);
    }, 45_000);

    it("reviews with the same model on the next account before another model is offered", async () => {
      let reviewing = false;
      const h = await startHarness({ gitInit: true, fakeModel: () => (reviewing ? "fake-reviewer" : undefined) });
      await allowFallback(h);
      // The task's title is part of what a reviewer is sent, which is how the fake CLI is told to fail.
      const task = await createTask(h, { title: `[fake:acct-${marker}] Reviewed task` });
      const git = (args: string[]) => execFileSync("git", args, { cwd: task.folder, stdio: "pipe" });
      writeFileSync(join(task.folder, "README.md"), "# Demo, changed\n", "utf8");
      git(["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-am", "change"]);
      const stream = await h.openStream();
      const snap = await stream.nextEvent();
      stream.close();
      const model = snap.type === "snapshot" ? snap.models.find((m) => m.id.startsWith("claude:"))?.id : undefined;
      expect(model).toBeTruthy();
      reviewing = true;
      const mark = h.spawns.length;
      const started = await h.api("/project-chat/review/start", { method: "POST", body: JSON.stringify({ project: "demo", session: task.id, model }) });
      expect(started.status).toBe(200);
      type Review = { latest?: { status?: string; verdict?: string; model?: string; error?: string; messages?: Message[] }; nextFallbackModel?: string };
      const review = async () => (await (await h.api(`/project-chat/review?project=demo&session=${task.id}`)).json()) as Review;
      await expect.poll(async () => (await review()).latest?.status, { timeout: 20_000 }).not.toBe("running");
      const done = await review();
      expect(done.latest).toMatchObject({ status: "completed", verdict: "approve", model });
      expect(done.nextFallbackModel).toBeFalsy();
      expect(homesOf(h, mark)).toEqual([h.homes.claudePersonal, h.homes.claudeWork]);
      expect(h.spawns.slice(mark).map((s) => s.modelId)).toEqual([h.spawns[mark]!.modelId, h.spawns[mark]!.modelId]);
      expect(rolledNotices(done.latest?.messages ?? [])).toHaveLength(1);
      expect(await stateOf(h, "claude_personal")).toBe(state);
    }, 40_000);
  });

  it("moves a turn over when the CLI says the limit as an ordinary reply", async () => {
    const h = await startHarness();
    await allowFallback(h);
    const { state } = await turn(h, "[fake:acct-limit-reply] [fake:echo-prompt] do the thing");
    expect(state).toBe("finished");
    expect(homesOf(h)).toEqual([h.homes.claudePersonal, h.homes.claudeWork]);
    const messages = await messagesOf(h);
    expect(messages.some((m) => m.role === "assistant" && /^You've hit your/.test(m.text))).toBe(false);
    expect(rolledNotices(messages)).toHaveLength(1);
    expect(rolledNotices(messages)[0]!.text).toMatch(/resets/);
    expect(await stateOf(h, "claude_personal")).toBe("exhausted");
  }, 20_000);

  it("resumes the same Claude session under the next account when its saved session can be carried over", async () => {
    const h = await startHarness();
    await allowFallback(h);
    const { state } = await turn(h, "[fake:acct-session] [fake:acct-payment] do the thing");
    expect(state).toBe("finished");
    expect(homesOf(h)).toEqual([h.homes.claudePersonal, h.homes.claudeWork]);
    expect(h.spawns[1]!.resumeId).toMatch(/^claude-sess-/);
    const messages = await messagesOf(h);
    const reply = messages.filter((m) => m.role === "assistant").at(-1)!.text;
    expect(reply).toContain(`CARRIED RESUME=${h.spawns[1]!.resumeId} FILE=yes HOME=${h.homes.claudeWork}`);
    // The session already holds the request: it is told to carry on, not handed the conversation again.
    expect(reply).not.toContain("## Handoff Brief");
    expect(reply).not.toContain("do the thing");
    expect(messages.filter((m) => m.role === "user")).toHaveLength(1);
  }, 20_000);

  it("moves a Codex turn to the next Codex account on its usage limit", async () => {
    const h = await startHarness();
    await allowFallback(h, ["codex_work_1"], "codex");
    const stream = await h.openStream();
    try {
      const snap = await stream.nextEvent();
      const codexModel = snap.type === "snapshot" ? snap.models.find((m) => m.id.startsWith("codex:"))?.id : undefined;
      expect((await h.api("/project-chat/model", { method: "POST", body: JSON.stringify({ project: "demo", model: codexModel }) })).status).toBe(200);
      await stream.waitFor((e) => e.type === "snapshot");
    } finally {
      stream.close();
    }
    const { state } = await turn(h, "[fake:acct-limit] [fake:acct-edit] [fake:echo-prompt] do the thing");
    expect(state).toBe("finished");
    expect(h.spawns.filter((s) => s.provider === "codex").map((s) => s.env.CODEX_HOME)).toEqual([h.homes.codexPersonal, h.homes.codexWork1]);
    expect(await stateOf(h, "codex_personal")).toBe("exhausted");
    const messages = await messagesOf(h);
    expect(messages.filter((m) => m.role === "notice" && /Carrying on with account Codex Work 1/.test(m.text))).toHaveLength(1);
    expect(messages.filter((m) => m.role === "assistant").at(-1)!.text).toContain("stopped partway");
  }, 20_000);

  it("stops once, naming each account and why, when no account is left; only then is the task's automation told", async () => {
    const h = await startHarness({ gitInit: true });
    await allowFallback(h);
    const task = await createTask(h, { title: "Nothing left" });
    const { state } = await turn(h, "[fake:acct-all] [fake:acct-limit] do the thing", task.id);
    expect(state).toBe("failed");
    // Each account was asked once, in order, and not again.
    expect(homesOf(h)).toEqual([h.homes.claudePersonal, h.homes.claudeWork]);
    const messages = await messagesOf(h, task.id);
    const out = messages.filter((m) => m.text.includes(NO_ACCOUNT_LEFT));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ role: "notice", status: "failed" });
    expect(out[0]!.text).toMatch(/Personal reached its usage limit, and resets .*Work reached its usage limit, and resets /);
    expect(await stateOf(h, "claude_personal")).toBe("exhausted");
    expect(await stateOf(h, "claude_work")).toBe("exhausted");
    const store = JSON.parse(readFileSync(join(dirname(h.accountStore.policyFilePath), "..", "project-chat.json"), "utf8")) as Record<string, { lastTurn?: { outcome: string; usageLimit?: string } }>;
    const row = Object.values(store).find((r) => r.lastTurn);
    expect(row?.lastTurn).toMatchObject({ outcome: "failed" });
    expect(await (await h.api("/project-chat/sessions?project=demo")).json())
      .toMatchObject({ sessions: expect.arrayContaining([expect.objectContaining({ id: task.id, lastReplyEnded: "failed" })]) });
    expect(row?.lastTurn?.usageLimit).toContain(NO_ACCOUNT_LEFT);
  }, 30_000);

  it("stops a plan with one message when no account is left for its step", async () => {
    const h = await startHarness({ gitInit: true });
    await allowFallback(h);
    const task = await createTask(h, {
      title: "Plan with nothing left",
      planSteps: [{ title: "Step one", prompt: "[fake:acct-all] [fake:acct-payment] do step one" }, { title: "Step two", prompt: "do step two" }],
    });
    await h.api("/project-chat/plan/start", { method: "POST", body: JSON.stringify({ project: "demo", session: task.id }) });
    await expect.poll(async () => (await planOf(h, task.id))?.state, { timeout: 25_000 }).toBe("failed");
    expect(homesOf(h)).toEqual([h.homes.claudePersonal, h.homes.claudeWork]);
    const messages = await messagesOf(h, task.id);
    expect(messages.filter((m) => /Personal was refused.*Work was refused/.test(m.text))).toHaveLength(1);
  }, 40_000);

  it("does not move a turn for a failure that is not the account's", async () => {
    const h = await startHarness();
    await allowFallback(h);
    const { state, events } = await turn(h, "[fake:acct-overloaded] do the thing");
    expect(state).toBe("failed");
    expect(events.some((e) => e.type === "error" && /529 Overloaded/.test(e.message))).toBe(true);
    expect(homesOf(h)).toEqual([h.homes.claudePersonal]);
    expect(await stateOf(h, "claude_personal")).toBe("ready");
    expect((await messagesOf(h)).some((m) => /Carrying on|No account is left/.test(m.text))).toBe(false);
  }, 20_000);

  it("never moves to an account that is set to Manual only", async () => {
    const h = await startHarness();
    // Work is signed in and ready, and not in the fallback order.
    await allowFallback(h, []);
    const { state } = await turn(h, "[fake:acct-payment] do the thing");
    expect(state).toBe("failed");
    expect(homesOf(h)).toEqual([h.homes.claudePersonal]);
    const out = (await messagesOf(h)).filter((m) => m.text.includes(NO_ACCOUNT_LEFT));
    expect(out).toHaveLength(1);
    expect(out[0]!.text).toContain("Personal was refused");
    expect(out[0]!.text).not.toContain("Work");
  }, 20_000);

  it("stops the turn when Stop is pressed while it is changing accounts", async () => {
    let entered!: () => void;
    let release!: () => void;
    const inGate = new Promise<void>((resolve) => { entered = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    let armed = false;
    const h = await startHarness({ healthGate: () => { if (armed) { entered(); return held; } } });
    await allowFallback(h);
    armed = true;
    const stream = await h.openStream();
    try {
      await stream.nextEvent();
      const send = await h.api("/project-chat/send", { method: "POST", body: JSON.stringify({ project: "demo", text: "[fake:acct-payment] do the thing", attachments: [] }) });
      expect(send.status).toBe(200);
      const running = await stream.waitFor((e) => e.type === "turn" && e.state === "running");
      const last = running.at(-1)!;
      const turnId = last.type === "turn" ? last.turnId : "";
      await inGate;
      const cancel = await h.api("/project-chat/cancel", { method: "POST", body: JSON.stringify({ project: "demo", turnId }) });
      expect(cancel.status).toBe(200);
      release();
      const events = await stream.waitFor((e) => e.type === "turn" && (e.state === "interrupted" || e.state === "finished" || e.state === "failed"));
      const end = events.at(-1)!;
      expect(end.type === "turn" ? end.state : "").toBe("interrupted");
      // The next account was never started.
      expect(homesOf(h)).toEqual([h.homes.claudePersonal]);
    } finally {
      release();
      stream.close();
    }
  }, 20_000);

  it("moves two turns that fail on the same account at the same time, marking only that account", async () => {
    const h = await startHarness({ gitInit: true });
    await allowFallback(h);
    const [one, two] = [await createTask(h, { title: "First" }), await createTask(h, { title: "Second" })];
    const ended = await Promise.all([one, two].map((task) => turn(h, "[fake:acct-payment] [fake:acct-edit] [fake:echo-prompt] do the thing", task.id)));
    expect(ended.map(({ state }) => state)).toEqual(["finished", "finished"]);
    expect(await stateOf(h, "claude_personal")).toBe("payment_required");
    expect(await stateOf(h, "claude_work")).toBe("ready");
    expect(homesOf(h).filter((home) => home === h.homes.claudeWork)).toHaveLength(2);
    for (const task of [one, two]) {
      const messages = await messagesOf(h, task.id);
      expect(messages.filter((m) => m.role === "assistant").at(-1)!.text).toContain(`HOME=${h.homes.claudeWork}`);
    }
    // The health file was written by both turns and is whole.
    const health = (await h.accountStore.getAccounts()).find((a) => a.id === "claude_personal")!;
    expect(health.heldUntil).toBeTruthy();
  }, 40_000);

  it("goes back to the selected primary on a later turn once it is available again, never mid-turn", async () => {
    const h = await startHarness();
    await allowFallback(h);
    // The primary is out until a time that has not come: turns run on the next account.
    await h.accountStore.updateAccountHealth("claude_personal", { state: "exhausted", heldUntil: new Date(Date.now() + 3_600_000).toISOString() });
    expect((await turn(h, "env")).state).toBe("finished");
    expect((await turn(h, "env")).state).toBe("finished");
    expect(homesOf(h)).toEqual([h.homes.claudeWork]);
    await h.accountStore.updateAccountHealth("claude_personal", { state: "ready", identityVerified: true, resetAt: null, heldUntil: null });
    expect((await turn(h, "env")).state).toBe("finished");
    expect(homesOf(h).at(-1)).toBe(h.homes.claudePersonal);
  }, 30_000);

  it("tries an account once more when the person chooses it as primary again", async () => {
    const h = await startHarness();
    await h.switchPrimary("claude", "claude_work");
    await h.accountStore.updateAccountHealth("claude_personal", {
      state: "payment_required", identityVerified: true, heldUntil: new Date(Date.now() + 3_600_000).toISOString(),
    });
    await h.switchPrimary("claude", "claude_personal");
    const account = (await h.accountStore.getAccounts()).find((a) => a.id === "claude_personal")!;
    expect(account).toMatchObject({ state: "ready", heldUntil: null });
    expect((await turn(h, "env")).state).toBe("finished");
    expect(homesOf(h)).toEqual([h.homes.claudePersonal]);
  }, 20_000);

  it("clears what a failed request left on an account when a real request succeeds on it", async () => {
    const h = await startHarness();
    // The person's own choice is tried even while it is held; this request is served.
    await h.accountStore.updateAccountHealth("claude_personal", {
      state: "payment_required", identityVerified: true, checkedAt: "2026-12-07T00:00:00.000Z", heldUntil: "2026-12-07T06:00:00.000Z",
    });
    expect((await turn(h, "env")).state).toBe("finished");
    expect(homesOf(h)).toEqual([h.homes.claudePersonal]);
    const account = (await h.accountStore.getAccounts()).find((a) => a.id === "claude_personal")!;
    expect(account.state).toBe("ready");
    expect(account.heldUntil ?? null).toBeNull();
  }, 20_000);

  it("reproduces the original case end to end: old pin ignored when switching to B, and A failing mid-task rolls over to B", async () => {
    // Part 1: an old per-project pin to account A (claude_personal) is saved in projects.json,
    // A's payment is refused, the person selects B (claude_work) as primary, and sends a message.
    const h1 = await startHarness({ projectSettings: { accounts: { claude: "claude_personal" } } });
    await h1.accountStore.updateAccountHealth("claude_personal", {
      state: "payment_required",
      identityVerified: true,
      checkedAt: "2026-12-07T00:00:00.000Z",
      heldUntil: new Date(Date.now() + 6 * 3_600_000).toISOString(),
    });
    await h1.switchPrimary("claude", "claude_work");
    const status1 = (await (await h1.api("/accounts")).json()) as {
      launchAccounts: Record<string, string>;
      accounts: Array<{ id: string; state: string }>;
    };
    expect(status1.launchAccounts.claude).toBe("claude_work");
    expect(status1.accounts.find((a) => a.id === "claude_personal")?.state).toBe("payment_required");

    const chatResult = await turn(h1, "env");
    expect(chatResult.state).toBe("finished");
    expect(homesOf(h1)).toEqual([h1.homes.claudeWork]);
    const chatReply = (await messagesOf(h1)).filter((m) => m.role === "assistant").at(-1)!;
    expect(chatReply.text).toContain(h1.homes.claudeWork);

    // Part 2: separately, account A fails halfway through a task (after editing a file) with payment refused,
    // and Meridian rolls over mid-turn to account B without losing the edit or pausing the task.
    const h2 = await startHarness({ gitInit: true });
    await allowFallback(h2);
    const task = await createTask(h2, { title: "Mid-task payment refusal" });
    const taskResult = await turn(h2, "[fake:acct-payment] [fake:acct-edit] [fake:echo-prompt] finish the change", task.id);
    expect(taskResult.state).toBe("finished");
    expect(homesOf(h2)).toEqual([h2.homes.claudePersonal, h2.homes.claudeWork]);
    const taskMessages = await messagesOf(h2, task.id);
    expect(taskMessages.some((m) => m.role === "notice" && m.text.includes("Personal") && m.text.includes("Work"))).toBe(true);
    expect(taskMessages.filter((m) => m.role === "assistant").at(-1)!.text).toContain(`HOME=${h2.homes.claudeWork}`);
    const status2 = (await (await h2.api("/accounts")).json()) as {
      launchAccounts: Record<string, string>;
      accounts: Array<{ id: string; state: string }>;
    };
    expect(status2.launchAccounts.claude).toBe("claude_work");
    expect(status2.accounts.find((a) => a.id === "claude_personal")?.state).toBe("payment_required");
  }, 40_000);

  it("keeps a short non-synthetic model reply about /login or limits and does not roll over", async () => {
    const h = await startHarness();
    await allowFallback(h);
    const { state } = await turn(h, "[fake:say] Please run /login to sign in again.");
    expect(state).toBe("finished");
    expect(homesOf(h)).toEqual([h.homes.claudePersonal]);
    expect(await stateOf(h, "claude_personal")).toBe("ready");
    const messages = await messagesOf(h);
    expect(messages.some((m) => m.role === "assistant" && m.text === "Please run /login to sign in again.")).toBe(true);
    expect(messages.some((m) => m.role === "notice" && /Carrying on/.test(m.text))).toBe(false);
  }, 20_000);
});
