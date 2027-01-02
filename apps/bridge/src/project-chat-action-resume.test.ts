import { execFileSync, spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createProjectChatFeature } from "./features/project-chat.js";
import type { ChatSpawnFn } from "./project-chat/cli-drivers.js";
import { TRANSCRIPTS_DIR_NAME } from "./project-chat/store.js";

/** Route-level tests verifying which task-advancing actions resume a paused task's automation. */

const HOOK = "#!/bin/sh\nexit 0\n";
const git = (args: string[], cwd: string) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" }).toString().trim();

const CLI = (gates: string) => `
import { createInterface } from "node:readline";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
createInterface({ input: process.stdin }).on("line", async (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== "user") return;
  const text = JSON.stringify(msg.message);
  const word = (name) => new RegExp("\\\\[\\\\[" + name + "(?::([^\\\\]]+))?\\\\]\\\\]").exec(text);
  const gate = word("gate");
  while (gate && !existsSync(join(${JSON.stringify(gates)}, gate[1]))) await new Promise((go) => setTimeout(go, 20));
  if (word("write")) writeFileSync(join(process.cwd(), word("write")[1]), "made by the task\\n");
  if (word("hook")) writeFileSync(join(process.cwd(), ".githooks", "pre-commit"), "#!/bin/sh\\n# " + word("hook")[1] + "\\nexit 0\\n");
  if (word("badhook")) writeFileSync(join(process.cwd(), ".githooks", "pre-commit"), "#!/bin/sh\\n# " + (word("badhook")[1] || "v1") + "\\necho 'hook refused commit' >&2\\nexit 1\\n");
  let reply = "Done.";
  if (word("blocked")) reply = "Cannot finish.\\n\\nMERIDIAN-STEP-BLOCKED: " + word("blocked")[1];
  send({ type: "system", subtype: "init", session_id: "sess", cwd: process.cwd() });
  send({ type: "assistant", message: { id: "m" + Date.now(), content: [{ type: "text", text: reply }] } });
  send({ type: "result", subtype: "success", stop_reason: "end_turn", session_id: "sess" });
});
`;

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function harness() {
  const root = mkdtempSync(join(tmpdir(), "meridian-action-resume-"));
  const dataDir = join(root, "data");
  const taskHome = join(root, "tasks");
  const repo = join(root, "repo");
  const gates = join(root, "gates");
  const registryPath = join(root, "projects.json");
  const script = join(root, "cli.mjs");
  for (const dir of [dataDir, taskHome, gates, join(repo, ".githooks")]) mkdirSync(dir, { recursive: true });
  git(["init", "-q", "-b", "main"], repo);
  for (const [k, v] of [["user.name", "t"], ["user.email", "t@example.test"], ["core.hooksPath", ".githooks"], ["core.autocrlf", "false"]]) {
    git(["config", k!, v!], repo);
  }
  writeFileSync(join(repo, ".githooks", "pre-commit"), HOOK, { mode: 0o755 });
  git(["add", "-A"], repo);
  git(["update-index", "--chmod=+x", ".githooks/pre-commit"], repo);
  git(["commit", "-qm", "initial"], repo);
  writeFileSync(registryPath, JSON.stringify([{ key: "shop", name: "Shop", folder: repo }]), "utf8");
  writeFileSync(script, CLI(gates), "utf8");

  const spawnCli: ChatSpawnFn = ({ cwd, env }) =>
    spawn(process.execPath, [script], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });

  const bridgeConfig = {
    host: "127.0.0.1",
    port: 0,
    appDataDir: dataDir,
    tokenFile: join(dataDir, "daemon-token"),
    taskHome,
    maxBodyBytes: 1024 * 1024,
  };
  const feature = createProjectChatFeature({
    config: bridgeConfig,
    options: {
      config: bridgeConfig,
      registryPath,
      projectChatSpawn: spawnCli,
      findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
      toolSettings: { get: () => ({}), autoApproves: () => false },
    } as never,
    token: "test",
    termhostOrigin: "http://127.0.0.1:8750",
    log: () => {},
    requireAuth: () => true,
    isClosing: () => false,
  });

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    void feature.handle(req, res, { method: req.method ?? "GET", path: url.pathname, url });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  cleanups.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await feature.stop();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const post = async (path: string, body: Record<string, unknown>) => {
    const res = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ project: "shop", ...body }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };

  const row = async (session: string) => (await feature.chat.listSessions("shop")).find((s) => s.id === session)!;
  const until = async (what: string, done: () => boolean | Promise<boolean>) => {
    for (const end = Date.now() + 30_000; !(await done());) {
      if (Date.now() > end) throw new Error(`Timed out waiting for: ${what}`);
      await new Promise((go) => setTimeout(go, 20));
    }
  };
  const rest = async (session: string) => {
    await until("task to rest", async () => {
      const now = await row(session);
      return !now.running && now.plan?.state !== "running";
    });
    return row(session);
  };
  const notices = (session: string) => {
    const dir = join(dataDir, TRANSCRIPTS_DIR_NAME);
    const files = readdirSync(dir).filter((name) => name.includes(session) || name.endsWith(".json"));
    return files
      .flatMap((name) => JSON.parse(readFileSync(join(dir, name), "utf8")) as { role: string; text: string }[])
      .filter((msg) => msg.role === "notice")
      .map((msg) => msg.text);
  };
  const openGate = (name: string) => writeFileSync(join(gates, name), "");
  const project = { key: "shop", folder: repo };

  return { feature, chat: feature.chat, post, row, until, rest, notices, openGate, project };
}

describe("task-advancing routes resume automation", () => {
  it("lifts a person pause on plan/start, plan/retry, plan/done, and plan/skip, and keeps it on plan/pause", async () => {
    const h = await harness();
    const made = await h.chat.createSession(h.project, {
      title: "Multi-step work",
      planSteps: [
        { title: "First", prompt: "[[gate:s1]] [[write:one.txt]]" },
        { title: "Second", prompt: "[[blocked:waiting on fixture]]" },
        { title: "Third", prompt: "[[write:three.txt]]" },
      ],
    });
    await h.chat.setTaskAutomation("shop", made.id, { autoReview: "on" });

    // 1. plan/start lifts a person pause and returns an unpaused session immediately.
    await h.chat.pauseAutomationForPerson("shop", made.id, "You stopped the task.");
    expect((await h.row(made.id)).automationPaused?.reason).toBe("You stopped the task.");

    const started = await h.post("/project-chat/plan/start", { session: made.id });
    expect(started.status).toBe(200);
    expect(started.body.session.automationPaused).toBeUndefined();
    expect((await h.row(made.id)).automationPaused).toBeUndefined();

    // 2. plan/pause keeps a person pause in place while step 1 finishes.
    await h.until("step 1 running", async () => (await h.row(made.id)).plan?.steps[0]?.status === "running");
    await h.chat.pauseAutomationForPerson("shop", made.id, "You stopped the task.");
    expect((await h.row(made.id)).automationPaused?.reason).toBe("You stopped the task.");

    const paused = await h.post("/project-chat/plan/pause", { session: made.id });
    expect(paused.status).toBe(200);
    expect(paused.body.session.automationPaused?.reason).toBe("You stopped the task.");
    expect((await h.row(made.id)).automationPaused?.reason).toBe("You stopped the task.");

    h.openGate("s1");
    await h.rest(made.id);
    expect((await h.row(made.id)).plan?.state).toBe("paused");
    expect((await h.row(made.id)).automationPaused?.reason).toBe("You stopped the task.");

    // Resume via plan/start -> clears pause, runs step 2 which ends blocked/failed.
    const resumed = await h.post("/project-chat/plan/start", { session: made.id });
    expect(resumed.status).toBe(200);
    expect(resumed.body.session.automationPaused).toBeUndefined();
    await h.rest(made.id);
    expect((await h.row(made.id)).plan?.steps[1]?.status).toBe("failed");

    // 3. plan/retry lifts a person pause and returns an unpaused session.
    await h.chat.pauseAutomationForPerson("shop", made.id, "You stopped the task.");
    const retried = await h.post("/project-chat/plan/retry", { session: made.id, stepIndex: 1 });
    expect(retried.status).toBe(200);
    expect(retried.body.session.automationPaused).toBeUndefined();
    expect((await h.row(made.id)).automationPaused).toBeUndefined();
    await h.rest(made.id);
    expect((await h.row(made.id)).plan?.steps[1]?.status).toBe("failed");

    // 4. plan/done lifts a person pause and returns an unpaused session.
    await h.chat.pauseAutomationForPerson("shop", made.id, "You stopped the task.");
    const marked = await h.post("/project-chat/plan/done", { session: made.id, stepIndex: 1 });
    expect(marked.status).toBe(200);
    expect(marked.body.session.automationPaused).toBeUndefined();
    expect((await h.row(made.id)).automationPaused).toBeUndefined();

    // 5. plan/skip lifts a person pause and returns an unpaused session.
    await h.chat.pauseAutomationForPerson("shop", made.id, "You stopped the task.");
    const skipped = await h.post("/project-chat/plan/skip", { session: made.id });
    expect(skipped.status).toBe(200);
    expect(skipped.body.session.automationPaused).toBeUndefined();
    expect((await h.row(made.id)).automationPaused).toBeUndefined();
  }, 90_000);

  it("lifts a person pause on checks/allow, keeps pause on 409, and avoids duplicate notice for commitRefused stops", async () => {
    const h = await harness();
    const made = await h.chat.createSession(h.project, { title: "Hook change" });
    await h.chat.setTaskAutomation("shop", made.id, { autoReview: "on", autoSendFindings: "blockers" });
    const target = { key: "shop", folder: made.folder!, session: made.id };

    // Trigger a commit hold by modifying .githooks/pre-commit.
    h.chat.send(target, "[[hook:v1]] [[write:a.txt]]", []);
    await h.rest(made.id);
    const firstStamp = (await h.chat.projectStatus(h.project, made.id)).task!.commitFailure!.checks!.stamp;

    // Pause with a person pause. A 409 stamp mismatch must NOT lift it.
    await h.chat.pauseAutomationForPerson("shop", made.id, "You stopped the task.");
    const bad = await h.post("/project-chat/checks/allow", { session: made.id, stamp: "0".repeat(64) });
    expect(bad.status).toBe(409);
    expect((await h.row(made.id)).automationPaused?.reason).toBe("You stopped the task.");

    // Valid allow lifts the person pause and posts the resumed notice once.
    const beforePersonNotices = h.notices(made.id).filter((t) => t.includes("Automation resumed for this task.")).length;
    const allowed = await h.post("/project-chat/checks/allow", { session: made.id, stamp: firstStamp });
    expect(allowed.status).toBe(200);
    expect((await h.row(made.id)).commitFailure).toBeUndefined();
    expect((await h.row(made.id)).automationPaused).toBeUndefined();
    const afterPersonNotices = h.notices(made.id).filter((t) => t.includes("Automation resumed for this task.")).length;
    expect(afterPersonNotices - beforePersonNotices).toBe(1);

    // Trigger a second commit hold, this time with an automation-created commitRefused pause.
    h.chat.send(target, "[[hook:v2]] [[write:b.txt]]", []);
    await h.rest(made.id);
    const secondStamp = (await h.chat.projectStatus(h.project, made.id)).task!.commitFailure!.checks!.stamp;
    await h.chat.setTaskAutomationPaused("shop", made.id, {
      reason: "The commit check still refused the changes.",
      by: "automation",
      commitRefused: true,
    });
    expect((await h.row(made.id)).automationPaused).toMatchObject({ by: "automation", commitRefused: true });

    const beforeCommitStopNotices = h.notices(made.id).filter((t) => t.includes("Automation resumed for this task.")).length;
    const allowedSecond = await h.post("/project-chat/checks/allow", { session: made.id, stamp: secondStamp });
    expect(allowedSecond.status).toBe(200);
    expect((await h.row(made.id)).commitFailure).toBeUndefined();
    expect((await h.row(made.id)).automationPaused).toBeUndefined();
    // endCommitStop already appended "Automation resumed for this task." to its notice; no second notice is posted.
    const afterCommitStopNotices = h.notices(made.id).filter((t) => t.includes("Automation resumed for this task.")).length;
    expect(afterCommitStopNotices - beforeCommitStopNotices).toBe(1);
  }, 90_000);

  it("keeps a pause in place when checks/allow allows the hook but the hook still refuses the commit", async () => {
    const h = await harness();
    const made = await h.chat.createSession(h.project, { title: "Refusing hook" });
    await h.chat.setTaskAutomation("shop", made.id, { autoReview: "on", autoSendFindings: "blockers" });
    const target = { key: "shop", folder: made.folder!, session: made.id };

    // 1. Person pause stays in place when the allowed hook refuses the commit.
    h.chat.send(target, "[[badhook]] [[write:refused.txt]]", []);
    await h.rest(made.id);
    const firstStamp = (await h.chat.projectStatus(h.project, made.id)).task!.commitFailure!.checks!.stamp;
    await h.chat.pauseAutomationForPerson("shop", made.id, "You stopped the task.");

    const beforeNotices = h.notices(made.id).filter((t) => t.includes("Automation resumed for this task.")).length;
    const allowed = await h.post("/project-chat/checks/allow", { session: made.id, stamp: firstStamp });
    expect(allowed.status).toBe(200);
    expect((await h.row(made.id)).automationPaused?.reason).toBe("You stopped the task.");
    expect((await h.row(made.id)).commitFailure?.reason).toContain("hook refused commit");
    expect(h.notices(made.id).filter((t) => t.includes("Automation resumed for this task.")).length).toBe(beforeNotices);

    // 2. Standing automation commitRefused stop also stays in place when the allowed hook refuses the commit.
    await h.chat.setTaskAutomationPaused("shop", made.id, null);
    h.chat.send(target, "[[badhook:v2]] [[write:refused2.txt]]", []);
    await h.rest(made.id);
    const secondStamp = (await h.chat.projectStatus(h.project, made.id)).task!.commitFailure!.checks!.stamp;
    await h.chat.setTaskAutomationPaused("shop", made.id, {
      reason: "The commit check still refused the changes.",
      by: "automation",
      commitRefused: true,
    });

    const beforeCommitStopNotices = h.notices(made.id).filter((t) => t.includes("Automation resumed for this task.")).length;
    const allowedSecond = await h.post("/project-chat/checks/allow", { session: made.id, stamp: secondStamp });
    expect(allowedSecond.status).toBe(200);
    expect((await h.row(made.id)).automationPaused).toMatchObject({
      reason: "The commit check still refused the changes.",
      by: "automation",
      commitRefused: true,
    });
    expect(h.notices(made.id).filter((t) => t.includes("Automation resumed for this task.")).length).toBe(beforeCommitStopNotices);
  }, 90_000);

  it("lifts a person pause on branch/return when it succeeds, and keeps it when refused", async () => {
    const h = await harness();
    const made = await h.chat.createSession(h.project, { title: "Branch return" });
    await h.chat.setTaskAutomation("shop", made.id, { autoReview: "on" });
    const folder = made.folder!;

    // Switch copy off its task branch and create a dirty file so branch/return refuses.
    git(["checkout", "-b", "other-branch"], folder);
    writeFileSync(join(folder, "dirty.txt"), "uncommitted\n", "utf8");
    await h.chat.pauseAutomationForPerson("shop", made.id, "You stopped the task.");

    const refused = await h.post("/project-chat/branch/return", { session: made.id });
    expect(refused.status).toBe(409);
    expect((await h.row(made.id)).automationPaused?.reason).toBe("You stopped the task.");

    // Clean up dirty file so branch/return succeeds and lifts the pause.
    rmSync(join(folder, "dirty.txt"));
    const returned = await h.post("/project-chat/branch/return", { session: made.id });
    expect(returned.status).toBe(200);
    expect(git(["branch", "--show-current"], folder)).toBe(made.branch);
    expect((await h.row(made.id)).automationPaused).toBeUndefined();
    expect(h.notices(made.id).filter((t) => t === "Automation resumed for this task.")).toHaveLength(1);
  }, 60_000);
});
