import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AutomationOverrides } from "../../../../shared/contracts/automation.js";
import { ProjectChat } from "../project-chat.js";
import { TaskAutomation } from "./automation.js";
import type { ChatSpawnFn } from "./cli-drivers.js";
import { TRANSCRIPTS_DIR_NAME } from "./store.js";

/** For tests only: a real project with a commit check, a task in it, and a stand-in for its CLI. Everything
 *  here is invented. */

const dirs: string[] = [];
const chats = new Set<ProjectChat>();
/** Ends every Bridge a test started and removes its folders: what `afterEach` runs. */
export async function endScenes(): Promise<void> {
  for (const chat of chats) await chat.dispose();
  chats.clear();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

/** A check that lets everything through. */
export const HOOK = "#!/bin/sh\nexit 0\n";
const storePath = (data: string) => join(data, "project-chat.json");
export const git = (args: string[], cwd: string) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" }).toString().trim();

/** A stand-in CLI that does what its prompt's `[[...]]` words say, and notes every prompt it is sent. It speaks
 *  Claude Code's lines, and ACP for the one thing only that says of a task's reply: that it was cut short. */
const CLI = (log: string, gates: string, fixes: string) => `
import { createInterface } from "node:readline";
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const hook = (body) => writeFileSync(join(process.cwd(), ".githooks", "pre-commit"), body);
createInterface({ input: process.stdin }).on("line", async (line) => {
  const msg = JSON.parse(line);
  const acp = msg.jsonrpc === "2.0";
  const answer = (result) => send({ jsonrpc: "2.0", id: msg.id, result });
  if (acp && msg.method !== "session/prompt") {
    if (msg.id !== undefined) answer(msg.method === "initialize" ? { protocolVersion: 1 } : msg.method === "session/new" ? { sessionId: "sess" } : {});
    return;
  }
  if (!acp && msg.type !== "user") return;
  let text = JSON.stringify(acp ? msg.params : msg.message);
  if (/What the commit said:/.test(text) && !/\\[\\[/.test(text)) {
    const [next = "", ...rest] = JSON.parse(readFileSync(${JSON.stringify(fixes)}, "utf8"));
    writeFileSync(${JSON.stringify(fixes)}, JSON.stringify(rest));
    text = next;
  }
  appendFileSync(${JSON.stringify(log)}, line + "\\n");
  const word = (name) => new RegExp("\\\\[\\\\[" + name + "(?::([^\\\\]]+))?\\\\]\\\\]").exec(text);
  const gate = word("gate");
  while (gate && !existsSync(join(${JSON.stringify(gates)}, gate[1]))) await new Promise((go) => setTimeout(go, 20));
  if (word("write")) writeFileSync(join(process.cwd(), word("write")[1]), "made by the task\\n");
  if (word("bad")) { const [file, how] = word("bad")[1].split("="); writeFileSync(join(process.cwd(), file), "not allowed: " + how + "\\n"); }
  if (word("remove")) rmSync(join(process.cwd(), word("remove")[1]), { force: true });
  if (word("hook")) hook("#!/bin/sh\\n# " + word("hook")[1] + "\\nexit 0\\n");
  if (word("badhook")) hook("#!/bin/sh\\necho 'the new check says no' >&2\\nexit 1\\n");
  if (word("undo")) hook(${JSON.stringify(HOOK)});
  let reply = "Done.";
  if (word("blocked")) reply = "I stopped.\\n\\nMERIDIAN-STEP-BLOCKED: " + word("blocked")[1];
  if (word("ask")) reply = "Undone.\\n\\nMERIDIAN-TASK-WAITING: " + word("ask")[1];
  if (acp) {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } } });
    return answer({ stopReason: word("cut") ? "max_tokens" : "end_turn" });
  }
  send({ type: "system", subtype: "init", session_id: "sess", cwd: process.cwd() });
  send({ type: "assistant", message: { id: "m" + Date.now(), content: [{ type: "text", text: reply }] } });
  send({ type: "result", subtype: "success", stop_reason: "end_turn", session_id: "sess" });
});
`;

export type Step = { id?: string; title: string; prompt: string; dependsOn?: string[] };

export interface SceneOptions {
  model?: string;
  /** The project's own pre-commit check; by default one that lets everything through. */
  hook?: string;
  /** What the task does with each refusal it is sent, in turn; after the last it changes nothing. */
  fixes?: string[];
}

/** A check that refuses while a text file holds what `[[bad:file=how]]` writes, and says how. */
export const STRICT_HOOK = `#!/bin/sh
found=$(cat ./*.txt 2>/dev/null | grep '^not allowed' | head -n 1)
[ -z "$found" ] && exit 0
echo "$found" >&2
exit 1
`;

/** A project with a check, and one task in it: a plan of `steps`, or a plain task without any. */
export async function scene(steps: Step[], { model, hook = HOOK, fixes = [] }: SceneOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), "meridian-plan-ok-"));
  dirs.push(root);
  const [data, repo, gates, fixing, log, script] = [join(root, "data"), join(root, "repo"), join(root, "gates"), join(root, "fixes.json"), join(root, "prompts.log"), join(root, "cli.mjs")];
  for (const dir of [data, gates, join(repo, ".githooks")]) mkdirSync(dir, { recursive: true });
  git(["init", "-q", "-b", "main"], repo);
  for (const [key, value] of [["user.name", "t"], ["user.email", "t@example.test"], ["core.hooksPath", ".githooks"], ["core.autocrlf", "false"]]) git(["config", key!, value!], repo);
  writeFileSync(join(repo, ".githooks", "pre-commit"), hook, { mode: 0o755 });
  git(["add", "-A"], repo);
  git(["update-index", "--chmod=+x", ".githooks/pre-commit"], repo);
  git(["commit", "-qm", "initial"], repo);
  writeFileSync(log, "");
  writeFileSync(fixing, JSON.stringify(fixes));
  writeFileSync(script, CLI(log, gates, fixing));
  const spawnCli: ChatSpawnFn = ({ cwd, env }) => spawn(process.execPath, [script], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  const settled: string[] = [];
  /** The tool asks before every command, so a commit script it changed waits for the person. */
  const start = () => {
    const chat = new ProjectChat(data, {
      spawnCli, findProcessesInFolder: async () => ({ status: "ok", processes: [] }), closeRetryDelayMs: 0,
      toolSettings: { get: () => ({}), autoApproves: () => false } as never, sandboxed: () => false,
    });
    chat.addTaskSettledListener((_project, session) => settled.push(session));
    chats.add(chat);
    return chat;
  };
  let chat = start();
  const project = { key: "shop", folder: repo };
  const made = await chat.createSession(project, { title: "Faster checks", ...(steps.length ? { planSteps: steps } : {}), ...(model ? { model } : {}) });
  const target = { key: "shop", folder: made.folder!, session: made.id };
  const row = async () => (await chat.listSessions("shop")).find(({ id }) => id === made.id)!;
  const until = async (what: string, done: () => boolean | Promise<boolean>) => {
    for (const end = Date.now() + 30_000; !await done();) {
      if (Date.now() > end) throw new Error(`Timed out waiting for: ${what}`);
      await new Promise((go) => setTimeout(go, 20));
    }
  };
  const rest = async () => {
    await until("the task to rest", async () => { const now = await row(); return !now.running && now.plan?.state !== "running"; });
    return row();
  };
  const question = async () => (await chat.projectStatus(project, made.id)).task!.commitFailure;
  const saved = () => (JSON.parse(readFileSync(storePath(data), "utf8")) as Record<string, any>)[`shop\u0000${made.id}`];
  let automation: TaskAutomation | undefined;
  const automate = () => {
    automation = new TaskAutomation(chat, {
      activeRuns: 0,
      snapshot: async () => ({ latest: null, history: [], suggestedModel: "claude:reviewer", authorModel: null, headSha: null, uiFilesTouched: false, stale: false, comparisonConfirmed: true, lane: "standard" }),
      start: async (_project: unknown, session: string) => { reviewed.push(session); return {}; },
    } as never, { settleMs: 0 });
    chat.addTaskSettledListener((project, session) => automation!.notify(project, session));
  };
  const reviewed: string[] = [];
  const notices = () => readdirSync(join(data, TRANSCRIPTS_DIR_NAME)).flatMap((name) => JSON.parse(readFileSync(join(data, TRANSCRIPTS_DIR_NAME, name), "utf8")) as { role: string; text: string; status?: string }[])
    .filter(({ role }) => role === "notice");
  return {
    saved, reviewed,
    /** Switches automation on for the task and lets it act, as the Bridge does. */
    automate: async (settings: AutomationOverrides) => { await chat.setTaskAutomation("shop", made.id, settings); automate(); },
    /** Has automation look at the task once more, and gives it the time to act. */
    look: async () => { automation!.notify("shop", made.id); await new Promise((go) => setTimeout(go, 700)); await rest(); },
    send: async () => chat.sendCommitFailure(target, { at: (await question())!.at }),
    /** The refusals the task was sent as messages of their own. */
    refusals: () => readFileSync(log, "utf8").split("\n").filter((line) => /What the commit said:/.test(line) && !/The commit Meridian makes/.test(line)),
    data, folder: made.folder!, id: made.id, project, target, settled, row, rest, question, until,
    get chat() { return chat; },
    run: () => { chat.startPlan(project, made.id); return rest(); },
    allow: async () => chat.allowChecks(target, (await question())!.checks!.stamp),
    say: async (text: string) => { chat.send(target, text, []); return rest(); },
    open: (gate: string) => writeFileSync(join(gates, gate), ""),
    /** How many times the CLI was sent the step at this place in the plan. */
    sent: (step: number) => readFileSync(log, "utf8").split("\n").filter((line) => line.includes(`[Plan Step ${step}/`)).length,
    subjects: () => git(["log", "--format=%s", "main..HEAD"], made.folder!).split("\n").filter(Boolean),
    notices,
    /** Ends this Bridge, lets `edit` change what it saved about the task, and starts the next one. */
    restart: async (edit?: (saved: Record<string, any>) => void) => {
      await chat.dispose();
      chats.delete(chat);
      const file = JSON.parse(readFileSync(storePath(data), "utf8")) as Record<string, any>;
      edit?.(file[`shop\u0000${made.id}`]);
      writeFileSync(storePath(data), JSON.stringify(file));
      chat = start();
      if (automation) automate();
    },
  };
}

/** Where each step of a row's plan stands. */
export const statuses = (row: { plan?: { steps: { status: string }[] } | undefined }) => row.plan!.steps.map(({ status }) => status);
