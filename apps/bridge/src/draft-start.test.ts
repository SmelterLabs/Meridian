import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AUTOMATION_DEFAULTS } from "../../../shared/automation-settings.js";
import type { ProjectChatDraftStart } from "../../../shared/contracts/project-chat.js";
import { draftHold, draftStart, titleHoldsDraft, type DraftStartRow } from "../../../shared/draft-start.js";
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

  it("is always one of the two: it starts by itself, or it waits for the person and why", () => {
    expect(says()).toEqual({ who: "meridian", label: "Starts by itself", says: "Starts by itself once everything it waits for has merged." });
    expect(says({ state: "starting" })!.who).toBe("meridian");
    const at = "2026-12-01T10:00:00.000Z";
    const persons = [
      says({}, { setting: "off" }), says({ hold: true }), says({ hold: true, holdBy: "choice" }), says({ able: false }),
      says({}, { automationPaused: { reason: "Paused.", at } }), says({ state: "ready" }), says({ state: "ready", able: false }),
      ...(["off", "held", "paused", "edited", "failed"] as const).map((why) => says({ state: "ready", stayed: { why, at } })),
    ];
    for (const answer of persons) expect(answer).toMatchObject({ who: "person", says: expect.stringMatching(/\.$/) });
    expect(new Set(persons.map((answer) => answer!.says)).size).toBe(persons.length);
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
      Object.assign(saved[key("next")]!, { draftHold: "no", draftStart: 7 });
      writeFileSync(path, JSON.stringify(saved));
      expect(new ProjectChatStore(dir).load().get(key("next"))).toMatchObject({ draftHold: true, draftStart: { state: "ready" } });
    });
  });

  it("shows the ready state of a draft whose record is not written yet", () => {
    const rows = index(row("one", { pr: pr("merged") }), row("next", { draft: true, draftWait: { after: ["one"] } }));
    refreshDraftWaits(rows);
    expect(draftStart({ draft: true, draftDependency: DRAFT_READY, draftStart: draftStartSummary(rows, rows.get(key("next"))!) }))
      .toMatchObject({ who: "person", says: "It was ready before Meridian could start it, so you start it." });
  });
});
