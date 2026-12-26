import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ProjectChatEvent } from "../../../shared/contracts/project-chat.js";
import { createAccountBindingRegistry } from "./account-auth.js";
import { AccountStore, DurableAccountManager } from "./account-store.js";
import { DEFAULT_ACCOUNT_POLICY, type AccountPolicyDocument } from "./account-types.js";
import { loadConfig } from "./config.js";
import { ModelsCatalog } from "./models-catalog.js";
import { ProfilesStore } from "./profiles.js";
import { isAccountUsageLimitFailure } from "./project-chat.js";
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
  const accountManager = new DurableAccountManager(accountStore);
  for (const accountId of ["claude_personal", "claude_work", "codex_personal", "codex_work_1"] as const) {
    await accountManager.updateAccountHealth(accountId, {
      state: "ready",
      identityVerified: true,
      checkedAt: "2026-12-07T00:00:00.000Z",
    });
  }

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

describe("ProjectChat account switching", () => {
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

  it("recognizes usage-limit failures on normal turns and plan steps, offers fallback without auto-retry, and moves Retry step to the fallback account", async () => {
    expect(isAccountUsageLimitFailure("You've hit your Fable limit · resets Dec 19, 1pm.")).toBe(true);
    expect(isAccountUsageLimitFailure("You have hit your usage limit.")).toBe(true);
    expect(isAccountUsageLimitFailure("Credit limit exceeded")).toBe(true);
    expect(isAccountUsageLimitFailure("HTTP 429 Too Many Requests")).toBe(false);
    expect(isAccountUsageLimitFailure("Transient rate limit error")).toBe(false);
    expect(isAccountUsageLimitFailure("Disk quota exceeded")).toBe(false);
    expect(isAccountUsageLimitFailure("Random syntax error in file")).toBe(false);

    const h = await startHarness({ gitInit: true });
    // Enable automaticFallback with claude_work as fallback behind claude_personal.
    const policy = await h.accountStore.getPolicy();
    const claude = policy.policies.find((p) => p.provider === "claude")!;
    claude.automaticFallback = true;
    claude.fallbackOrder = ["claude_work"];
    await h.accountStore.savePolicy(policy, policy.revision);

    // Create a Grouped Plan Run task whose step 1 hits the usage limit on claude_personal.
    const createRes = await h.api("/project-chat/session/create", {
      method: "POST",
      body: JSON.stringify({
        project: "demo",
        title: "Plan limit test",
        planSteps: [
          { title: "Step one", prompt: "[fake:usage-limit] [fake:echo-prompt] do step one" },
          { title: "Step two", prompt: "do step two" },
        ],
      }),
    });
    expect(createRes.status).toBe(200);
    const { session: planTask } = (await createRes.json()) as { session: { id: string } };
    const stream = await h.openStream(planTask.id);
    try {
      await stream.nextEvent();
      const startRes = await h.api("/project-chat/plan/start", {
        method: "POST",
        body: JSON.stringify({ project: "demo", session: planTask.id }),
      });
      expect(startRes.status).toBe(200);
      const failedEvents = await stream.waitFor((e) => e.type === "turn" && e.state === "failed");
      // Wait for settlePlanStep notices to arrive on the stream.
      const capNoticeEvents = await stream.waitFor(
        (e) => e.type === "message" && e.message.role === "notice" && /hit its usage limit/i.test(e.message.text),
      );
      const capNotice = capNoticeEvents.at(-1);
      expect(capNotice && capNotice.type === "message" ? capNotice.message.text : "").toMatch(/Personal.*Work/i);

      // Must NOT auto-retry: only 1 spawn occurred on claude_personal.
      expect(h.spawns).toHaveLength(1);
      expect(h.spawns[0]!.env.CLAUDE_CONFIG_DIR).toBe(h.homes.claudePersonal);
      expect(failedEvents.some((e) => e.type === "turn" && e.state === "failed")).toBe(true);

      // Account health is marked exhausted and launchAccountId now resolves to claude_work.
      const accountsAfterCap = await h.accountStore.getAccounts();
      expect(accountsAfterCap.find((a) => a.id === "claude_personal")?.state).toBe("exhausted");
      expect(await (await h.api("/accounts")).json()).toMatchObject({ launchAccounts: { claude: "claude_work" } });

      // Manual Retry step opens on claude_work with a fresh session, handoff brief, and notice naming both accounts.
      const retryRes = await h.api("/project-chat/plan/retry", {
        method: "POST",
        body: JSON.stringify({ project: "demo", session: planTask.id, stepIndex: 0 }),
      });
      expect(retryRes.status).toBe(200);
      const retryEvents = await stream.waitFor((e) => e.type === "turn" && e.state === "finished");
      expect(h.spawns).toHaveLength(2);
      expect(h.spawns[1]!.env.CLAUDE_CONFIG_DIR).toBe(h.homes.claudeWork);
      expect(h.spawns[1]!.resumeId).toBeUndefined();
      const retrySnap = retryEvents.find((e) => e.type === "snapshot");
      const retryNotices = retrySnap && retrySnap.type === "snapshot"
        ? retrySnap.messages.filter((m) => m.role === "notice").map((m) => m.text)
        : [];
      expect(retryNotices.some((t) => /Switched account from Personal to Work/i.test(t))).toBe(true);
      const retryReply = retryEvents.find((e) => e.type === "message" && e.message.role === "assistant");
      expect(retryReply && retryReply.type === "message" ? retryReply.message.text : "").toContain("## Handoff Brief");

      // Step 2 auto-dispatches on claude_work too; wait for it to finish cleanly before teardown.
      await stream.waitFor((e) => e.type === "turn" && e.state === "finished");
    } finally {
      stream.close();
    }
  });

  it("marks the account exhausted and posts a switch notice without auto-retry when a normal turn hits a usage limit", async () => {
    const h = await startHarness();
    const policy = await h.accountStore.getPolicy();
    const claude = policy.policies.find((p) => p.provider === "claude")!;
    claude.automaticFallback = true;
    claude.fallbackOrder = ["claude_work"];
    await h.accountStore.savePolicy(policy, policy.revision);

    const stream = await h.openStream();
    try {
      await stream.nextEvent();
      const failSend = await h.api("/project-chat/send", {
        method: "POST",
        body: JSON.stringify({ project: "demo", text: "[fake:usage-limit] try this", attachments: [] }),
      });
      expect(failSend.status).toBe(200);
      const events = await stream.waitFor((e) => e.type === "turn" && e.state === "failed");
      const capNotice = events.find(
        (e) => e.type === "message" && e.message.role === "notice" && /hit its usage limit/i.test(e.message.text),
      );
      expect(capNotice && capNotice.type === "message" ? capNotice.message.text : "").toMatch(/Personal.*Work/i);
      // Never auto-retries.
      expect(h.spawns).toHaveLength(1);
      expect((await h.accountStore.getAccounts()).find((a) => a.id === "claude_personal")?.state).toBe("exhausted");

      // Next manual send moves to claude_work with a handoff brief and switch notice.
      const nextSend = await h.api("/project-chat/send", {
        method: "POST",
        body: JSON.stringify({ project: "demo", text: "[fake:echo-prompt] retry now", attachments: [] }),
      });
      expect(nextSend.status).toBe(200);
      const nextEvents = await stream.waitFor((e) => e.type === "turn" && e.state === "finished");
      expect(h.spawns).toHaveLength(2);
      expect(h.spawns[1]!.env.CLAUDE_CONFIG_DIR).toBe(h.homes.claudeWork);
      expect(h.spawns[1]!.resumeId).toBeUndefined();
      const nextReply = nextEvents.find((e) => e.type === "message" && e.message.role === "assistant");
      const nextReplyText = nextReply && nextReply.type === "message" ? nextReply.message.text : "";
      expect(nextReplyText).toContain("Continuing this conversation in a new CLI session");
      expect(nextReplyText).toContain("Switched account from Personal to Work");
    } finally {
      stream.close();
    }
  });
});
