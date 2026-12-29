import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ProjectChat } from "../project-chat.js";
import { draftDependency } from "./draft-dependencies.js";
import { ProjectChatStore, type PersistedSessionMeta } from "./store.js";

let dir: string;
let store: ProjectChatStore;
const key = (id: string, project = "alpha") => project + "\0" + id;
const pr = (state: "merged" | "closed" | "open") => ({ number: 1, url: "https://example.org/pr/1", state });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "drafts-"));
  store = new ProjectChatStore(dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function task(session: string, title: string, fields: Partial<PersistedSessionMeta> = {}) {
  const row: PersistedSessionMeta = {
    project: "alpha", session, title, sessionId: "", model: "codex:gpt", provider: "codex",
    lastAssistantMessageId: null, messageCount: 0, folder: dir, root: dir, branch: "task/" + session, ...fields,
  };
  store.load().set(key(session, row.project), row);
  return row;
}

async function reload() {
  expect(store.saveIndex()).toBe(true);
  const chat = new ProjectChat(dir);
  const sessions = await chat.listSessions("alpha");
  await chat.dispose();
  store = new ProjectChatStore(dir);
  return (id: string) => sessions.find(row => row.id === id)!;
}

it("recovers a live and a started draft on load only from matching creation and assistant evidence", async () => {
  const chatKey = key("chat-a");
  task("chat-a", "Chat", { kind: "project-chat" });
  const ids = ["first", "draft-two", "manual", "missing", "conflict", "correct", "other"];
  const created = (id: string, name: string) =>
    'Created ' + (id.startsWith("draft-") ? "draft " : "") + 'task "' + name + '" (session ' + id + ', model codex:gpt)';
  for (const id of ids) {
    task(id, id === "correct" ? "Series 2/3: My name" : "Short", { autoTitled: true });
    store.saveMessages(key(id), [
      { id: "user", role: "user", text: "Brief" },
      { id: "reply", role: "assistant", text: id === "missing" ? "Done" : "[TITLE: " + (id === "manual" ? "Different" : "Short") + "]" },
    ]);
  }
  store.saveMessages(chatKey, [{
    id: "output", role: "tool", status: "completed",
    text: ["$ spawn_task.py", ...ids.slice(0, -1).map(id => created(id, "Series 1/3: " + id)), created("conflict", "Other 1/3: Another")].join("\n"),
  }]);
  task("chat-b", "Chat", { project: "beta", kind: "project-chat" });
  store.saveMessages(key("chat-b", "beta"), [{
    id: "output", role: "tool", status: "completed", text: "$ spawn_task.py\n" + created("other", "Series 1/3: Different project"),
  }]);
  const rows = await reload();
  expect(rows("first").title).toBe("Series 1/3: first");
  expect(rows("draft-two").title).toBe("Series 1/3: draft-two");
  for (const id of ["manual", "missing", "conflict", "other"]) expect(rows(id).title).toBe("Short");
  expect(rows("correct").title).toBe("Series 2/3: My name");
  expect(store.load().get(key("first"))?.title).toBe(rows("first").title);
  const chat = new ProjectChat(dir);
  chat.renameSession({ key: "alpha" }, "first", "Short");
  await chat.dispose();
  store = new ProjectChatStore(dir);
  const again = await reload();
  expect(again("first").title).toBe("Short");
  expect(again("draft-two").title).toBe("Series 1/3: draft-two");
});

it("tracks the exact previous step, stays ready across clear and reload, and leaves unrelated drafts alone", async () => {
  task("first", "Series 1/4: First", { pr: pr("open"), done: true });
  for (let n = 2; n <= 4; n++) {
    task(String(n), "Series " + n + "/4: Next", {
      draft: true, draftPrompt: "Step " + n + " of 4. Do not start until step " + (n - 1) + " (layout) is merged. Both touch View.ts.\nDetails",
    });
  }
  task("other", "Series 4a/4: Other", { draft: true, draftPrompt: "Build a report." });
  const initial = await reload();
  expect(initial("other").draftDependency).toBeUndefined();
  expect(initial("2").draftDependency).toBe("Waiting for 1/4 to merge");
  store.load().get(key("first"))!.pr = pr("closed");
  expect((await reload())("2").draftDependency).toContain("closed without merging");
  const first = store.load().get(key("first"))!;
  first.pr = pr("merged");
  expect(store.deleteSession(key("first"))).toBe(true);
  const next = await reload();
  expect(next("2").draftDependency).toBe("Ready to start");
  expect(next("3").draftDependency).toBe("Waiting for 2/4 to merge");
  expect(next("4").draftDependency).toBe("Waiting for 3/4 to merge");
});

it("honors parallel siblings, multiple merges and unverified conditions", async () => {
  task("base", "Series 1/3: Setup", { pr: pr("merged") });
  task("a", "Series 2a/3: Import", { pr: pr("merged") });
  task("b", "Series 2b/3: Export", { draft: true, draftPrompt: "Wait for step 1 to merge." });
  task("c", "Series 3/3: Verify", { draft: true, draftPrompt: "Do not start until steps 2a and 2b are merged." });
  task("d", "Series 3b/3: Sign", { draft: true, draftPrompt: "Do not start until step 1 is merged. Confirm rollout." });
  task("e", "Independent", { draft: true, draftPrompt: "No dependency; can run now." });
  task("f", "Series 3c/3: Review", { draft: true, draftPrompt: "Wait for step 2a or 2b to merge." });
  task("g", "Series 3d/3: Launch", { draft: true, draftPrompt: "Step 3d/3. Start after step 2a has merged and deployment is confirmed." });
  task("h", "Series 3e/3: Final", { draft: true, draftPrompt: "Wait for step 1 (pending approval) to merge." });
  const rows = await reload();
  expect(rows("g").draftDependency).toContain("deployment is confirmed");
  expect(rows("h").draftDependency).toContain("pending approval");
  expect(rows("b").draftDependency).toBe("Ready to start");
  expect(rows("c").draftDependency).toBe("Waiting for 2b/3 to merge");
  expect(rows("d").draftDependency).toBe("Check: Confirm rollout.");
  expect(rows("e").draftDependency).toBe("Ready to start");
  expect(rows("f").draftDependency).toContain("Check:");
  Object.assign(store.load().get(key("b"))!, { draft: false, pr: pr("merged") });
  expect((await reload())("c").draftDependency).toBe("Ready to start");
});

it("never substitutes a different project or a replacement for a missing bound session", async () => {
  task("x", "Series 1/2: First", { project: "beta", pr: pr("merged") });
  task("y", "Series 2/2: Verify", { draft: true, draftPrompt: "Wait for step 1 to merge." });
  expect((await reload())("y").draftDependency).toContain("Cannot find");
  task("old", "Series 1/2: First");
  expect((await reload())("y").draftDependency).toBe("Waiting for 1/2 to merge");
  store.deleteSession(key("old"));
  task("replacement", "Series 1/2: New", { pr: pr("merged") });
  expect((await reload())("y").draftDependency).toContain("Cannot find");
  task("duplicate", "Series 1/2: Duplicate", { pr: pr("merged") });
  expect((await reload())("y").draftDependency).toContain("Cannot find");
});

it("keeps the bound session and its merge evidence through duplicate numbers, clearing and reloads", async () => {
  task("first", "Series 1/2: First", { pr: pr("merged") });
  task("next", "Series 2/2: Verify", { draft: true, draftPrompt: "Wait for step 1 to merge." });
  expect((await reload())("next").draftDependency).toBe("Ready to start");
  task("duplicate", "Series 1/2: Duplicate", { pr: pr("open") });
  expect((await reload())("next").draftDependency).toBe("Ready to start");
  expect(store.deleteSession(key("duplicate"))).toBe(true);
  expect((await reload())("next").draftDependency).toBe("Ready to start");
  expect(store.deleteSession(key("first"))).toBe(true);
  expect((await reload())("next").draftDependency).toBe("Ready to start");
  expect(store.load().get(key("next"))?.draftWait?.links).toEqual([{ label: "1/2", session: "first", merged: true }]);
});

it("rechecks unbound ambiguous steps and follows the remaining session once unique", async () => {
  task("first", "Series 1/2: First", { pr: pr("open") });
  task("duplicate", "Series 1/2: Duplicate", { pr: pr("merged") });
  task("next", "Series 2/2: Verify", { draft: true, draftPrompt: "Wait for step 1 to merge." });
  expect((await reload())("next").draftDependency).toBe("Ambiguous step 1/2");
  expect(store.deleteSession(key("duplicate"))).toBe(true);
  expect((await reload())("next").draftDependency).toBe("Waiting for 1/2 to merge");
  store.load().get(key("first"))!.pr = pr("merged");
  expect((await reload())("next").draftDependency).toBe("Ready to start");
});

it.each([
  "Wait for the page to load until the spinner disappears, then click Save.",
  "After step 2 of the wizard, verify the summary.",
  "Requires a merge of the imported lists.",
  "Start when the input appears and wait until it clears.",
  "Dependency injection should use the new adapter.",
])("keeps ordinary instructions off unnumbered drafts: %s", async draftPrompt => {
  task("login", "Fix login", { draft: true, draftPrompt });
  expect((await reload())("login").draftDependency).toBeUndefined();
});

it("shows unverified merge references and explicit requirements outside numbered series", async () => {
  const prompts = ["Wait for step 2 to merge.", "Do not start until the import task merges.", "Dependency: Confirm rollout."];
  prompts.forEach((draftPrompt, i) => task(String(i), "Verify", { draft: true, draftPrompt }));
  const rows = await reload();
  prompts.forEach((prompt, i) => expect(rows(String(i)).draftDependency).toBe("Check: " + prompt));
});

it("binds explicit IDs even outside the series and keeps a manual condition after every merge", async () => {
  task("one", "First", { pr: pr("merged") });
  task("two", "Other", { pr: pr("open") });
  task("foreign", "Other", { project: "beta", pr: pr("merged") });
  for (const id of ["wait", "manual", "foreign-only"]) {
    task(id, "Verify", { draft: true, draftWait: {
      after: id === "foreign-only" ? ["foreign"] : ["one", "two"],
      ...(id === "manual" ? { condition: "Confirm deployment" } : {}),
    } });
  }
  const rows = await reload();
  expect(rows("wait").draftDependency).toBe("Waiting for Other to merge");
  expect(rows("foreign-only").draftDependency).toContain("Cannot find");
  store.load().get(key("two"))!.pr = pr("merged");
  store.deleteSession(key("two"));
  const next = await reload();
  expect(next("manual").draftDependency).toBe("Check: Confirm deployment");
  expect(next("wait").draftDependency).toBe("Ready to start");
});

it("ignores line 1 of draftPrompt when explicit --after prerequisites are set, while still honoring --condition", async () => {
  task("release", "Release 1/2: Cut v0.5.0", { pr: pr("open") });
  task("natural", "Release 2/2: Post-release cleanup", {
    draft: true,
    draftPrompt: "Wait for the 'Release v0.5.0: Cut v0.5.0' PR to merge to 'main' first.\nThen clean up old branches.",
    draftWait: { after: ["release"] },
  });
  task("natural-with-condition", "Release 2b/2: Deploy follow-up", {
    draft: true,
    draftPrompt: "Wait for the 'Release v0.5.0: Cut v0.5.0' PR to merge to 'main' first.\nThen deploy.",
    draftWait: { after: ["release"], condition: "Confirm staging signoff" },
  });
  task("unnumbered", "Follow-up task", {
    draft: true,
    draftPrompt: "Wait for PR #42 to merge to main first.\nThen verify.",
    draftWait: { after: ["release"] },
  });
  task("contradictory", "Release 2c/2: Extra prose", {
    draft: true,
    draftPrompt: "No dependency; can run now.\nBody.",
    draftWait: { after: ["release"] },
  });
  task("unverified-prose", "Release 2d/2: Parenthetical prose", {
    draft: true,
    draftPrompt: "Step 2d/2. Wait for step 1 (pending approval) to merge.\nBody.",
    draftWait: { after: ["release"] },
  });

  const before = await reload();
  expect(before("natural").draftDependency).toBe("Waiting for 1/2 to merge");
  expect(before("natural-with-condition").draftDependency).toBe("Waiting for 1/2 to merge · Check: Confirm staging signoff");
  expect(before("unnumbered").draftDependency).toBe("Waiting for 1/2 to merge");
  expect(before("contradictory").draftDependency).toBe("Waiting for 1/2 to merge");
  expect(before("unverified-prose").draftDependency).toBe("Waiting for 1/2 to merge");

  store.load().get(key("release"))!.pr = pr("merged");
  const afterMerge = await reload();
  expect(afterMerge("natural").draftDependency).toBe("Ready to start");
  expect(afterMerge("unnumbered").draftDependency).toBe("Ready to start");
  expect(afterMerge("contradictory").draftDependency).toBe("Ready to start");
  expect(afterMerge("unverified-prose").draftDependency).toBe("Ready to start");
  expect(afterMerge("natural-with-condition").draftDependency).toBe("Check: Confirm staging signoff");

  expect(store.deleteSession(key("release"))).toBe(true);
  const afterClear = await reload();
  expect(afterClear("natural").draftDependency).toBe("Ready to start");
  expect(afterClear("natural-with-condition").draftDependency).toBe("Check: Confirm staging signoff");
});

it("keeps legacy line-1 parsing when only --condition is set (no --after) and fails closed if --after links are unpopulated", async () => {
  task("first", "Series 1/2: First", { pr: pr("open") });
  task("cond-only", "Series 2/2: Second", {
    draft: true,
    draftPrompt: "Wait for step 1 to merge.",
    draftWait: { condition: "Confirm rollout" },
  });
  const rows = await reload();
  expect(rows("cond-only").draftDependency).toBe("Waiting for 1/2 to merge · Check: Confirm rollout");

  const unrefreshed = task("raw-after", "Series 2b/2: Direct", {
    draft: true,
    draftPrompt: "Wait for the 'Series 1/2' PR to merge to 'main' first.",
    draftWait: { after: ["first"] },
  });
  expect(draftDependency(store.load(), unrefreshed)).toBe("Check draft prerequisites");
});
