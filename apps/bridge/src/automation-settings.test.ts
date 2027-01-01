import { describe, expect, it } from "vitest";
import {
  AUTO_SEND_FINDINGS_FIRST_CHOICE,
  AUTOMATION_DEFAULTS,
  AUTOMATION_KEYS,
  anyAutomationOn,
  automationInputError,
  isAutomationValue,
  leavesMergeHereOnly,
  readAutomationPause,
  readAutomationPauseCause,
  readGlobalAutomation,
  readStoredAutomation,
  resolveAutomation,
} from "../../../shared/automation-settings.js";

const allGlobal = Object.fromEntries(AUTOMATION_KEYS.map((key) => [key, "global"]));

describe("automation settings: defaults", () => {
  it("automates nothing and holds both kinds of merge when nothing is saved", () => {
    expect(AUTOMATION_DEFAULTS).toEqual({
      autoReview: "off", autoSendFindings: "off", autoResolveConflicts: "off", autoMerge: "off", autoStartDrafts: "off",
      holdUiChanges: "on", holdDeepLane: "on", mergeWithoutChecks: "off",
    });
    expect(resolveAutomation({})).toEqual({ values: AUTOMATION_DEFAULTS, sources: allGlobal });
    expect(resolveAutomation({ global: undefined, project: null, task: {} }).values).toEqual(AUTOMATION_DEFAULTS);
  });

  it("starts no waiting draft unless that is saved as on, and keeps it apart from what acts on a task", () => {
    expect(resolveAutomation({ global: { autoStartDrafts: "yes" } }).values.autoStartDrafts).toBe("off");
    expect(resolveAutomation({ global: { autoStartDrafts: "on" }, project: { autoStartDrafts: 1 } }))
      .toMatchObject({ values: { autoStartDrafts: "off" }, sources: { autoStartDrafts: "project" } });
    const on = resolveAutomation({ project: { autoStartDrafts: "on" } }).values;
    expect(on.autoStartDrafts).toBe("on");
    expect(anyAutomationOn(on)).toBe(false);
  });

  it("offers blockers and warnings first, without making it the default", () => {
    expect(AUTO_SEND_FINDINGS_FIRST_CHOICE).toBe("blockers_and_warnings");
    expect(AUTOMATION_DEFAULTS.autoSendFindings).toBe("off");
  });
});

describe("automation settings: task, then project, then install", () => {
  const global = { ...AUTOMATION_DEFAULTS, autoReview: "on", autoMerge: "on" };

  it("keeps what the task would follow beside each choice of its own, and says when that choice alone leaves the merge to the person", () => {
    const project = { holdUiChanges: "off", autoReview: "off" };
    const resolved = resolveAutomation({ global, project, task: { holdUiChanges: "on", holdDeepLane: "on", autoMerge: "off", autoReview: "on" } });
    expect(resolved.inherited).toEqual({ holdUiChanges: "off", holdDeepLane: "on", autoMerge: "on", autoReview: "off" });
    expect(resolveAutomation({ global, project })).not.toHaveProperty("inherited");
    expect(leavesMergeHereOnly(resolved, "holdUiChanges")).toBe(true);
    expect(leavesMergeHereOnly(resolved, "autoMerge")).toBe(true);
    // The general settings hold the Deep lane too.
    expect(leavesMergeHereOnly(resolved, "holdDeepLane")).toBe(false);
    // The task's own choice that holds nothing, and a project's choice, are not the task's doing.
    expect(leavesMergeHereOnly(resolveAutomation({ global, task: { holdUiChanges: "off" } }), "holdUiChanges")).toBe(false);
    expect(leavesMergeHereOnly(resolveAutomation({ global, project: { autoMerge: "off" } }), "autoMerge")).toBe(false);
  });

  it("takes the install's value when neither the project nor the task says", () => {
    const resolved = resolveAutomation({ global });
    expect(resolved.values).toMatchObject({ autoReview: "on", autoMerge: "on", autoSendFindings: "off" });
    expect(resolved.sources).toEqual(allGlobal);
  });

  it("lets a project override one setting and inherit the rest", () => {
    const resolved = resolveAutomation({ global, project: { autoMerge: "off", autoSendFindings: "blockers" } });
    expect(resolved.values).toMatchObject({ autoReview: "on", autoMerge: "off", autoSendFindings: "blockers" });
    expect(resolved.sources).toMatchObject({ autoReview: "global", autoMerge: "project", autoSendFindings: "project" });
  });

  it("lets a task override its project in either direction", () => {
    const resolved = resolveAutomation({
      global,
      project: { autoMerge: "off", autoSendFindings: "blockers", holdUiChanges: "off" },
      task: { autoMerge: "on", autoReview: "off", holdUiChanges: "on" },
    });
    expect(resolved.values).toEqual({
      autoReview: "off", autoSendFindings: "blockers", autoResolveConflicts: "off", autoMerge: "on", autoStartDrafts: "off",
      holdUiChanges: "on", holdDeepLane: "on", mergeWithoutChecks: "off",
    });
    expect(resolved.sources).toEqual({
      autoReview: "task", autoSendFindings: "project", autoResolveConflicts: "global", autoMerge: "task", autoStartDrafts: "global",
      holdUiChanges: "task", holdDeepLane: "global", mergeWithoutChecks: "global",
    });
  });
});

describe("automation settings: a merge without checks is allowed by a project and nowhere else", () => {
  it("takes it from the project, whatever the install or the task says", () => {
    expect(resolveAutomation({ project: { mergeWithoutChecks: "on" } }))
      .toMatchObject({ values: { mergeWithoutChecks: "on" }, sources: { mergeWithoutChecks: "project" } });
    expect(resolveAutomation({ global: { mergeWithoutChecks: "on" }, task: { mergeWithoutChecks: "on" } }))
      .toMatchObject({ values: { mergeWithoutChecks: "off" }, sources: { mergeWithoutChecks: "global" } });
    expect(resolveAutomation({ project: { mergeWithoutChecks: "yes" } }).values.mergeWithoutChecks).toBe("off");
    expect(readGlobalAutomation({ mergeWithoutChecks: "on", autoMerge: "on" })).toMatchObject({ mergeWithoutChecks: "off", autoMerge: "on" });
  });

  it("is refused anywhere but on a project, and its default is let through with the install's whole object", () => {
    expect(automationInputError({ mergeWithoutChecks: "on" })).toBe("“Merge when no checks run” can only be turned on for a project.");
    expect(automationInputError({ mergeWithoutChecks: "on" }, { allowNull: true })).toContain("only be turned on for a project");
    expect(automationInputError({ mergeWithoutChecks: "on" }, { project: true })).toBeNull();
    expect(automationInputError({ ...AUTOMATION_DEFAULTS })).toBeNull();
  });

  it("makes nothing automatic by itself", () => {
    expect(anyAutomationOn(resolveAutomation({ project: { mergeWithoutChecks: "on" } }).values)).toBe(false);
  });
});

describe("automation settings: a value that cannot be read is never on", () => {
  it("reads a damaged action as off and a damaged hold as on, at the level it was saved", () => {
    expect(readStoredAutomation({ autoReview: true, autoMerge: "yes", autoSendFindings: "all", holdUiChanges: false, holdDeepLane: 0 }))
      .toEqual({ autoReview: "off", autoMerge: "off", autoSendFindings: "off", holdUiChanges: "on", holdDeepLane: "on" });
    // Absent and null inherit; an unknown key is dropped.
    expect(readStoredAutomation({ autoReview: null, autoDeploy: "on" })).toEqual({});
    expect(readStoredAutomation(undefined)).toEqual({});
  });

  it("does not let a damaged task or project value inherit on from above", () => {
    const global = { ...AUTOMATION_DEFAULTS, autoMerge: "on", autoReview: "on", holdUiChanges: "off" };
    const task = resolveAutomation({ global, task: { autoMerge: 1, holdUiChanges: "nope" } });
    expect(task.values).toMatchObject({ autoMerge: "off", autoReview: "on", holdUiChanges: "on" });
    expect(task.sources).toMatchObject({ autoMerge: "task", holdUiChanges: "task", autoReview: "global" });
    const project = resolveAutomation({ global, project: { autoReview: [] } });
    expect(project.values.autoReview).toBe("off");
    expect(project.sources.autoReview).toBe("project");
  });

  it("turns everything off for a level whose whole record is damaged", () => {
    const global = { ...AUTOMATION_DEFAULTS, autoMerge: "on", autoReview: "on", holdDeepLane: "off" };
    for (const damaged of ["on", 7, ["autoMerge"], true]) {
      expect(resolveAutomation({ global, task: damaged }).values).toEqual(AUTOMATION_DEFAULTS);
      expect(resolveAutomation({ global, project: damaged }).values).toEqual(AUTOMATION_DEFAULTS);
      expect(readGlobalAutomation(damaged)).toEqual(AUTOMATION_DEFAULTS);
    }
    expect(resolveAutomation({ global: { autoMerge: "ON", autoReview: "on" } }).values).toMatchObject({ autoMerge: "off", autoReview: "on" });
  });
});

describe("automation settings: what a client may send", () => {
  it("accepts known values, and null only where inheriting is possible", () => {
    expect(automationInputError({ autoSendFindings: "blockers_and_warnings", holdDeepLane: "off" })).toBeNull();
    expect(automationInputError({})).toBeNull();
    expect(automationInputError({ autoMerge: null }, { allowNull: true })).toBeNull();
    expect(automationInputError({ autoMerge: null })).toContain("autoMerge must be one of");
  });

  it("refuses an unknown key, a wrong type and a value that is not a choice", () => {
    expect(automationInputError({ autoDeploy: "on" })).toContain("Unknown automation setting");
    expect(automationInputError({ autoReview: true })).toContain("autoReview must be one of: off, on.");
    expect(automationInputError({ autoSendFindings: "nits" })).toContain("blockers_and_warnings");
    for (const raw of [null, undefined, "on", ["on"], 3]) expect(automationInputError(raw)).toContain("must be an object");
    // A name every object has is still not a setting, with a value or with null.
    for (const name of ["toString", "constructor", "hasOwnProperty", "__proto__", "valueOf"]) {
      const raw = JSON.parse(`{"${name}": "on"}`);
      expect(automationInputError(raw), name).toContain("Unknown automation setting");
      expect(automationInputError(JSON.parse(`{"${name}": null}`), { allowNull: true }), name).toContain("Unknown automation setting");
      expect(isAutomationValue(name, "on"), name).toBe(false);
    }
    expect(readStoredAutomation(JSON.parse(`{"toString": "on", "constructor": "on", "autoReview": "on"}`))).toEqual({ autoReview: "on" });
  });
});

describe("automation settings: a saved pause", () => {
  it("keeps a reason and a time, on one line", () => {
    expect(readAutomationPause({ reason: "Review failed\ntwice.", at: "2026-12-01T10:00:00.000Z" }))
      .toEqual({ reason: "Review failed twice.", at: "2026-12-01T10:00:00.000Z" });
    expect(readAutomationPause({ reason: "", at: "2026-12-01T10:00:00.000Z" })?.reason).toBe("Paused.");
    expect(readAutomationPause({ reason: "x".repeat(500), at: "2026-12-01T10:00:00.000Z" })?.reason).toHaveLength(200);
  });

  it("reads nothing from a record with no usable time", () => {
    for (const raw of [undefined, null, true, "paused", { reason: "x" }, { reason: "x", at: "soon" }]) {
      expect(readAutomationPause(raw)).toBeUndefined();
    }
  });

  it("reads checks_timeout causes strictly and keeps them only on automation stops", () => {
    const head = "4be1c07d9a3f5e2b6c8d0a1f2e3b4c5d6e7f8a90";
    expect(readAutomationPauseCause({ kind: "checks_timeout", pr: 12, head, extra: "ignored" }))
      .toEqual({ kind: "checks_timeout", pr: 12, head });
    expect(readAutomationPauseCause({ kind: "no_checks", pr: 12, head })).toEqual({ kind: "no_checks", pr: 12, head });
    expect(readAutomationPauseCause({ kind: "checks_timeout", pr: 0, head })).toBeUndefined();
    expect(readAutomationPauseCause({ kind: "checks_timeout", pr: 12, head: "not-a-sha" })).toBeUndefined();
    expect(readAutomationPause({
      reason: "The checks of pull request #12 had not finished after 30 minutes.",
      at: "2026-12-01T10:00:00.000Z",
      by: "automation",
      cause: { kind: "checks_timeout", pr: 12, head },
    })).toEqual({
      reason: "The checks of pull request #12 had not finished after 30 minutes.",
      at: "2026-12-01T10:00:00.000Z",
      by: "automation",
      cause: { kind: "checks_timeout", pr: 12, head },
    });
    // A person's pause never carries a liftable cause.
    expect(readAutomationPause({
      reason: "Paused by you.",
      at: "2026-12-01T10:00:00.000Z",
      cause: { kind: "checks_timeout", pr: 12, head },
    })).toEqual({ reason: "Paused by you.", at: "2026-12-01T10:00:00.000Z" });
  });
});
