import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { TaskVisualProofResponse } from "../../../../shared/contracts/visual-proof.js";
import { createAccountBindingRegistry } from "../account-auth.js";
import { AccountStore, DurableAccountManager } from "../account-store.js";
import { ModelsCatalog } from "../models-catalog.js";
import { ProfilesStore } from "../profiles.js";
import { visualProofDropDir, visualProofTaskDir } from "../project-chat/visual-proof.js";
import { createBridgeServer, type BridgeServer } from "../server.js";
import { runGit } from "../sessions/worktree.js";
import { UsageRosterService } from "../usage/roster.js";
import type { FeatureContext } from "./context.js";
import { createVisualProofFeature } from "./visual-proof.js";

const headers = { Authorization: "Bearer test-proof-token", "Content-Type": "application/json" };
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("pixels")]);

let root: string;
let bridge: BridgeServer;
let base: string;
let previewSpawned: string[];

async function commit(folder: string, files: Record<string, string>, message: string): Promise<void> {
  for (const [name, text] of Object.entries(files)) {
    await mkdir(join(folder, name, ".."), { recursive: true });
    await writeFile(join(folder, name), text);
  }
  await runGit(["add", "-A"], folder);
  await runGit(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", message], folder);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "meridian-proof-feature-"));
  const alpha = join(root, "project-a");
  await mkdir(alpha, { recursive: true });
  await runGit(["init", "-q", "-b", "main"], alpha);
  // A project that has both a preview command and a `review:ui` script: neither is run for visual proof.
  await commit(alpha, { "package.json": JSON.stringify({ scripts: { "review:ui": "node harness.mjs" } }) }, "first");
  const registryPath = join(root, "registry.json");
  await writeFile(registryPath, JSON.stringify([{ key: "alpha", folder: alpha, preview_command: "serve --port {port}" }]));
  previewSpawned = [];
  bridge = createBridgeServer({
    config: { host: "127.0.0.1", port: 0, appDataDir: root, tokenFile: join(root, "unused"), maxBodyBytes: 65536, taskHome: join(root, "task-home") },
    token: "test-proof-token",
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
      spawn: ({ command }) => {
        previewSpawned.push(command);
        throw new Error("Visual proof must not start a preview.");
      },
    },
    visualProofDeps: { now: () => new Date("2026-12-12T10:00:00.000Z") },
  });
  await new Promise<void>((resolve) => bridge.server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(bridge.server.address() as AddressInfo).port}/project-chat`;
});

afterEach(async () => {
  await bridge.close();
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function post(path: string, body: Record<string, unknown>) {
  return fetch(`${base}/${path}`, { method: "POST", headers, body: JSON.stringify({ project: "alpha", ...body }) });
}

async function createTask(): Promise<{ id: string; folder: string }> {
  const created = await post("session/create", { title: "Order summary", model: "grok:grok-4.7" });
  expect(created.status).toBe(200);
  return (await created.json() as { session: { id: string; folder: string } }).session;
}

async function status(session: string): Promise<TaskVisualProofResponse> {
  const response = await fetch(`${base}/visual-proof?project=alpha&session=${session}`, { headers });
  expect(response.status).toBe(200);
  return await response.json() as TaskVisualProofResponse;
}

/** What the task's session does: saves screenshots into its drop folder. */
function drop(session: string, files: Record<string, Buffer | string>): string {
  const dir = visualProofDropDir(root, "alpha", session);
  mkdirSync(dir, { recursive: true });
  for (const [name, data] of Object.entries(files)) writeFileSync(join(dir, name), data);
  return dir;
}

it("shows nothing for a task without screenshots, whatever the project's scripts are", async () => {
  const task = await createTask();
  expect(await status(task.id)).toEqual({ ok: true, capture: null });
  await commit(task.folder, { "src/App.tsx": "export const App = () => null;\n" }, "ui work");
  expect(await status(task.id)).toEqual({ ok: true, capture: null });
  expect(previewSpawned).toEqual([]);
});

it("takes in what the session dropped, serves the screenshots by name and marks them stale after a commit", async () => {
  const task = await createTask();
  await commit(task.folder, { "src/App.tsx": "export const App = () => null;\n" }, "ui work");
  const head = (await runGit(["rev-parse", "HEAD"], task.folder)).stdout.trim();
  drop(task.id, { "01-order-summary.png": PNG, "notes.txt": "not a screenshot" });

  expect(await status(task.id)).toEqual({
    ok: true,
    capture: {
      commitSha: head,
      capturedAt: "2026-12-12T10:00:00.000Z",
      stale: false,
      shots: [{ name: "01-order-summary.png", caption: "Order summary", bytes: PNG.length }],
    },
  });
  expect(previewSpawned).toEqual([]);
  // Nothing was left in the task's copy for git to see.
  expect((await runGit(["status", "--porcelain"], task.folder)).stdout.trim()).toBe("");

  const image = await fetch(`${base}/visual-proof/image?project=alpha&session=${task.id}&name=01-order-summary.png`, { headers });
  expect(image.status).toBe(200);
  expect(image.headers.get("content-type")).toBe("image/png");
  expect(Buffer.from(await image.arrayBuffer()).equals(PNG)).toBe(true);
  expect((await fetch(`${base}/visual-proof/image?project=alpha&session=${task.id}&name=..%2Fmanifest.json`, { headers })).status).toBe(404);
  expect((await fetch(`${base}/visual-proof/image?project=alpha&session=${task.id}&name=notes.txt`, { headers })).status).toBe(404);
  expect((await fetch(`${base}/visual-proof/image?project=alpha&session=${task.id}&name=01-order-summary.png`)).status).toBe(401);

  // A later commit without new screenshots keeps the earlier ones, marked as of an older commit.
  await commit(task.folder, { "src/App.tsx": "export const App = () => 1;\n" }, "more ui");
  expect((await status(task.id)).capture).toMatchObject({ commitSha: head, stale: true });

  // New screenshots replace them and belong to the commit the task is on now.
  const next = (await runGit(["rev-parse", "HEAD"], task.folder)).stdout.trim();
  drop(task.id, { "01-totals-row.png": PNG });
  expect((await status(task.id)).capture).toMatchObject({
    commitSha: next, stale: false, shots: [{ name: "01-totals-row.png", caption: "Totals row" }],
  });
});

it("guards each route's method and inputs, and has no capture route", async () => {
  const task = await createTask();
  expect((await fetch(`${base}/visual-proof?project=alpha&session=nope`, { headers })).status).toBe(404);
  expect((await fetch(`${base}/visual-proof?project=alpha&session=main`, { headers })).status).toBe(400);
  expect((await fetch(`${base}/visual-proof?project=gamma&session=${task.id}`, { headers })).status).toBe(400);
  expect((await fetch(`${base}/visual-proof?project=alpha&session=${task.id}`, { method: "POST", headers, body: "{}" })).status).toBe(405);
  expect((await fetch(`${base}/visual-proof?project=alpha&session=${task.id}`)).status).toBe(401);
  expect((await post("visual-proof/capture", { session: task.id })).status).toBe(404);
});

it("closing the task deletes its kept screenshots and its drop folder", async () => {
  const task = await createTask();
  drop(task.id, { "01-order-summary.png": PNG });
  expect((await status(task.id)).capture?.shots).toHaveLength(1);
  drop(task.id, { "02-left-behind.png": PNG });

  const closing = await post("session/close", { session: task.id });
  expect(closing.status).toBe(200);
  expect(existsSync(visualProofTaskDir(root, "alpha", task.id))).toBe(false);
  expect((await fetch(`${base}/visual-proof/image?project=alpha&session=${task.id}&name=01-order-summary.png`, { headers })).status).toBe(404);
});

/** The feature alone, with the turn-end hook in hand. */
function standalone(task: { headSha: string | null; landed?: boolean; running?: boolean }, isClosing = () => false) {
  let settledTurn: ((projectKey: string, sessionId: string) => void) | undefined;
  let closed: ((projectKey: string, sessionId: string) => void) | undefined;
  const registryPath = join(root, "standalone-registry.json");
  writeFileSync(registryPath, JSON.stringify([{ key: "alpha", folder: root }]));
  const appDataDir = join(root, "standalone");
  const context = {
    config: { appDataDir, maxBodyBytes: 65536 },
    options: { registryPath },
    requireAuth: () => true,
    isClosing,
    log: () => {},
  } as unknown as FeatureContext;
  const feature = createVisualProofFeature(
    context,
    {
      setTaskTurnSettledHandler: (handler) => { settledTurn = handler; },
      setTaskClosedProofCleanup: (cleanup) => { closed = cleanup; },
    },
    { runner: { visualProofInputs: async () => ({ landed: false, running: false, ...task }) } },
  );
  return {
    store: feature.store,
    task,
    drop: (files: Record<string, Buffer>) => {
      const dir = feature.store.dropDir("alpha", "task-1");
      mkdirSync(dir, { recursive: true });
      for (const [name, data] of Object.entries(files)) writeFileSync(join(dir, name), data);
    },
    /** A turn ends; resolves once the fire-and-forget hook has read the task and acted. */
    turnEnds: async () => {
      settledTurn?.("alpha", "task-1");
      for (let attempt = 0; attempt < 10; attempt++) await new Promise((resolve) => setTimeout(resolve, 2));
    },
    read: async () => {
      let body = "";
      let code = 0;
      const res = {
        destroyed: false,
        setHeader: () => {},
        writeHead: (status: number) => { code = status; return res; },
        end: (chunk?: string) => { body = chunk ?? ""; },
      };
      const url = new URL("http://bridge/project-chat/visual-proof?project=alpha&session=task-1");
      await feature.handle({} as never, res as never, { path: url.pathname, method: "GET", url } as never);
      return { code, body: JSON.parse(body) as TaskVisualProofResponse };
    },
    close: () => closed?.("alpha", "task-1"),
  };
}

it("a finished turn takes in the screenshots its session dropped, stamped with the commit it ended on", async () => {
  const feature = standalone({ headSha: "c1" });
  await feature.turnEnds();
  expect(feature.store.read("alpha", "task-1")).toBeNull();

  feature.drop({ "01-state.png": PNG });
  await feature.turnEnds();
  expect(feature.store.read("alpha", "task-1")).toMatchObject({ commitSha: "c1", shots: [{ name: "01-state.png" }] });
  expect(feature.store.hasDropped("alpha", "task-1")).toBe(false);

  // The next turn commits and drops nothing: the screenshots stay, and now read as of an older commit.
  feature.task.headSha = "c2";
  await feature.turnEnds();
  expect(feature.store.read("alpha", "task-1")).toMatchObject({ commitSha: "c1" });
  expect((await feature.read()).body.capture).toMatchObject({ commitSha: "c1", stale: true });

  feature.close();
  expect(feature.store.read("alpha", "task-1")).toBeNull();
});

it("a read leaves the drop folder alone while the task is working, and the turn's end takes it in", async () => {
  const feature = standalone({ headSha: "c1", running: true });
  feature.drop({ "01-state.png": PNG });
  expect((await feature.read()).body).toEqual({ ok: true, capture: null });
  expect(feature.store.hasDropped("alpha", "task-1")).toBe(true);

  // The turn commits, then ends: the screenshots belong to the commit it ended on, not the one before.
  feature.task.headSha = "c2";
  await feature.turnEnds();
  feature.task.running = false;
  expect((await feature.read()).body.capture).toMatchObject({ commitSha: "c2", stale: false });
});

it("takes nothing in for a merged task, a task with no commit to name, or a Bridge that is stopping", async () => {
  for (const [task, stopping] of [
    [{ headSha: "c1", landed: true }, false],
    [{ headSha: null }, false],
    [{ headSha: "c1" }, true],
  ] as const) {
    const feature = standalone({ ...task }, () => stopping);
    feature.drop({ "01-state.png": PNG });
    await feature.turnEnds();
    expect(feature.store.read("alpha", "task-1"), JSON.stringify(task)).toBeNull();
    expect(feature.store.hasDropped("alpha", "task-1")).toBe(true);
    feature.close();
  }
});
