import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
    rmSync(dirs.pop()!, { recursive: true, force: true });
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
} = {}) {
  const root = tempDir();
  const appDataDir = join(root, "appdata");
  const projectDir = join(root, "proj");
  const homesRoot = join(root, "homes");
  const claudePersonal = join(homesRoot, ".claude");
  const claudeWork = join(homesRoot, ".claude-work");
  const codexPersonal = join(homesRoot, ".codex");
  const codexWork1 = join(homesRoot, ".codex-work1");
  for (const dir of [appDataDir, projectDir, claudePersonal, claudeWork, codexPersonal, codexWork1]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(claudePersonal, "oauth-token.txt"), "sk-ant-oat-personal-token\n", "utf8");
  writeFileSync(join(claudeWork, "oauth-token.txt"), "sk-ant-oat-work-token\n", "utf8");

  if (opts.initialStore) {
    writeFileSync(join(appDataDir, "project-chat.json"), JSON.stringify(opts.initialStore), "utf8");
  }

  const registryPath = join(root, "projects.json");
  writeFileSync(
    registryPath,
    JSON.stringify([{ key: "demo", name: "Demo", folder: projectDir }]),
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
    return spawn(process.execPath, [FAKE_CLI, req.provider, req.modelId, req.resumeId ?? ""], {
      cwd: req.cwd,
      env: req.env,
      shell: false,
      windowsHide: true,
      stdio: "pipe",
    });
  };

  const config = loadConfig({ MERIDIAN_APP_DATA: appDataDir });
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

  async function openStream() {
    const controller = new AbortController();
    const res = await fetch(`${baseUrl}/project-chat/stream?project=demo`, {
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
      // Transcript from prior turns is preserved across the account switch.
      const snapAfterSwitch = events3.find((e) => e.type === "snapshot");
      expect(snapAfterSwitch && snapAfterSwitch.type === "snapshot" ? snapAfterSwitch.messages.length : 0).toBeGreaterThanOrEqual(4);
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
});
