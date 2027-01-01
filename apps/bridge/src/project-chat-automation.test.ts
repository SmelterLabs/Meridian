import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { AUTOMATION_DEFAULTS } from "../../../shared/automation-settings.js";
import type { AutomationSettings } from "../../../shared/contracts/automation.js";
import type { ProjectSettings } from "../../../shared/contracts/project-settings.js";
import { OVERDUE_CHECKS_RECHECK_MS, ProjectChat } from "./project-chat.js";
import { automationStopKey } from "./project-chat/automation.js";
import type { ChatSpawnFn } from "./project-chat/cli-drivers.js";
import type { GitRunner } from "./sessions/worktree.js";

/** A task's automation settings: its own overrides, the pause, and what the list and status report. */

const fixture = fileURLToPath(new URL("./project-chat/fake-cli.mjs", import.meta.url));
const spawnCli: ChatSpawnFn = (req) =>
  spawn(process.execPath, [fixture, req.provider, req.modelId, req.resumeId ?? ""], { stdio: "pipe", cwd: req.cwd, env: req.env });

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "meridian-task-automation-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function setup(dataDir = tempDir(), repo?: string, extra: { gh?: GitRunner; pendingChecksRecheckMs?: number } = {}) {
  if (!repo) {
    repo = tempDir();
    const git = (args: string[]) => execFileSync("git", args, { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.name", "Test"]);
    git(["config", "user.email", "test@example.com"]);
    writeFileSync(join(repo, "README.md"), "v1\n", "utf8");
    git(["add", "README.md"]);
    git(["commit", "-q", "-m", "initial"]);
  }
  const levels: { global: AutomationSettings; project: ProjectSettings; projectFails: boolean } = {
    global: { ...AUTOMATION_DEFAULTS }, project: {}, projectFails: false,
  };
  const chat = new ProjectChat(dataDir, {
    taskHome: tempDir(), spawnCli, findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
    ...(extra.gh ? { gh: extra.gh } : {}),
    ...(extra.pendingChecksRecheckMs !== undefined ? { pendingChecksRecheckMs: extra.pendingChecksRecheckMs } : {}),
    projectSettings: async () => {
      if (levels.projectFails) throw new Error("registry unavailable");
      return levels.project;
    },
  });
  chat.setAutomationDefaults(() => levels.global);
  const project = { key: "alpha", folder: repo };
  const create = (title: string, draft = false) =>
    chat.createSession(project, { title, model: "claude:claude-sonnet-5-6", ...(draft ? { draft: true, prompt: "Later." } : {}) });
  const row = async (id: string) => (await chat.listSessions("alpha")).find((session) => session.id === id)!;
  const saved = (id: string) =>
    (JSON.parse(readFileSync(join(dataDir, "project-chat.json"), "utf8")) as Record<string, Record<string, unknown>>)[`alpha\u0000${id}`]!;
  return { chat, dataDir, repo, project, levels, create, row, saved };
}

describe("a task's automation settings", () => {
  it("reports everything off, from the install, for a task on an install that saved nothing", async () => {
    const { chat, project, create, row, saved } = setup();
    try {
      const task = await create("Untouched");
      const listed = await row(task.id);
      expect(listed.automation?.values).toEqual(AUTOMATION_DEFAULTS);
      expect(new Set(Object.values(listed.automation!.sources))).toEqual(new Set(["global"]));
      expect(listed.automationPaused).toBeUndefined();
      const status = await chat.projectStatus(project, task.id);
      expect(status.task?.automation).toEqual(listed.automation);
      expect(status.task?.automationPaused).toBeUndefined();
      expect(saved(task.id).automation).toBeUndefined();
      // Project Chat is not a task and carries none of it.
      expect((await row("main")).automation).toBeUndefined();
    } finally {
      await chat.dispose();
    }
  });

  it("resolves the task's override over the project's and the install's, in the list and the status", async () => {
    const { chat, project, levels, create, row } = setup();
    try {
      const task = await create("Layered");
      levels.global = { ...AUTOMATION_DEFAULTS, autoReview: "on", autoMerge: "on" };
      levels.project = { automation: { autoMerge: "off", autoSendFindings: "blockers" } };
      expect((await row(task.id)).automation).toMatchObject({
        values: { autoReview: "on", autoMerge: "off", autoSendFindings: "blockers" },
        sources: { autoReview: "global", autoMerge: "project", autoSendFindings: "project" },
      });

      const answer = await chat.setTaskAutomation("alpha", task.id, { autoMerge: "on", holdUiChanges: "off" });
      expect(answer.overrides).toEqual({ autoMerge: "on", holdUiChanges: "off" });
      expect(answer.automation.values).toMatchObject({ autoMerge: "on", holdUiChanges: "off", autoReview: "on" });
      expect(answer.automation.sources).toMatchObject({ autoMerge: "task", holdUiChanges: "task", autoSendFindings: "project" });
      expect((await row(task.id)).automation).toEqual(answer.automation);
      expect((await chat.projectStatus(project, task.id)).task?.automation).toEqual(answer.automation);

      // A key left out is unchanged; null inherits again; the last override removed leaves no record.
      const partly = await chat.setTaskAutomation("alpha", task.id, { autoMerge: null });
      expect(partly.overrides).toEqual({ holdUiChanges: "off" });
      expect(partly.automation.sources.autoMerge).toBe("project");
      expect((await chat.setTaskAutomation("alpha", task.id, { holdUiChanges: null })).overrides).toEqual({});
    } finally {
      await chat.dispose();
    }
  });

  it("keeps a task's overrides and its pause across a restart, and takes them on a draft", async () => {
    const first = setup();
    const task = await first.create("Kept");
    const draft = await first.create("Not started", true);
    await first.chat.setTaskAutomation("alpha", task.id, { autoReview: "on" });
    await first.chat.setTaskAutomation("alpha", draft.id, { autoMerge: "on" });
    await first.chat.setTaskAutomationPaused("alpha", task.id, { reason: "Review failed twice." });
    expect(first.saved(task.id)).toMatchObject({ automation: { autoReview: "on" }, automationPaused: { reason: "Review failed twice." } });
    await first.chat.dispose();

    const second = setup(first.dataDir, first.repo);
    try {
      const listed = await second.row(task.id);
      expect(listed.automation).toMatchObject({ values: { autoReview: "on" }, sources: { autoReview: "task" } });
      expect(listed.automationPaused?.reason).toBe("Review failed twice.");
      expect((await second.row(draft.id)).automation).toMatchObject({ values: { autoMerge: "on" }, sources: { autoMerge: "task" } });
    } finally {
      await second.chat.dispose();
    }
  });

  it("pauses with a reason and a time, keeps the first reason, and resumes", async () => {
    const { chat, project, create, row, saved } = setup();
    try {
      const task = await create("Paused");
      const before = new Date().toISOString();
      const paused = await chat.setTaskAutomationPaused("alpha", task.id, { reason: "  Usage limit\nreached. " });
      expect(paused.automationPaused?.reason).toBe("Usage limit reached.");
      expect(paused.automationPaused!.at >= before).toBe(true);
      expect((await row(task.id)).automationPaused).toEqual(paused.automationPaused);
      expect((await chat.projectStatus(project, task.id)).task?.automationPaused).toEqual(paused.automationPaused);

      // A second pause does not replace why the task was first stopped.
      expect((await chat.setTaskAutomationPaused("alpha", task.id, { reason: "Something else." })).automationPaused)
        .toEqual(paused.automationPaused);
      // No reason given: the person pressed pause.
      const resumed = await chat.setTaskAutomationPaused("alpha", task.id, null);
      expect(resumed.automationPaused).toBeNull();
      expect(saved(task.id).automationPaused).toBeUndefined();
      expect((await row(task.id)).automationPaused).toBeUndefined();
      expect((await chat.setTaskAutomationPaused("alpha", task.id, {})).automationPaused?.reason).toBe("Paused by you.");
      // The settings are untouched by a pause.
      expect((await row(task.id)).automation?.values).toEqual(AUTOMATION_DEFAULTS);
    } finally {
      await chat.dispose();
    }
  });

  it("refuses a setting it does not know, and anything that is not a task", async () => {
    const { chat, create, saved } = setup();
    try {
      const task = await create("Strict");
      await expect(chat.setTaskAutomation("alpha", task.id, { autoMerge: "yes" })).rejects.toMatchObject({ status: 400 });
      await expect(chat.setTaskAutomation("alpha", task.id, { autoDeploy: "on" })).rejects.toMatchObject({ status: 400 });
      await expect(chat.setTaskAutomation("alpha", task.id, "on")).rejects.toMatchObject({ status: 400 });
      // Only a project can allow a merge without checks.
      await expect(chat.setTaskAutomation("alpha", task.id, { mergeWithoutChecks: "on" })).rejects.toMatchObject({ status: 400 });
      expect(saved(task.id).automation).toBeUndefined();
      await expect(chat.setTaskAutomation("alpha", "main", { autoMerge: "on" })).rejects.toMatchObject({ status: 404 });
      await expect(chat.setTaskAutomationPaused("alpha", "missing", {})).rejects.toMatchObject({ status: 404 });
    } finally {
      await chat.dispose();
    }
  });

  it("reads a row from before the settings, and a damaged one, as nothing turned on", async () => {
    const first = setup();
    const older = await first.create("Older row");
    const damaged = await first.create("Damaged row");
    await first.chat.dispose();
    const path = join(first.dataDir, "project-chat.json");
    const rows = JSON.parse(readFileSync(path, "utf8")) as Record<string, Record<string, unknown>>;
    expect(rows[`alpha\u0000${older.id}`]!.automation).toBeUndefined();
    rows[`alpha\u0000${damaged.id}`]!.automation = { autoMerge: true, autoReview: "ON", holdUiChanges: "never", autoSendFindings: "blockers" };
    rows[`alpha\u0000${damaged.id}`]!.automationPaused = "yes";
    writeFileSync(path, JSON.stringify(rows));

    const second = setup(first.dataDir, first.repo);
    try {
      // The install and the project both say on: the damaged task values still read off, the hold on.
      second.levels.global = { ...AUTOMATION_DEFAULTS, autoMerge: "on", autoReview: "on", holdUiChanges: "off" };
      second.levels.project = { automation: { autoMerge: "on" } };
      expect((await second.row(older.id)).automation).toMatchObject({
        values: { autoMerge: "on", autoReview: "on" }, sources: { autoMerge: "project", autoReview: "global" },
      });
      const listed = await second.row(damaged.id);
      expect(listed.automation).toMatchObject({
        values: { autoMerge: "off", autoReview: "off", holdUiChanges: "on", autoSendFindings: "blockers" },
        sources: { autoMerge: "task", autoReview: "task", holdUiChanges: "task", autoSendFindings: "task" },
      });
      // A pause that cannot be read stays a pause until someone resumes it.
      expect(listed.automationPaused).toBeDefined();
    } finally {
      await second.chat.dispose();
    }
  });

  it("answers with everything off, not the install's values, when the project's settings cannot be read", async () => {
    const { chat, project, levels, create } = setup();
    try {
      const task = await create("Unreadable project");
      levels.global = { ...AUTOMATION_DEFAULTS, autoMerge: "on", autoReview: "on" };
      await chat.setTaskAutomation("alpha", task.id, { autoResolveConflicts: "on" });
      levels.projectFails = true;
      const status = await chat.projectStatus(project, task.id);
      expect(status.task?.automation?.values).toEqual({ ...AUTOMATION_DEFAULTS, autoResolveConflicts: "on" });
    } finally {
      await chat.dispose();
    }
  });
});

describe("a stop automation made for a cause that can be seen to be over", () => {
  const HEAD = "4be1c07d9a3f5e2b6c8d0a1f2e3b4c5d6e7f8a90";
  const checks = { kind: "checks_failed" as const, pr: 7, head: HEAD, failed: ["unit tests"] };
  const stop = (cause: unknown = checks) => ({ reason: "Checks failed on pull request #7: unit tests.", by: "automation" as const, cause });

  it("keeps the cause with the pause across a restart, and keeps the pause without a cause it cannot read", async () => {
    const first = setup();
    const kept = await first.create("Kept");
    const conflict = await first.create("Conflict");
    const names = ["no pull request", "unknown kind", "bad commit", "no failed checks", "a person's"] as const;
    const damaged = await Promise.all(names.map((name) => first.create(name)));
    const paused = await first.chat.setTaskAutomationPaused("alpha", kept.id, stop());
    expect(paused.automationPaused).toMatchObject({ by: "automation", cause: checks });
    expect((await first.row(kept.id)).automationPaused).toEqual(paused.automationPaused);
    expect(first.saved(kept.id).automationPaused).toEqual(paused.automationPaused);
    await first.chat.setTaskAutomationPaused("alpha", conflict.id, stop({ kind: "conflict", pr: 9, head: HEAD, failed: ["ignored"] }));
    // A cause is only ever saved with a stop automation made, and only one it can read whole.
    expect((await first.chat.setTaskAutomationPaused("alpha", damaged[4]!.id, { reason: "Paused by you.", cause: checks })).automationPaused?.cause).toBeUndefined();
    expect((await first.chat.setTaskAutomationPaused("alpha", damaged[0]!.id, stop({ ...checks, pr: 0 }))).automationPaused).toMatchObject({ by: "automation" });
    expect(first.saved(damaged[0]!.id).automationPaused).not.toHaveProperty("cause");
    await first.chat.dispose();

    const path = join(first.dataDir, "project-chat.json");
    const rows = JSON.parse(readFileSync(path, "utf8")) as Record<string, Record<string, unknown>>;
    const at = new Date().toISOString();
    const write = (id: string, pause: object) => { rows[`alpha\u0000${id}`]!.automationPaused = { reason: "Checks failed on pull request #7: unit tests.", at, ...pause }; };
    write(damaged[0]!.id, { by: "automation", cause: { ...checks, pr: "7" } });
    write(damaged[1]!.id, { by: "automation", cause: { ...checks, kind: "checks_timed_out" } });
    write(damaged[2]!.id, { by: "automation", cause: { ...checks, head: "main" } });
    write(damaged[3]!.id, { by: "automation", cause: { ...checks, failed: [] } });
    write(damaged[4]!.id, { cause: checks });
    writeFileSync(path, JSON.stringify(rows));

    const second = setup(first.dataDir, first.repo);
    try {
      expect((await second.row(kept.id)).automationPaused).toEqual(paused.automationPaused);
      expect((await second.row(conflict.id)).automationPaused?.cause).toEqual({ kind: "conflict", pr: 9, head: HEAD });
      for (const [index, task] of damaged.entries()) {
        const listed = (await second.row(task.id)).automationPaused;
        expect(listed, names[index]).toMatchObject({ reason: "Checks failed on pull request #7: unit tests.", at });
        expect(listed?.cause, names[index]).toBeUndefined();
      }
    } finally {
      await second.chat.dispose();
    }
  });

  it("keeps the commit a turn left the copy on across a restart, and drops one it cannot read", async () => {
    const first = setup();
    const kept = await first.create("Kept");
    const damaged = await first.create("Damaged");
    await first.chat.dispose();
    const path = join(first.dataDir, "project-chat.json");
    const rows = JSON.parse(readFileSync(path, "utf8")) as Record<string, Record<string, unknown>>;
    const at = new Date().toISOString();
    rows[`alpha\u0000${kept.id}`]!.lastTurn = { outcome: "finished", at, commit: HEAD };
    rows[`alpha\u0000${damaged.id}`]!.lastTurn = { outcome: "finished", at, commit: "main" };
    writeFileSync(path, JSON.stringify(rows));

    const second = setup(first.dataDir, first.repo);
    try {
      expect(second.chat.automationTask("alpha", kept.id)?.lastTurn).toEqual({ outcome: "finished", at, commit: HEAD });
      // The turn is still on record; only what named no commit is gone, so it can end no stop.
      expect(second.chat.automationTask("alpha", damaged.id)?.lastTurn).toEqual({ outcome: "finished", at });
    } finally {
      await second.chat.dispose();
    }
  });

  it("gives way to a person's pause, which replaces it; any other pause keeps its first reason", async () => {
    const { chat, create, row, levels } = setup();
    try {
      const lifts = await create("Lifts itself");
      await chat.setTaskAutomationPaused("alpha", lifts.id, stop());
      // Automation stopping a second time changes nothing.
      expect((await chat.setTaskAutomationPaused("alpha", lifts.id, { reason: "The review failed twice.", by: "automation" })).automationPaused?.cause).toEqual(checks);
      const theirs = await chat.setTaskAutomationPaused("alpha", lifts.id, {});
      expect(theirs.automationPaused?.reason).toBe("Paused by you.");
      expect(theirs.automationPaused).not.toHaveProperty("by");
      expect(theirs.automationPaused).not.toHaveProperty("cause");

      // A stop with no cause, as every stop was before causes were saved, is still the first reason kept.
      const plain = await create("Stays");
      const first = await chat.setTaskAutomationPaused("alpha", plain.id, { reason: "Checks failed on pull request #7: unit tests.", by: "automation" });
      expect((await chat.setTaskAutomationPaused("alpha", plain.id, {})).automationPaused).toEqual(first.automationPaused);
      await chat.pauseAutomationForPerson("alpha", plain.id, "You stopped the task.");
      expect((await row(plain.id)).automationPaused).toEqual(first.automationPaused);

      // Stop takes a stop that lifts itself over, whatever the settings are by then.
      levels.global = { ...AUTOMATION_DEFAULTS, autoMerge: "on" };
      const stopped = await create("Stop");
      await chat.setTaskAutomationPaused("alpha", stopped.id, stop({ kind: "conflict", pr: 7, head: HEAD }));
      await chat.pauseAutomationForPerson("alpha", stopped.id, "You stopped the task.");
      expect((await row(stopped.id)).automationPaused).toMatchObject({ reason: "You stopped the task." });
      expect((await row(stopped.id)).automationPaused).not.toHaveProperty("by");
    } finally {
      await chat.dispose();
    }
  });

  it("is lifted only as the very pause that was read, and says so once", async () => {
    const { chat, create, row, saved } = setup();
    try {
      const heard: string[] = [];
      chat.addTaskSettledListener((_project, session) => heard.push(session));
      const task = await create("Lifted");
      const read = (await chat.setTaskAutomationPaused("alpha", task.id, stop())).automationPaused!;
      // A stop made at another time, or for another cause, is not the one that was read.
      expect(chat.liftAutomaticStop("alpha", task.id, { ...read, at: new Date(0).toISOString() }, "Lifted.")).toBe(false);
      expect(chat.liftAutomaticStop("alpha", task.id, { ...read, cause: { ...checks, pr: 8 } }, "Lifted.")).toBe(false);
      expect((await row(task.id)).automationPaused).toEqual(read);
      // A person paused it while the answer was on its way: theirs stays.
      await chat.setTaskAutomationPaused("alpha", task.id, { reason: "You stopped the task." });
      expect(chat.liftAutomaticStop("alpha", task.id, read, "Lifted.")).toBe(false);
      expect((await row(task.id)).automationPaused?.reason).toBe("You stopped the task.");
      // They resumed it: there is nothing to lift, and a stop with no cause is never lifted.
      await chat.setTaskAutomationPaused("alpha", task.id, null);
      expect(chat.liftAutomaticStop("alpha", task.id, read, "Lifted.")).toBe(false);
      const plain = (await chat.setTaskAutomationPaused("alpha", task.id, { reason: "The review failed twice.", by: "automation" })).automationPaused!;
      expect(chat.liftAutomaticStop("alpha", task.id, plain, "Lifted.")).toBe(false);
      await chat.setTaskAutomationPaused("alpha", task.id, null);

      const again = (await chat.setTaskAutomationPaused("alpha", task.id, stop())).automationPaused!;
      heard.length = 0;
      // The pull request was read again by the sweep: only a task with such a stop is looked at for it.
      const other = await create("No stop");
      chat.pullRequestReadAgain("alpha", other.id);
      chat.pullRequestReadAgain("alpha", task.id);
      expect(heard).toEqual([task.id]);
      expect(chat.liftAutomaticStop("alpha", task.id, again, "Automation resumed for this task: lifted.")).toBe(true);
      expect((await row(task.id)).automationPaused).toBeUndefined();
      expect(saved(task.id).automationPaused).toBeUndefined();
      expect(chat.liftAutomaticStop("alpha", task.id, again, "Automation resumed for this task: lifted.")).toBe(false);
    } finally {
      await chat.dispose();
    }
  });

  it("persists checks_timeout causes, restarts the wait clock while keeping rerun history on Resume, and releases timeout stop keys", async () => {
    const first = setup();
    const task = await first.create("Timeout resume");
    const timeoutReason = "The checks of pull request #7 had not finished after 30 minutes.";
    const timeoutKey = automationStopKey(HEAD, timeoutReason);
    const otherStopKey = automationStopKey(HEAD, "The review failed twice.");
    const mergeKey = `merge:${HEAD}`;
    const t0 = new Date("2026-12-01T12:00:00.000Z");
    expect(first.chat.automationWaitSince("alpha", task.id, HEAD, t0)).toBe(t0.toISOString());
    expect(first.chat.claimAutomationAction("alpha", task.id, timeoutKey)).toBe(true);
    expect(first.chat.claimAutomationAction("alpha", task.id, otherStopKey)).toBe(true);
    expect(first.chat.claimAutomationAction("alpha", task.id, mergeKey)).toBe(true);
    const paused = await first.chat.setTaskAutomationPaused("alpha", task.id, {
      reason: timeoutReason,
      by: "automation",
      cause: { kind: "checks_timeout", pr: 7, head: HEAD },
    });
    expect(paused.automationPaused).toMatchObject({
      by: "automation",
      reason: timeoutReason,
      cause: { kind: "checks_timeout", pr: 7, head: HEAD },
    });
    await first.chat.dispose();

    // Survives restart, and add a rerun record to verify Resume preserves rerun history while resetting `since`.
    const path = join(first.dataDir, "project-chat.json");
    const rows = JSON.parse(readFileSync(path, "utf8")) as Record<string, Record<string, unknown>>;
    const rerun = { at: "2026-12-01T12:05:00.000Z", runs: 1, checks: ["unit tests"] };
    rows[`alpha\u0000${task.id}`]!.automationWait = { head: HEAD, since: t0.toISOString(), rerun };
    writeFileSync(path, JSON.stringify(rows));

    const second = setup(first.dataDir, first.repo);
    try {
      expect((await second.row(task.id)).automationPaused).toEqual(paused.automationPaused);
      // Human resume clears the pause, releases only the timeout stopKey, and resets the wait clock while keeping rerun.
      await second.chat.setTaskAutomationPaused("alpha", task.id, null);
      const after = second.chat.automationTask("alpha", task.id)!;
      expect(after.paused).toBeUndefined();
      expect(after.acted).not.toContain(timeoutKey);
      expect(after.acted).toContain(otherStopKey);
      expect(after.acted).toContain(mergeKey);
      expect(after.wait?.rerun).toEqual(rerun);
      // Next automationWaitSince uses its own clock (e.g. a later test clock) and still preserves rerun!
      const tResume = new Date("2026-12-01T12:35:00.000Z");
      expect(second.chat.automationWaitSince("alpha", task.id, HEAD, tResume)).toBe(tResume.toISOString());
      expect(second.chat.automationTask("alpha", task.id)?.wait).toEqual({
        head: HEAD,
        since: tResume.toISOString(),
        rerun,
      });
      // When there is no rerun history, Resume removes automationWait cleanly so the next wait starts fresh.
      const plain = await second.create("Plain timeout");
      expect(second.chat.automationWaitSince("alpha", plain.id, HEAD, t0)).toBe(t0.toISOString());
      await second.chat.setTaskAutomationPaused("alpha", plain.id, {
        reason: timeoutReason,
        by: "automation",
        cause: { kind: "checks_timeout", pr: 7, head: HEAD },
      });
      await second.chat.setTaskAutomationPaused("alpha", plain.id, null);
      expect(second.chat.automationTask("alpha", plain.id)?.wait).toBeUndefined();
      expect(second.chat.automationWaitSince("alpha", plain.id, HEAD, tResume)).toBe(tResume.toISOString());
    } finally {
      await second.chat.dispose();
    }
  });

  it("lets a stop for want of an account be made again after it was ended, so a second lost reply is not silent", async () => {
    const { chat, create } = setup();
    try {
      const task = await create("No account");
      const reason = "No account is left for this request. Work reached its usage limit. Fix one in Settings → Accounts, or change the model.";
      const key = automationStopKey(HEAD, reason);
      expect(chat.claimAutomationAction("alpha", task.id, key)).toBe(true);
      await chat.setTaskAutomationPaused("alpha", task.id, { reason, by: "automation" });
      await chat.setTaskAutomationPaused("alpha", task.id, null);
      expect(chat.automationTask("alpha", task.id)!.acted).not.toContain(key);
      expect(chat.claimAutomationAction("alpha", task.id, key)).toBe(true);
    } finally {
      await chat.dispose();
    }
  });

  it("wakes unpaused automated or check-waiting tasks on pullRequestReadAgain without waking idle or human-paused ones", async () => {
    const { chat, levels, create } = setup();
    try {
      const heard: string[] = [];
      chat.addTaskSettledListener((_project, session) => heard.push(session));
      const idle = await create("Idle");
      const waiting = await create("Waiting");
      const automated = await create("Automated");
      const humanPaused = await create("Human paused");
      chat.automationWaitSince("alpha", waiting.id, HEAD, new Date("2026-12-01T12:00:00.000Z"));
      await chat.setTaskAutomation("alpha", automated.id, { autoMerge: "on" });
      await chat.setTaskAutomation("alpha", humanPaused.id, { autoMerge: "on" });
      await chat.setTaskAutomationPaused("alpha", humanPaused.id, { reason: "Paused by you." });
      heard.length = 0;

      chat.pullRequestReadAgain("alpha", idle.id);
      chat.pullRequestReadAgain("alpha", waiting.id);
      chat.pullRequestReadAgain("alpha", automated.id);
      chat.pullRequestReadAgain("alpha", humanPaused.id);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(heard).toEqual([waiting.id, automated.id]);

      // Inherited global automation also wakes an unpaused task on pullRequestReadAgain.
      heard.length = 0;
      levels.global = { ...AUTOMATION_DEFAULTS, autoMerge: "on" };
      chat.pullRequestReadAgain("alpha", idle.id);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(heard).toEqual([idle.id]);
    } finally {
      await chat.dispose();
    }
  });

  it("throttles task-list re-reads of a checks_timeout pause to the overdue interval and stops once checks finish as failed", async () => {
    const first = setup();
    const pendingTask = await first.create("Still pending");
    const failedTask = await first.create("Finished failed");
    const pause = {
      reason: "The checks of pull request #7 had not finished after 30 minutes.",
      by: "automation" as const,
      cause: { kind: "checks_timeout" as const, pr: 7, head: HEAD },
    };
    await first.chat.setTaskAutomationPaused("alpha", pendingTask.id, pause);
    await first.chat.setTaskAutomationPaused("alpha", failedTask.id, { ...pause, cause: { kind: "checks_timeout" as const, pr: 8, head: HEAD } });
    await first.chat.dispose();

    const storePath = join(first.dataDir, "project-chat.json");
    const rows = JSON.parse(readFileSync(storePath, "utf8")) as Record<string, Record<string, unknown>>;
    rows[`alpha\u0000${pendingTask.id}`]!.pr = {
      number: 7, url: "https://github.com/o/r/pull/7", state: "open", base: "main", headSha: HEAD,
    };
    rows[`alpha\u0000${failedTask.id}`]!.pr = {
      number: 8, url: "https://github.com/o/r/pull/8", state: "open", base: "main", headSha: HEAD,
      checks: { state: "failed", headSha: HEAD, failed: ["unit tests"] },
    };
    writeFileSync(storePath, JSON.stringify(rows));

    const viewed: number[] = [];
    const gh: GitRunner = async (args) => {
      if (args[0] === "pr" && args[1] === "view") {
        const prNum = Number(args[2]?.split("/").pop());
        viewed.push(prNum);
        return {
          code: 0,
          stdout: JSON.stringify({
            number: prNum, url: args[2], state: "OPEN", baseRefName: "main", mergeable: "MERGEABLE", headRefOid: HEAD,
            statusCheckRollup: [{ __typename: "CheckRun", name: "tests", status: "IN_PROGRESS", conclusion: null }],
          }),
          stderr: "",
        };
      }
      return { code: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
    };

    // pendingChecksRecheckMs is 1 ms, while OVERDUE_CHECKS_RECHECK_MS is 10 minutes: a standing checks_timeout
    // pause must use the 10-minute overdue interval rather than polling every minute, and a failed one never polls.
    const second = setup(first.dataDir, first.repo, { gh, pendingChecksRecheckMs: 1 });
    try {
      await second.chat.listSessions("alpha");
      await new Promise((resolve) => setTimeout(resolve, 40));
      // Only PR #7 (undefined/pending checks) was read once; PR #8 (saved failed checks) was not polled at all.
      expect(viewed).toEqual([7]);
      expect(OVERDUE_CHECKS_RECHECK_MS).toBeGreaterThan(1000);
      // A subsequent list poll past pendingChecksRecheckMs (1 ms) must NOT re-read PR #7 because it is throttled
      // to OVERDUE_CHECKS_RECHECK_MS.
      await new Promise((resolve) => setTimeout(resolve, 25));
      await second.chat.listSessions("alpha");
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(viewed).toEqual([7]);
    } finally {
      await second.chat.dispose();
    }
  });
});
