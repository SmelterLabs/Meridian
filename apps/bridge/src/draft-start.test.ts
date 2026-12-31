import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AUTOMATION_DEFAULTS } from "../../../shared/automation-settings.js";
import type { ProjectChatDraftStart } from "../../../shared/contracts/project-chat.js";
import { draftHasChoice, draftHold, draftsAfter, draftStart, titleHoldsDraft, type DraftStartRow } from "../../../shared/draft-start.js";
import { DRAFT_READY } from "../../../shared/task-preview.js";
import { draftStartSummary, readDraftStart, refreshDraftWaits } from "./project-chat/draft-dependencies.js";
import { ProjectChatStore, type PersistedSessionMeta } from "./project-chat/store.js";

/** Which waiting drafts may start by themselves, what each says, and what is kept of it on disk. */

describe("the title that holds a draft", () => {
  it("is one with the word release or deploy, in the forms people write", () => {
    for (const title of ["Release v1.2", "Cut the 2.0 release", "Shop 4/4: deploy", "Redeploy the server", "pre-release checks", "Deployment", "RELEASING", "v2_release"]) {
      expect(titleHoldsDraft(title), title).toBe(true);
    }
    for (const title of ["Lease agreements", "Employ the new parser", "Unreleased work", "", undefined]) expect(titleHoldsDraft(title), title).toBe(false);
  });

  it("gives way to what the person chose, both ways", () => {
    expect(draftHold({ title: "Release v1.2" })).toEqual({ hold: true, holdBy: "title" });
    expect(draftHold({ title: "Release v1.2", draftHold: false })).toEqual({ hold: false, holdBy: "choice" });
    expect(draftHold({ title: "Next", draftHold: true })).toEqual({ hold: true, holdBy: "choice" });
  });
});

describe("what a waiting draft says", () => {
  const says = (start: Partial<ProjectChatDraftStart> = {}, row: Partial<DraftStartRow> & { setting?: "on" | "off" } = {}) => {
    const { setting = "on", ...rest } = row;
    return draftStart({
      draft: true, draftDependency: "Waiting for 1/2 to merge",
      draftStart: { able: true, hold: false, holdBy: "title", state: "waiting", ...start },
      automation: { values: { ...AUTOMATION_DEFAULTS, autoStartDrafts: setting }, sources: {} as never }, ...rest,
    });
  };

  const [one, two] = [{ title: "Shop 1/3: Add the basket", session: "one", merged: false }, { title: "Shop 2/3: Take a payment", session: "two", merged: false }];
  const step = { title: "Shop 3/3: Send a receipt" };
  const at = "2026-12-01T10:00:00.000Z";

  it("names what a draft that starts by itself starts after, as short as a row needs it", () => {
    expect(says({ after: [one] }, step)).toEqual({ who: "meridian", label: "Starts after 1/3 merges", says: "It waits for “Shop 1/3: Add the basket” to merge. Then it starts by itself." });
    expect(says({ after: [one, two] }, step)).toEqual({
      who: "meridian", label: "Starts after 2 tasks merge",
      says: "It waits for “Shop 1/3: Add the basket” and “Shop 2/3: Take a payment” to merge. Then it starts by itself.",
    });
    // Only what has not merged yet is still in the way.
    expect(says({ after: [{ ...one, merged: true }, two] }, step)!.label).toBe("Starts after 2/3 merges");
    // The step number of other work would say nothing here, and a long title is cut for the row only.
    expect(says({ after: [one] }, { title: "Tidy up" })!.label).toBe("Starts after Shop 1/3: Add the basket merges");
    const long = says({ after: [{ title: "Rewrite the importer so that it reads every format", merged: false }] }, step)!;
    expect(long.label).toBe("Starts after Rewrite the importer so tha… merges");
    expect(long.says).toContain("“Rewrite the importer so that it reads every format”");
    expect(says({ state: "starting", after: [{ ...one, merged: true }] }, step))
      .toEqual({ who: "meridian", label: "Starting", says: "“Shop 1/3: Add the basket” merged. Meridian is starting this draft." });
  });

  it("says that a draft waits for the person, and why", () => {
    const label = "Waiting for 1/3, then for you";
    const waits = "It waits for “Shop 1/3: Add the basket” to merge. Then you start it: ";
    const after = [one];
    expect(says({ after, hold: true, holdBy: "choice" }, step)).toEqual({ who: "person", label, says: `${waits}it is held for you.` });
    expect(says({ after, hold: true, holdBy: "title" }, step)).toEqual({ who: "person", label, says: `${waits}its title says release or deploy, so it is held for you.` });
    expect(says({ after }, { ...step, setting: "off" })).toEqual({ who: "person", label, says: `${waits}“Start waiting drafts automatically” is off.` });
    expect(says({ after }, { ...step, automationPaused: { reason: "Paused.", at } })).toEqual({ who: "person", label, says: `${waits}its automation is paused.` });
    expect(says({ after, able: false }, step)).toEqual({ who: "person", label, says: `${waits}only a draft that was filed to wait for other tasks starts by itself.` });
    expect(says({ after: [one, two], hold: true }, step)!.label).toBe("Waiting for 2 tasks, then for you");
  });

  it("says what only a person can settle in its own words", () => {
    expect(says({ after: [one], able: false, check: true }, { ...step, draftDependency: "Waiting for 1/3 to merge · Check: Look at the server" })).toEqual({
      who: "person", label: "You start it · Waiting for 1/3 to merge · Check: Look at the server",
      says: "Waiting for 1/3 to merge · Check: Look at the server. Meridian cannot confirm that by itself, so you start it.",
    });
  });

  it("is the same few words for every draft that is ready, with the reason it is the person's", () => {
    const after = [{ ...one, merged: true }];
    const ready = [
      says({ state: "ready", after }, step), says({ state: "ready", after, able: false }, step),
      ...(["off", "held", "paused", "edited"] as const).map((why) => says({ state: "ready", after, stayed: { why, at } }, step)),
      // Everything merged while it was held: it is about to be left to the person, and says so already.
      says({ state: "starting", after, hold: true }, step),
    ];
    for (const answer of ready) expect(answer).toMatchObject({ who: "person", label: "Ready, waiting for you", says: expect.stringMatching(/^“Shop 1\/3: Add the basket” merged\. .+\.$/) });
    expect(new Set(ready.slice(0, 6).map((answer) => answer!.says)).size).toBe(6);
    expect(ready[6]!.says).toBe(ready[3]!.says);
    expect(says({ state: "ready", after, stayed: { why: "failed", at, reason: "No account is left." } }, step))
      .toEqual({ who: "person", label: "Could not start", says: "No account is left." });
  });

  it("offers the choice only while it still decides something", () => {
    const row = (start: Partial<ProjectChatDraftStart>) => ({ draft: true, draftStart: { able: true, hold: false, holdBy: "title" as const, state: "waiting" as const, ...start } });
    expect(draftHasChoice(row({}))).toBe(true);
    expect(draftHasChoice(row({ hold: true }))).toBe(true);
    for (const start of [{ able: false }, { state: "ready" }, { state: "starting" }] as const) expect(draftHasChoice(row(start))).toBe(false);
    expect(draftHasChoice({ draft: true })).toBe(false);
  });

  it("is what a task shows of the drafts that wait for it", () => {
    const automation = { values: { ...AUTOMATION_DEFAULTS, autoStartDrafts: "on" as const }, sources: {} as never };
    const row = (title: string, hold: boolean, after = [one]) => ({
      title, draft: true, automation, draftStart: { able: true, hold, holdBy: "choice" as const, state: "waiting" as const, after },
    });
    const rows = [{ title: "Shop 1/3: Add the basket" }, row("Next", false), row("Held", true), row("Elsewhere", false, [two])];
    expect(draftsAfter("one", rows).map(({ title, start }) => [title, start.who])).toEqual([["Next", "meridian"], ["Held", "person"]]);
    expect(draftsAfter("three", rows)).toEqual([]);
  });

  it("is nothing for a draft that waits for nothing, a task, and a row without its settings", () => {
    expect(draftStart({ draft: true })).toBeNull();
    expect(says({}, { draft: false })).toBeNull();
    expect(draftStart({ draft: true, draftStart: { able: true, hold: false, holdBy: "title", state: "waiting" } })).toBeNull();
  });
});

describe("the change from waiting to ready", () => {
  const key = (id: string) => `alpha\0${id}`;
  const row = (session: string, more: Partial<PersistedSessionMeta>): PersistedSessionMeta => ({
    project: "alpha", session, title: session, sessionId: "", model: "codex:gpt", provider: "codex", lastAssistantMessageId: null, messageCount: 0, ...more,
  });
  const pr = (state: "open" | "closed" | "merged") => ({ number: 1, url: "https://example.test/pull/1", state, base: "main", ...(state === "merged" ? { mergeCommitSha: "a".repeat(40) } : {}) });
  const index = (...rows: PersistedSessionMeta[]) => new Map(rows.map((item) => [key(item.session!), item]));

  it("is seen once, when the last of the tasks merges, and kept with the commit it merged as", () => {
    const [one, two] = [row("one", { pr: pr("open") }), row("two", { pr: pr("open") })];
    const draft = row("next", { draft: true, draftWait: { after: ["one", "two"] } });
    const rows = index(one, two, draft);
    refreshDraftWaits(rows);
    one.pr = pr("merged");
    refreshDraftWaits(rows);
    expect(draft.draftStart).toEqual({ state: "waiting" });
    two.pr = pr("merged");
    refreshDraftWaits(rows);
    expect(draft.draftStart).toEqual({ state: "due" });
    expect(draft.draftWait!.links!.map((link) => link.commit)).toEqual(["a".repeat(40), "a".repeat(40)]);
    expect(refreshDraftWaits(rows)).toBe(false);
    // Used up, it does not come back while the tasks stay merged, also when one is cleared from the list.
    draft.draftStart = { state: "ready" };
    rows.delete(key("one"));
    refreshDraftWaits(rows);
    expect(draft.draftStart).toEqual({ state: "ready" });
  });

  it("never comes for a wait read from the text, a condition, or a task that closed, is missing or is the draft itself", () => {
    const step = row("one", { title: "Shop 1/2: First", pr: pr("open") });
    const legacy = row("legacy", { title: "Shop 2/2: Next", draft: true, draftPrompt: "Do not start until step 1 is merged." });
    const closed = row("closed", { pr: pr("open") });
    const drafts = [
      legacy,
      row("conditional", { draft: true, draftWait: { after: ["one"], condition: "Look at the server" } }),
      row("behind-closed", { draft: true, draftWait: { after: ["one", "closed"] } }),
      row("missing", { draft: true, draftWait: { after: ["one", "gone"] } }),
      row("itself", { draft: true, draftWait: { after: ["one", "itself"] } }),
    ];
    const rows = index(step, closed, ...drafts);
    refreshDraftWaits(rows);
    step.pr = pr("merged");
    closed.pr = pr("closed");
    refreshDraftWaits(rows);
    for (const draft of drafts) {
      expect(draft.draftStart?.state, draft.session).not.toBe("due");
      expect(draftStartSummary(rows, draft), draft.session).toMatchObject({ able: false });
    }
    const summary = (id: string) => draftStartSummary(rows, rows.get(key(id))!);
    expect(summary("legacy")).not.toHaveProperty("check");
    for (const id of ["conditional", "behind-closed", "missing", "itself"]) expect(summary(id), id).toMatchObject({ check: true });
    expect(summary("behind-closed")!.after).toEqual([{ title: "Shop 1/2: First", session: "one", merged: true }, { title: "closed", session: "closed", merged: false }]);
    expect(draftStartSummary(rows, row("plain", { draft: true }))).toBeUndefined();
  });

  it("reads a damaged record as the person's, and a damaged hold as held", () => {
    for (const raw of [null, "due", { state: "later" }, { state: "ready", stayed: { why: "bored", at: "x" } }]) expect(readDraftStart(raw)).toEqual({ state: "ready" });
  });

  describe("on disk", () => {
    let dir: string;
    beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "draft-start-")); });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it("is written in the save that wrote the merge, and read back with the hold", () => {
      const store = new ProjectChatStore(dir);
      const one = row("one", { pr: pr("open") });
      store.load().set(key("one"), one);
      store.load().set(key("next"), row("next", { draft: true, draftHold: false, draftWait: { after: ["one"] } }));
      store.saveIndex();
      one.pr = pr("merged");
      store.saveIndex();
      const next = new ProjectChatStore(dir).load().get(key("next"))!;
      expect(next).toMatchObject({ draftStart: { state: "due" }, draftHold: false, draftWait: { links: [{ commit: "a".repeat(40) }] } });

      const path = join(dir, "project-chat.json");
      const saved = JSON.parse(readFileSync(path, "utf8")) as Record<string, Record<string, unknown>>;
      saved[key("next")] = { ...saved[key("next")], draftHold: "no", draftStart: 7 };
      writeFileSync(path, JSON.stringify(saved));
      expect(new ProjectChatStore(dir).load().get(key("next"))).toMatchObject({ draftHold: true, draftStart: { state: "ready" } });
    });
  });

  it("shows the ready state of a draft whose record is not written yet", () => {
    const rows = index(row("one", { pr: pr("merged") }), row("next", { draft: true, draftWait: { after: ["one"] } }));
    refreshDraftWaits(rows);
    expect(draftStart({ draft: true, draftDependency: DRAFT_READY, draftStart: draftStartSummary(rows, rows.get(key("next"))!) }))
      .toMatchObject({ who: "person", says: "“one” merged. It was ready before Meridian could start it, so you start it." });
  });
});
