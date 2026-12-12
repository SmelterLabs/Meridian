import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { TaskPreviewResponse } from "../../../../shared/contracts/preview.js";
import { createAccountBindingRegistry } from "../account-auth.js";
import { AccountStore, DurableAccountManager } from "../account-store.js";
import { ModelsCatalog } from "../models-catalog.js";
import { ProfilesStore } from "../profiles.js";
import type { PreviewChild } from "../project-chat/preview.js";
import { createBridgeServer, type BridgeServer } from "../server.js";
import { runGit } from "../sessions/worktree.js";
import { UsageRosterService } from "../usage/roster.js";

const headers = { Authorization: "Bearer test-preview-token", "Content-Type": "application/json" };

let root: string;
let alpha: string;
let beta: string;
let bridge: BridgeServer;
let closed: boolean;
let base: string;
let spawned: { command: string; cwd: string; pid: number }[];
let killed: number[];
let listening: Set<number>;

class FakeChild extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  constructor(readonly pid: number) { super(); }
}

async function gitRepo(folder: string): Promise<void> {
  await mkdir(folder, { recursive: true });
  await runGit(["init", "-q", "-b", "main"], folder);
  await writeFile(join(folder, "README.md"), "hello\n");
  await runGit(["add", "README.md"], folder);
  await runGit(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "first"], folder);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "meridian-preview-feature-"));
  alpha = join(root, "project-a");
  beta = join(root, "project-b");
  await gitRepo(alpha);
  await gitRepo(beta);
  const registryPath = join(root, "registry.json");
  await writeFile(registryPath, JSON.stringify([
    { key: "alpha", folder: alpha, preview_command: "serve --port {port}" },
    { key: "beta", folder: beta },
  ]));
  spawned = [];
  killed = [];
  listening = new Set();
  closed = false;
  const children = new Map<number, FakeChild>();
  let nextPort = 42_000;
  bridge = createBridgeServer({
    config: { host: "127.0.0.1", port: 0, appDataDir: root, tokenFile: join(root, "unused"), maxBodyBytes: 65536, taskHome: join(root, "task-home") },
    token: "test-preview-token",
    accountManager: new DurableAccountManager(new AccountStore(root)),
    accountBindings: createAccountBindingRegistry([], { allowlistedRoots: [root] }),
    profilesStore: new ProfilesStore(root),
    usageRoster: new UsageRosterService({ fetch: async () => new Response("{}") }),
    modelsCatalog: new ModelsCatalog(root),
    registryPath,
    uiDir: root,
    termhostOrigin: "http://127.0.0.1:1",
    findProcessesInFolder: async () => ({ status: "ok" as const, processes: [] }),
    previewDeps: {
      spawn: ({ command, cwd }) => {
        const child = new FakeChild(7_000 + spawned.length);
        spawned.push({ command, cwd, pid: child.pid });
        children.set(child.pid, child);
        return child as unknown as PreviewChild;
      },
      killTree: async (pid) => {
        killed.push(pid);
        listening.clear();
        children.get(pid)?.emit("exit", null);
      },
      pickPort: async () => nextPort++,
      probe: async (port) => listening.has(port),
      pollMs: 5,
    },
  });
  await new Promise<void>((resolve) => bridge.server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(bridge.server.address() as AddressInfo).port}/project-chat`;
});

afterEach(async () => {
  if (!closed) await bridge.close();
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function post(path: string, body: Record<string, unknown>, project = "alpha") {
  return fetch(`${base}/${path}`, { method: "POST", headers, body: JSON.stringify({ project, ...body }) });
}

async function createTask(project = "alpha"): Promise<{ id: string; folder: string }> {
  const created = await post("session/create", { title: "Preview me", model: "grok:grok-4.7" }, project);
  expect(created.status).toBe(200);
  return (await created.json() as { session: { id: string; folder: string } }).session;
}

async function status(session: string, project = "alpha"): Promise<TaskPreviewResponse> {
  const response = await fetch(`${base}/preview/status?project=${project}&session=${session}`, { headers });
  expect(response.status).toBe(200);
  return await response.json() as TaskPreviewResponse;
}

async function startReady(session: string): Promise<TaskPreviewResponse> {
  const started = await post("preview/start", { session });
  expect(started.status).toBe(200);
  const body = await started.json() as TaskPreviewResponse;
  listening.add(body.port!);
  for (let attempt = 0; attempt < 400 && (await status(session)).state !== "ready"; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return status(session);
}

it("starts the project's preview command in the task's copy on a free port and reports its address", async () => {
  const task = await createTask();
  expect(await status(task.id)).toMatchObject({ ok: true, state: "stopped", url: null, command: null });

  const started = await post("preview/start", { session: task.id });
  expect(await started.json()).toMatchObject({
    ok: true, state: "starting", port: 42_000, command: "serve --port 42000", commandSource: "settings", url: null,
  });
  expect(spawned).toEqual([{ command: "serve --port 42000", cwd: task.folder, pid: 7_000 }]);

  listening.add(42_000);
  expect(await startReady(task.id)).toMatchObject({ state: "ready", url: "http://localhost:42000/" });
  expect(spawned).toHaveLength(1);
});

it("refuses what it cannot preview and guards each route's method and inputs", async () => {
  const task = await createTask("beta");
  // No saved command and no package.json script: nothing to run.
  const none = await post("preview/start", { session: task.id }, "beta");
  expect(none.status).toBe(409);
  expect((await none.json() as { error: string }).error).toContain("No preview command");
  // With a script in the task's copy, the command is detected from it.
  await writeFile(join(task.folder, "package.json"), JSON.stringify({ scripts: { dev: "vite" } }));
  expect(await (await post("preview/start", { session: task.id }, "beta")).json()).toMatchObject({
    command: "npm run dev -- --port 42000", commandSource: "package.json",
  });

  expect((await post("preview/start", { session: "nope" })).status).toBe(404);
  expect((await post("preview/start", { session: "main" })).status).toBe(400);
  expect((await post("preview/start", { session: task.id }, "gamma")).status).toBe(400);
  expect((await fetch(`${base}/preview/start?project=alpha&session=${task.id}`, { headers })).status).toBe(405);
  expect((await fetch(`${base}/preview/status?project=alpha&session=${task.id}`, { method: "POST", headers, body: "{}" })).status).toBe(405);
  expect((await fetch(`${base}/preview/status?project=alpha&session=${task.id}`)).status).toBe(401);
  expect(spawned).toHaveLength(1);
});

it("Stop kills the preview's process tree", async () => {
  const task = await createTask();
  await startReady(task.id);
  const stopped = await post("preview/stop", { session: task.id });
  expect(await stopped.json()).toMatchObject({ ok: true, state: "stopped", url: null });
  expect(killed).toEqual([7_000]);
});

it("closing the task kills the preview's process tree before its copy is removed", async () => {
  const task = await createTask();
  await startReady(task.id);
  const closing = await post("session/close", { session: task.id });
  expect(closing.status).toBe(200);
  expect(killed).toEqual([7_000]);
  expect((await post("preview/start", { session: task.id })).status).toBe(404);
});

it("shutting the Bridge down kills every preview's process tree", async () => {
  const first = await createTask();
  const second = await createTask();
  await startReady(first.id);
  await startReady(second.id);
  closed = true;
  await bridge.close();
  expect(killed.sort()).toEqual([7_000, 7_001]);
});
