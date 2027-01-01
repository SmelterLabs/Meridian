import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAccountBindingRegistry } from "./account-auth.js";
import { AccountStore, DurableAccountManager } from "./account-store.js";
import { ModelsCatalog } from "./models-catalog.js";
import { ProfilesStore } from "./profiles.js";
import type { ChatSpawnFn } from "./project-chat/cli-drivers.js";
import { TaskReviewRunner } from "./project-chat/review.js";
import { ReviewSettingsStore } from "./review-settings.js";
import { createBridgeServer, type BridgeServer, type BridgeServerOptions } from "./server.js";
import { runGit } from "./sessions/worktree.js";
import { UsageRosterService } from "./usage/roster.js";

/* How much AI work runs at once, and how many requests for it are taken in a minute. */

const MODEL = "claude:claude-opus-5-6";
const PROJECTS = ["alpha", "beta", "gamma"];
const headers = { Authorization: "Bearer limits-token", "Content-Type": "application/json" };

/** Claude stand-ins that answer only when told to. `waiting` holds one answer for each turn under way. */
function heldClaude() {
  const waiting: (() => void)[] = [];
  const spawnCli: ChatSpawnFn = () => {
    const child = new EventEmitter() as ChildProcessWithoutNullStreams;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let ended = false;
    const end = () => {
      if (ended) return true;
      ended = true;
      stdout.end();
      setImmediate(() => { child.emit("exit", 0, null); child.emit("close", 0, null); });
      return true;
    };
    Object.assign(child, { stdin, stdout, stderr: new PassThrough(), kill: end, pid: undefined });
    stdin.on("finish", end);
    const emit = (frame: object) => { if (!ended) stdout.write(JSON.stringify(frame) + "\n"); };
    let buffer = "";
    stdin.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
        const frame = JSON.parse(buffer.slice(0, at)) as { type?: string; request_id?: string };
        buffer = buffer.slice(at + 1);
        if (frame.type === "control_request") emit({ type: "control_response", response: { subtype: "success", request_id: frame.request_id, response: {} } });
        if (frame.type !== "user") continue;
        emit({ type: "system", subtype: "init", session_id: "held" });
        waiting.push(() => {
          emit({ type: "assistant", message: { id: "reply", content: [{ type: "text", text: "Done." }] } });
          emit({ type: "result", subtype: "success", stop_reason: "end_turn", session_id: "held" });
        });
      }
    });
    return child;
  };
  return { spawnCli, waiting };
}

let root: string;
let bridge: BridgeServer | undefined;
let base: string;
let claude: ReturnType<typeof heldClaude>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "meridian-limits-"));
  claude = heldClaude();
  for (const name of [...PROJECTS, "claude-home"]) await mkdir(join(root, name));
});

afterEach(async () => {
  await bridge?.close();
  bridge = undefined;
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function open(workLimits: BridgeServerOptions["workLimits"]): Promise<void> {
  const registryPath = join(root, "registry.json");
  await writeFile(registryPath, JSON.stringify(PROJECTS.map((key) => ({ key, folder: join(root, key) }))));
  bridge = createBridgeServer({
    config: { host: "127.0.0.1", port: 0, appDataDir: root, tokenFile: join(root, "unused"), maxBodyBytes: 65536, taskHome: join(root, "task-home") },
    token: "limits-token",
    accountManager: new DurableAccountManager(new AccountStore(root)),
    accountBindings: createAccountBindingRegistry([{ accountId: "claude_personal", home: join(root, "claude-home") }], { allowlistedRoots: [root] }),
    profilesStore: new ProfilesStore(root),
    usageRoster: new UsageRosterService({ fetch: async () => new Response("{}") }),
    modelsCatalog: new ModelsCatalog(root),
    registryPath,
    uiDir: root,
    termhostOrigin: "http://127.0.0.1:1",
    projectChatSpawn: claude.spawnCli,
    findProcessesInFolder: async () => ({ status: "ok" as const, processes: [] }),
    workLimits,
    log: () => {},
  });
  await new Promise<void>((resolve) => bridge!.server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(bridge.server.address() as AddressInfo).port}/project-chat`;
}

const post = (path: string, project: string, body: Record<string, unknown> = {}) =>
  fetch(`${base}/${path}`, { method: "POST", headers, body: JSON.stringify({ project, ...body }) });
const say = (project: string, text = "hello", session?: string) =>
  post("send", project, { text, attachments: [], ...(session ? { session } : {}) });
const sessions = async (project: string) =>
  (await (await fetch(`${base}/sessions?project=${project}`, { headers })).json() as { sessions: { id: string; kind?: string; draft?: boolean }[] }).sessions;
const tasks = async (project: string) => (await sessions(project)).filter((row) => row.kind === "task");

async function gitRepo(project: string): Promise<void> {
  const folder = join(root, project);
  await writeFile(join(folder, "README.md"), "hello\n");
  await runGit(["init", "-q", "-b", "main"], folder);
  await runGit(["add", "-A"], folder);
  await runGit(["-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-q", "-m", "first"], folder);
}

const FULL = "Meridian is already running 2 chats and tasks, the most it runs at once. Try again when one of them has finished.";

describe("chats and tasks working at once", () => {
  it("refuses new work while the limit is reached, lets a running chat be written to, and takes more when one ends", async () => {
    await open({ activeTurns: 2 });
    await gitRepo("gamma");
    const draft = (await (await post("session/create", "gamma", { title: "Saved", prompt: "later", model: MODEL, draft: true })).json() as { session: { id: string } }).session.id;
    expect((await say("alpha")).status).toBe(200);
    expect((await say("beta")).status).toBe(200);
    await vi.waitFor(() => expect(claude.waiting).toHaveLength(2), { timeout: 10_000 });

    const refused = await say("gamma");
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({ error: FULL, atCapacity: true });
    // Nothing is made for a task that could not work, and a saved draft stays one.
    expect((await post("session/create", "gamma", { title: "New", prompt: "go", model: MODEL, start: true })).status).toBe(429);
    expect((await post("session/start", "gamma", { session: draft })).status).toBe(429);
    expect(await tasks("gamma")).toEqual([expect.objectContaining({ id: draft, draft: true })]);
    // Saving work for later starts nothing, and neither does a message into a turn that runs.
    expect((await post("session/create", "gamma", { title: "Another", prompt: "later", model: MODEL, draft: true })).status).toBe(200);
    expect((await say("alpha", "one more thing")).status).toBe(200);

    claude.waiting[1]!();
    await vi.waitFor(async () => expect((await say("gamma")).status).toBe(200), { timeout: 10_000 });
  }, 40_000);

  it("holds the slot while a task's copy is made, so two starts cannot both take the last one", async () => {
    await open({ activeTurns: 1 });
    await gitRepo("gamma");
    const start = (title: string) => post("session/create", "gamma", { title, prompt: "go", model: MODEL, start: true });
    const answers = await Promise.all([start("One"), start("Two"), start("Three")]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 429, 429]);
    expect(await tasks("gamma")).toHaveLength(1);
    await vi.waitFor(() => expect(claude.waiting).toHaveLength(1), { timeout: 10_000 });
  }, 40_000);
});

describe("reviews running at once", () => {
  it("refuses another task's review while the limit is reached, and takes it when one ends", async () => {
    const task = (id: string) => ({
      id, title: id, branch: "task/" + id, folder: join(root, "alpha"), root: join(root, "alpha"), baseBranch: "main", base: "base",
      model: "codex:gpt-5.4", landed: false, running: false,
    });
    const runner = new TaskReviewRunner(root, new ReviewSettingsStore(root), {
      getTask: (_project: string, session: string) => task(session) as never,
      getAvailableModels: async () => [{ id: MODEL, label: "Claude" }],
      resolveAccountEnv: async () => ({ env: process.env, accountId: undefined }),
      spawnCli: claude.spawnCli,
      git: async (args) => ({
        code: 0, stderr: "",
        stdout: args[0] === "rev-parse" ? "head123\n" : args[0] === "rev-list" ? "1\n" : args[0] === "diff" ? "src/a.ts\n" : "",
      }),
      maxActiveReviews: 2,
    });
    try {
      // Asked for together: the one that loses is refused although a slot was free when it was asked for.
      const first = await Promise.allSettled(["a", "b", "c"].map((id) => runner.start("alpha", id)));
      expect(first.map((answer) => answer.status)).toEqual(["fulfilled", "fulfilled", "rejected"]);
      const refusal = { status: 429, message: "Meridian is already running 2 reviews, the most it runs at once. Try again when one of them has finished." };
      expect((first[2] as PromiseRejectedResult).reason).toMatchObject(refusal);
      await expect(runner.start("alpha", "c")).rejects.toMatchObject(refusal);
      expect(runner.activeRuns).toBe(2);

      runner.cancel("alpha", "a");
      await vi.waitFor(() => expect(runner.activeRuns).toBe(1), { timeout: 10_000 });
      await expect(runner.start("alpha", "c")).resolves.toMatchObject({ ok: true });
    } finally {
      await runner.dispose();
    }
  }, 40_000);
});

describe("requests in a minute", () => {
  it("answers 429 with the time to wait, for each kind of request apart, and leaves every other route alone", async () => {
    await open({ requestsPerMinute: 3 });
    // A request that is refused for its contents counts too: a loop that sends nonsense is still a loop.
    for (const path of ["send", "session/create", "review/start"]) {
      for (let i = 0; i < 3; i++) expect((await post(path, "alpha", { model: 5 })).status, path).toBe(400);
      const refused = await post(path, "alpha");
      expect(refused.status, path).toBe(429);
      expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(50);
      expect((await refused.json() as { error: string }).error).toMatch(/^Meridian got 3 of these requests in the last minute, so it did not carry this one out\. Try again in \d+ seconds\.$/);
    }
    for (let i = 0; i < 5; i++) expect((await fetch(`${base}/sessions?project=alpha`, { headers })).status).toBe(200);
    // Without the token nothing is counted: a stranger cannot use the person's requests up.
    expect((await fetch(`${base}/send`, { method: "POST", body: "{}" })).status).toBe(401);
  });

  it("takes a full minute's work of one person without a word", async () => {
    await open({});
    for (let i = 0; i < 60; i++) expect((await post("session/create", "alpha", { title: `Draft ${i}`, prompt: "later", model: MODEL, draft: true })).status).not.toBe(429);
    expect((await say("alpha")).status).toBe(200);
  }, 40_000);
});

it("refuses a page sent as a picture, and starts nothing for it", async () => {
  await open({});
  const base64 = Buffer.from("<!doctype html><script>alert(1)</script>").toString("base64");
  const refused = await post("send", "alpha", { text: "look", attachments: [{ name: "shot.png", mediaType: "image/png", base64 }] });
  expect(refused.status).toBe(400);
  expect((await refused.json() as { error: string }).error).toBe('"shot.png" was sent as image/png, but its contents are not. Attach the original picture again.');
  expect(claude.waiting).toHaveLength(0);
  expect(await readFile(join(root, "project-chat.json"), "utf8").catch(() => "")).not.toContain("alpha");
});
