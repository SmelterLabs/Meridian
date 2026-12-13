import { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";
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
import { ProjectChatError, type ProjectChat } from "../project-chat.js";
import type { PreviewChild, PreviewRunner } from "../project-chat/preview.js";
import { PROOF_ENV } from "../project-chat/visual-proof.js";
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
let previewSpawned: { command: string; cwd: string }[];
let harnessRuns: { command: string; cwd: string; env: NodeJS.ProcessEnv }[];
let killed: number[];
/** Set to hold the fake `review:ui` open until the test lets it finish. */
let hold: boolean;
let release: (() => void) | undefined;

class FakeChild extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  constructor(readonly pid: number) { super(); }
}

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
  await commit(alpha, { "README.md": "hello\n" }, "first");
  const registryPath = join(root, "registry.json");
  await writeFile(registryPath, JSON.stringify([{ key: "alpha", folder: alpha, preview_command: "serve --port {port}" }]));
  previewSpawned = [];
  harnessRuns = [];
  killed = [];
  hold = false;
  release = undefined;
  const children = new Map<number, FakeChild>();
  let nextPid = 7_000;
  const fake = (): FakeChild => {
    const child = new FakeChild(nextPid++);
    children.set(child.pid, child);
    return child;
  };
  const killTree = async (pid: number) => {
    killed.push(pid);
    children.get(pid)?.emit("exit", null);
  };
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
      spawn: ({ command, cwd }) => {
        previewSpawned.push({ command, cwd });
        return fake() as unknown as PreviewChild;
      },
      killTree,
      pickPort: async () => 42_000,
      // Up at once while its process lives, and gone once it is killed.
      probe: async () => previewSpawned.length > killed.filter((pid) => pid < 8_000).length,
      pollMs: 2,
      releaseWaitMs: 50,
    },
    visualProofDeps: {
      spawn: ({ command, cwd, env }) => {
        const child = fake();
        harnessRuns.push({ command, cwd, env });
        const finish = () => {
          void writeFile(join(env[PROOF_ENV.screenshotDir]!, "01-order-summary.png"), PNG).then(() => child.emit("exit", 0));
        };
        if (hold) release = finish; else queueMicrotask(finish);
        return child as unknown as PreviewChild;
      },
      killTree,
      pollMs: 2,
    },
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

async function settled(session: string): Promise<TaskVisualProofResponse> {
  for (let attempt = 0; attempt < 500; attempt++) {
    const read = await status(session);
    if (!read.capturing) return read;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("The capture never finished.");
}

const SCRIPT = { "package.json": JSON.stringify({ scripts: { "review:ui": "node harness.mjs" } }) };

it("says why a task has no visual proof: no commits, no script, no UI files", async () => {
  const task = await createTask();
  expect(await status(task.id)).toMatchObject({ ok: true, eligible: false, skipReason: "no-commits", capturing: false, capture: null });

  await commit(task.folder, { "src/App.tsx": "export const App = () => null;\n" }, "ui without a script");
  expect(await status(task.id)).toMatchObject({ eligible: false, skipReason: "no-script" });
  const refused = await post("visual-proof/capture", { session: task.id });
  expect(refused.status).toBe(409);
  expect((await refused.json() as { error: string }).error).toContain("no review:ui script");

  const other = await createTask();
  await commit(other.folder, { ...SCRIPT, "api/totals.ts": "export const total = 1;\n" }, "script without ui");
  expect(await status(other.id)).toMatchObject({ eligible: false, skipReason: "no-ui-files" });
  expect((await post("visual-proof/capture", { session: other.id })).status).toBe(409);
  expect(harnessRuns).toHaveLength(0);
});

it("captures a UI task with the project's script, serves the screenshots by name and marks them stale after a commit", async () => {
  const task = await createTask();
  await commit(task.folder, { ...SCRIPT, "src/App.tsx": "export const App = () => null;\n" }, "ui with a script");
  expect(await status(task.id)).toMatchObject({ eligible: true, skipReason: null, capture: null });

  const started = await post("visual-proof/capture", { session: task.id });
  expect(started.status).toBe(200);
  const done = await settled(task.id);
  expect(done.capture).toMatchObject({
    ok: true, stale: false, detail: null,
    shots: [{ name: "01-order-summary.png", caption: "Order summary", bytes: PNG.length }],
  });
  // The preview runner served the copy for the capture, on the project's own command, and was torn down.
  expect(previewSpawned).toEqual([{ command: "serve --port 42000", cwd: task.folder }]);
  expect(harnessRuns).toHaveLength(1);
  expect(harnessRuns[0]).toMatchObject({ command: "npm run review:ui", cwd: task.folder });
  expect(harnessRuns[0]!.env[PROOF_ENV.url]).toBe("http://localhost:42000/");
  expect(killed).toEqual([7_000]);

  const image = await fetch(`${base}/visual-proof/image?project=alpha&session=${task.id}&name=01-order-summary.png`, { headers });
  expect(image.status).toBe(200);
  expect(image.headers.get("content-type")).toBe("image/png");
  expect(Buffer.from(await image.arrayBuffer()).equals(PNG)).toBe(true);
  expect((await fetch(`${base}/visual-proof/image?project=alpha&session=${task.id}&name=..%2Fmanifest.json`, { headers })).status).toBe(404);
  expect((await fetch(`${base}/visual-proof/image?project=alpha&session=${task.id}&name=01-order-summary.png`)).status).toBe(401);

  await commit(task.folder, { "src/App.tsx": "export const App = () => 1;\n" }, "more ui");
  expect((await status(task.id)).capture).toMatchObject({ ok: true, stale: true });
});

it("guards each route's method and inputs", async () => {
  const task = await createTask();
  expect((await fetch(`${base}/visual-proof?project=alpha&session=nope`, { headers })).status).toBe(404);
  expect((await fetch(`${base}/visual-proof?project=alpha&session=main`, { headers })).status).toBe(400);
  expect((await fetch(`${base}/visual-proof?project=gamma&session=${task.id}`, { headers })).status).toBe(400);
  expect((await fetch(`${base}/visual-proof?project=alpha&session=${task.id}`, { method: "POST", headers, body: "{}" })).status).toBe(405);
  expect((await fetch(`${base}/visual-proof/capture?project=alpha&session=${task.id}`, { headers })).status).toBe(405);
  expect((await fetch(`${base}/visual-proof?project=alpha&session=${task.id}`)).status).toBe(401);
});

it("closing the task kills a capture in flight and deletes its kept screenshots", async () => {
  const task = await createTask();
  await commit(task.folder, { ...SCRIPT, "src/App.tsx": "export const App = () => null;\n" }, "ui with a script");
  await post("visual-proof/capture", { session: task.id });
  expect((await settled(task.id)).capture?.ok).toBe(true);

  hold = true;
  await post("visual-proof/capture", { session: task.id });
  for (let attempt = 0; attempt < 500 && harnessRuns.length < 2; attempt++) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(harnessRuns).toHaveLength(2);
  // The task has commits nobody merged, so the first close asks; the capture is stopped all the same,
  // before anything reads the copy. The harness (7003) and the preview started for it (7002) both go.
  const asked = await post("session/close", { session: task.id });
  expect(asked.status).toBe(409);
  expect(killed).toEqual(expect.arrayContaining([7_002, 7_003]));
  expect((await status(task.id)).capturing).toBe(false);
  const { commitStamp } = await asked.json() as { commitStamp: string };
  const closing = await post("session/close", { session: task.id, discardCommits: commitStamp });
  expect(closing.status).toBe(200);
  expect((await fetch(`${base}/visual-proof/image?project=alpha&session=${task.id}&name=01-order-summary.png`, { headers })).status).toBe(404);
});

/** The feature alone, with the turn-end hook in hand: what a finished turn does and does not capture. */
function standalone(
  inputs: { harnessCommand: string | undefined; uiFilesTouched: boolean; headSha: string | null },
  behaviour: { holdHarness?: boolean; closing?: () => boolean } = {},
) {
  let finishHarness: (() => void) | undefined;
  let settledTurn: ((projectKey: string, sessionId: string) => void) | undefined;
  const requests: { command: string; cwd: string }[] = [];
  // A project with no preview command and no package.json: the harness is left to serve the copy.
  const registryPath = join(root, "standalone-registry.json");
  writeFileSync(registryPath, JSON.stringify([{ key: "alpha", folder: root }]));
  const context = {
    config: { appDataDir: join(root, "standalone"), maxBodyBytes: 65536 },
    options: {
      registryPath,
      visualProofDeps: {
        spawn: ({ command, cwd, env }: { command: string; cwd: string; env: NodeJS.ProcessEnv }) => {
          const child = new FakeChild(1);
          requests.push({ command, cwd });
          const finish = () => {
            void writeFile(join(env[PROOF_ENV.screenshotDir]!, "01-state.png"), PNG).then(() => child.emit("exit", 0));
          };
          if (behaviour.holdHarness) finishHarness = finish; else finish();
          return child as unknown as PreviewChild;
        },
      },
    },
    requireAuth: () => true,
    isClosing: () => false,
    log: () => {},
  } as unknown as FeatureContext;
  const chat = {
    setTaskTurnSettledHandler: (handler: typeof settledTurn) => { settledTurn = handler; },
    setTaskClosedProofCleanup: () => {},
    taskPreviewFolder: () => {
      if (behaviour.closing?.()) throw new ProjectChatError(409, "This task is closing.");
      return root;
    },
  } as unknown as ProjectChat;
  const stoppedPreview = { state: "stopped", url: null, port: null, command: null, commandSource: null, startedAt: null, detail: null, log: "" } as const;
  const feature = createVisualProofFeature(
    context,
    chat,
    { runner: { visualProofInputs: async () => ({ folder: root, commitCount: inputs.headSha ? 1 : 0, ...inputs }) } },
    {
      // No preview command resolves for this folder, so the preview runner is never started.
      runner: { status: () => stoppedPreview } as unknown as PreviewRunner,
      previewKey: (projectKey, sessionId) => `${projectKey}\u0000${sessionId}`,
      onTaskStop: () => {},
    },
  );
  return {
    requests,
    runner: feature.runner,
    finishHarness: () => finishHarness?.(),
    /** A turn ends; resolves once the hook has read the task and decided, without waiting for a capture. */
    turnEndsQuietly: async () => {
      settledTurn?.("alpha", "task-1");
      for (let attempt = 0; attempt < 20; attempt++) await new Promise((resolve) => setTimeout(resolve, 5));
    },
    turnEnds: async () => {
      settledTurn?.("alpha", "task-1");
      // The hook is fire-and-forget: let it read the task, queue, and run.
      for (let attempt = 0; attempt < 50; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        await feature.runner.idle();
        if (requests.length > 0) break;
      }
    },
  };
}

it("a finished turn captures by itself when the script is present and UI files are touched, once per commit", async () => {
  const feature = standalone({ harnessCommand: "pnpm run review:ui", uiFilesTouched: true, headSha: "c1" });
  await feature.turnEnds();
  expect(feature.requests).toEqual([{ command: "pnpm run review:ui", cwd: root }]);
  // A second turn that commits nothing new leaves the kept capture alone.
  feature.requests.length = 0;
  await feature.turnEnds();
  expect(feature.requests).toEqual([]);
});

it("a turn that ends without a new commit while that commit is still being captured queues no second capture", async () => {
  const feature = standalone({ harnessCommand: "pnpm run review:ui", uiFilesTouched: true, headSha: "c1" }, { holdHarness: true });
  await feature.turnEndsQuietly();
  expect(feature.requests).toHaveLength(1);
  expect(feature.runner.isCapturingCommit("alpha\u0000task-1", "c1")).toBe(true);
  // The capture of c1 is still running when the next turn ends on the same commit.
  await feature.turnEndsQuietly();
  feature.finishHarness();
  await feature.runner.idle();
  expect(feature.requests).toHaveLength(1);
  expect(feature.runner.isCapturingCommit("alpha\u0000task-1", "c1")).toBe(false);
});

it("a turn-end capture is not queued for a task that began closing while the task was being read", async () => {
  let closing = false;
  const feature = standalone({ harnessCommand: "pnpm run review:ui", uiFilesTouched: true, headSha: "c1" }, { closing: () => closing });
  closing = true;
  await feature.turnEndsQuietly();
  await feature.runner.idle();
  expect(feature.requests).toEqual([]);
  expect(feature.runner.isCapturingCommit("alpha\u0000task-1", "c1")).toBe(false);
});

it("a finished turn captures nothing with neither, or with one and not the other", async () => {
  for (const inputs of [
    { harnessCommand: undefined, uiFilesTouched: false, headSha: "c1" },
    { harnessCommand: "pnpm run review:ui", uiFilesTouched: false, headSha: "c1" },
    { harnessCommand: undefined, uiFilesTouched: true, headSha: "c1" },
    { harnessCommand: "pnpm run review:ui", uiFilesTouched: true, headSha: null },
  ]) {
    const feature = standalone(inputs);
    await feature.turnEnds();
    expect(feature.requests, JSON.stringify(inputs)).toEqual([]);
  }
});
