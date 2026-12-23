import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { AUTOMATION_DEFAULTS } from "../../../shared/automation-settings.js";
import type { AutomationSettings } from "../../../shared/contracts/automation.js";
import type { ProjectSettings } from "../../../shared/contracts/project-settings.js";
import { ProjectChat } from "./project-chat.js";
import type { ChatSpawnFn } from "./project-chat/cli-drivers.js";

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

function setup(dataDir = tempDir(), repo?: string) {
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
