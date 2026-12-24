/**
 * A review whose reviewer asks for its own file reader: a file of the copy is read, anything else is refused,
 * and a reviewer that goes silent after a refusal is asked once to finish. The stand-in CLI sends the request
 * a real Antigravity review sent, and ends its turn without a word when refused, as Antigravity did.
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReviewSettingsStore } from "../review-settings.js";
import type { GitRunner } from "../sessions/worktree.js";
import type { ChatSpawnFn } from "./cli-drivers.js";
import { buildReviewAfterRefusalPrompt, buildReviewFollowUpPrompt, buildReviewPrompt, TaskReviewRunner, type TaskReviewInfo } from "./review.js";

const tempDirs: string[] = [];
const makeTempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};
afterEach(() => { while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true }); });

const verdict = (value: Record<string, unknown>) => ["```meridian-review", JSON.stringify(value), "```"].join("\n");
const APPROVE = { verdict: "approve", riskLevel: "low", summary: "Shipping is added correctly.", findings: [], recommendation: { action: "ship_merge", reason: "Nothing to fix." } };

/** Speaks the Agent Client Protocol. Each turn may first ask to read files with its own reader, one request
 *  per file, in the shape Antigravity sends; refused any of them, it ends the turn without a word. */
const FAKE_CLI = `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\\n");
const turns = JSON.parse(process.env.FAKE_TURNS);
const log = (entry) => appendFileSync(process.env.FAKE_LOG_PATH, JSON.stringify(entry) + "\\n");
const waiting = new Map();
let turn = 0;
const ask = (path, at) => new Promise((done) => {
  const id = "permission-" + turn + "-" + at;
  waiting.set(id, done);
  send({ id, method: "session/request_permission", params: { sessionId: "s1", toolCall: {
    sessionUpdate: "tool_call", toolCallId: "call_" + at, name: "read_file", args: { Path: path }, status: "pending", kind: "read",
    title: "File " + path, locations: [{ path }], rawInput: { Path: path },
  }, options: turns[turn]?.lasting
    ? [{ optionId: "always", name: "Always allow", kind: "allow_always" }, { optionId: "deny", name: "Deny", kind: "reject_once" }]
    : [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } });
});
createInterface({ input: process.stdin }).on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === undefined && waiting.has(msg.id)) return waiting.get(msg.id)(msg.result?.outcome?.optionId);
  if (msg.method === "initialize") return send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (msg.method === "session/new") return send({ id: msg.id, result: { sessionId: "s1" } });
  if (msg.method !== "session/prompt") return send({ id: msg.id, result: {} });
  const spec = turns[turn] ?? {};
  log({ turn, prompt: msg.params.prompt.map((block) => block.text ?? "").join("\\n") });
  const answers = await Promise.all((spec.reads ?? []).map(ask));
  log({ turn, answers });
  turn += 1;
  const text = answers.every((answer) => answer === "allow") ? spec.text : spec.textWhenRefused;
  if (text) send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", messageId: "m" + turn, content: { type: "text", text } } } });
  send({ id: msg.id, result: { stopReason: "end_turn" } });
});
`;

/** `lasting`: the CLI offers a permission that lasts and no one-time one. */
interface Turn { reads?: string[]; text?: string; textWhenRefused?: string; lasting?: boolean }

function setup(turns: (copy: string, outside: string) => Turn[], reviewTimeoutMs?: number) {
  const dataDir = makeTempDir("meridian-review-refusal-");
  const home = makeTempDir("meridian-task-refusal-");
  const copy = join(home, "task-a");
  mkdirSync(join(copy, "src"), { recursive: true });
  writeFileSync(join(copy, "src", "shipping.js"), "export const FLAT_FEE_CENTS = 499;\n");
  const outside = join(home, "outside.txt");
  writeFileSync(outside, "outside\n");
  const scriptPath = join(dataDir, "fake-reading-cli.mjs");
  writeFileSync(scriptPath, FAKE_CLI);
  const logPath = join(dataDir, "turns.jsonl");
  writeFileSync(logPath, "");
  const settings = new ReviewSettingsStore(dataDir);
  settings.save({ rankedModels: ["antigravity:gemini-4-neon-high"], excludeAuthorProvider: false, verifyUiByDefault: false, instructions: "" });
  const head = "sha0000000000077";
  const git: GitRunner = async (args) => {
    if (args[0] === "rev-parse") return { code: 0, stdout: `${head}\n`, stderr: "" };
    if (args[0] === "rev-list") return { code: 0, stdout: "1\n", stderr: "" };
    if (args[0] === "diff") return { code: 0, stdout: "src/shipping.js\n", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const task: TaskReviewInfo = {
    root: copy, folder: copy, branch: "task/shipping", base: "main", title: "Add shipping", model: "codex:gpt-5.4", lastCommitModel: "codex:gpt-5.4", landed: false, running: false,
  };
  const spawnCli: ChatSpawnFn = () => spawn(process.execPath, [scriptPath], {
    cwd: copy, env: { ...process.env, FAKE_TURNS: JSON.stringify(turns(copy, outside)), FAKE_LOG_PATH: logPath }, stdio: ["pipe", "pipe", "pipe"],
  });
  const runner = new TaskReviewRunner(dataDir, settings, {
    getTask: () => task,
    getAvailableModels: async () => [{ id: "antigravity:gemini-4-neon-high", label: "Gemini" }],
    resolveAccountEnv: async () => ({ env: { ...process.env }, accountId: undefined }),
    spawnCli, git,
    ...(reviewTimeoutMs === undefined ? {} : { reviewTimeoutMs }),
  });
  const logged = () => readFileSync(logPath, "utf8").trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as { turn: number; prompt?: string; answers?: string[] });
  const finish = async () => {
    await runner.start("proj-1", "sess-1");
    await vi.waitFor(() => expect(runner.latestSummary("proj-1", "sess-1", head)?.status).not.toBe("running"), { timeout: 10_000 });
    const { latest } = await runner.snapshot("proj-1", "sess-1");
    await runner.dispose();
    return { latest: latest!, prompts: logged().flatMap((entry) => entry.prompt === undefined ? [] : [entry.prompt]), answers: logged().flatMap((entry) => entry.answers ?? []) };
  };
  return { finish };
}

describe("a reviewer that uses its own file reader", () => {
  it("reads files of the task's copy, several at once, and gives its verdict", async () => {
    const { latest, prompts, answers } = await setup((copy) => [
      { reads: [join(copy, "src", "shipping.js"), `/${join(copy, "src", "shipping.js").replace(/\\/g, "/")}`.replace(/^\/\//, "/")], text: verdict(APPROVE) },
    ]).finish();
    expect(answers).toEqual(["allow", "allow"]);
    expect(prompts).toHaveLength(1);
    expect(latest).toMatchObject({ status: "completed", verdict: "approve" });
  });

  it("is refused a file outside the copy, asked once to finish, and then gives its verdict", async () => {
    const { latest, prompts, answers } = await setup((copy, outside) => [
      { reads: [join(copy, "src", "shipping.js"), outside], text: "never said" },
      { text: verdict({ ...APPROVE, verdict: "comment", summary: "Could not look at one file." }) },
    ]).finish();
    expect(answers).toEqual(["allow", "deny"]);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("[Meridian Review: Finish After a Refused Request]");
    expect(prompts[1]).toContain("one of your requests was refused");
    expect(prompts[1]).toContain("```meridian-review");
    expect(latest).toMatchObject({ status: "completed", verdict: "comment", summary: "Could not look at one file." });
    // What the reviewer was asked is not written into the review as if a person had said it.
    expect(latest.messages.some((message) => message.role === "user")).toBe(false);
  });

  it("is asked once only: silence after that is no verdict, never an approval", async () => {
    const { latest, prompts } = await setup((_copy, outside) => [
      { reads: [outside] }, { reads: [outside] }, { text: verdict(APPROVE) }, { text: verdict(APPROVE) },
    ]).finish();
    expect(prompts).toHaveLength(2);
    expect(latest.verdict ?? null).toBeNull();
    expect(latest.status === "failed" || Boolean(latest.resultIssue)).toBe(true);
    expect(latest.recommendation).toBeUndefined();
  });

  it("is never given a permission that lasts: a file of the copy is refused when that is all the CLI offers", async () => {
    const { latest, prompts, answers } = await setup((copy) => [
      { reads: [join(copy, "src", "shipping.js")], lasting: true, text: verdict(APPROVE) },
      { text: verdict({ ...APPROVE, verdict: "comment", summary: "Read through the other tools." }) },
    ]).finish();
    expect(answers).toEqual(["deny"]);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("one of your requests was refused");
    expect(latest).toMatchObject({ status: "completed", verdict: "comment" });
  });

  it("does not follow the one question with a format repair", async () => {
    const { latest, prompts } = await setup((_copy, outside) => [
      { reads: [outside] }, { text: "I could not read the file, so here is prose without a block." }, { text: verdict(APPROVE) },
    ]).finish();
    expect(prompts).toHaveLength(2);
    expect(latest.verdict ?? null).toBeNull();
  });

  it("is not asked when it wrote something, or when nothing was refused", async () => {
    const refusedButSpoke = await setup((_copy, outside) => [
      { reads: [outside], textWhenRefused: verdict({ ...APPROVE, verdict: "comment", summary: "One file was out of reach." }) }, { text: verdict(APPROVE) },
    ]).finish();
    expect(refusedButSpoke.prompts).toHaveLength(1);
    expect(refusedButSpoke.latest).toMatchObject({ verdict: "comment" });

    const silent = await setup(() => [{}, { text: verdict(APPROVE) }]).finish();
    expect(silent.prompts).toHaveLength(1);
    expect(silent.latest.verdict ?? null).toBeNull();
  });

  it("is not asked when the review has no time left", async () => {
    const { latest, prompts } = await setup((_copy, outside) => [{ reads: [outside] }, { text: verdict(APPROVE) }], 1).finish();
    expect(prompts.length).toBeLessThanOrEqual(1);
    expect(latest.verdict ?? null).toBeNull();
  });
});

describe("what a reviewer is told about its tools", () => {
  const told = [
    buildReviewPrompt({ baseRef: "main", branch: "task/x", title: "T", round: 1, verifyUi: false, effort: "standard", instructions: "" } as Parameters<typeof buildReviewPrompt>[0]),
    buildReviewFollowUpPrompt({ run: { commitSha: "abc1234" }, baseRef: "main", branch: "task/x", title: "T", userText: "Why?", resumedSession: true } as Parameters<typeof buildReviewFollowUpPrompt>[0]),
    buildReviewAfterRefusalPrompt({ refused: 3, verifyUi: false }),
  ];
  it.each(told.map((text, at) => [at, text] as const))("prompt %i names the look-only tools first and says where its own reader works", (_at, text) => {
    const tools = text.indexOf("`read_file`, `list_files`, `search_text`, `git_diff`");
    const own = text.indexOf("A file reader of your own also works, but only for text files inside the task's copy");
    expect(tools).toBeGreaterThan(-1);
    expect(own).toBeGreaterThan(tools);
    expect(text).toContain("A refusal does not end the review");
    expect(text).not.toContain("ends the review early");
  });

  it("says how many requests were refused and never asks for an approval", () => {
    expect(told[2]).toContain("3 of your requests were refused");
    expect(told[2]).toContain("Never approve what you could not look at.");
  });
});
