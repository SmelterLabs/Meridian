import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAIN_SESSION, type ChatSessionSummary } from "./chatClient";
import { TASK_COLLAPSED_KEY, TASK_SIDEBAR_CATEGORY_PROJECTS_KEY, TASK_SIDEBAR_GROUP_BY_KEY, type RegisteredProject } from "./chatShared";
import { ProjectSidebar } from "./ProjectSidebar";
import {
  markProjectChatTabRead, projectChatTabKey, reconcileProjectChatAttention, type ProjectChatAttentionMap,
} from "./projectChatAttention";
import { TestNode, findAll, findOptional, installTestDom } from "./testDom";

vi.mock("./UpdatesIndicator", () => ({ UpdatesIndicator: () => null }));

// One pinned project and six that are not: the six sit under "More projects".
const projects: RegisteredProject[] = ["Harbor", "Atlas", "Beacon", "Cedar", "Dune", "Ember", "Fjord"].map((name) => ({
  key: name.toLowerCase(), name, folder: `/projects/${name.toLowerCase()}`, pinned: name === "Harbor",
}));

function session(over: Partial<ChatSessionSummary> & { id: string; title: string }): ChatSessionSummary {
  return {
    model: "codex:gpt", provider: "codex", kind: "task", branch: null, folder: null, running: false, commits: 0,
    pr: null, landed: false, messageCount: 0, createdAt: "2026-01-05T10:00:00Z", updatedAt: "2026-01-05T10:00:00Z",
    ...over,
  } as unknown as ChatSessionSummary;
}
type Sessions = Record<string, ChatSessionSummary[]>;
const chatRow = (id: string, over: Partial<ChatSessionSummary> = {}) =>
  session({ id, title: "Project chat", kind: "project-chat", messageCount: 2, lastAssistantMessageId: `${id}-1`, ...over });

/** Every project's chat at rest, with the given projects' tabs (and tasks) in place of theirs. */
const listed = (over: Sessions = {}): Sessions =>
  Object.fromEntries(projects.map(({ key }) => [key, over[key] ?? [chatRow(MAIN_SESSION)]]));
const replied = { messageCount: 4, lastAssistantMessageId: "new" };
const asking = { running: true, needsAttention: true };

let container: TestNode;
let root: Root | null = null;
let storage: Map<string, string>;
const HARBOR_CHAT = projectChatTabKey("harbor", MAIN_SESSION);

beforeEach(() => {
  storage = new Map<string, string>([[TASK_SIDEBAR_GROUP_BY_KEY, "status"]]);
  ({ container } = installTestDom(storage));
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** What the page's tracker holds after a first read with everything at rest and a second one of `sessions`. */
const attentionOf = (sessions: Sessions): ProjectChatAttentionMap => {
  const tabs = Object.fromEntries(Object.entries(sessions).map(([key, rows]) => [key, rows.map((row) => chatRow(row.id))]));
  return reconcileProjectChatAttention(reconcileProjectChatAttention(new Map(), tabs, HARBOR_CHAT), sessions, HARBOR_CHAT);
};

function show(sessions: Sessions, attention = attentionOf(sessions), activeTab = HARBOR_CHAT) {
  root ??= createRoot(container as unknown as Element);
  act(() => root!.render(
    <ProjectSidebar
      projects={projects} sessionsByProject={sessions} activeProject={projects[0]!} activeSessionId={MAIN_SESSION}
      isViewingProjectChat activeProjectChatKey={activeTab} draftProjectKey={null} busy={null}
      startingDrafts={new Set()} error={null} sidebarWidth={272} chatAttention={attention} taskReadMap={{}}
      onResizeWidth={vi.fn()} onSelectTask={vi.fn()} onOpenNewTask={vi.fn()} onOpenQuickTask={vi.fn()}
      onRenameTask={vi.fn()} onPreviewTask={vi.fn()} onCopyTaskBranch={vi.fn()} onToggleTaskDone={vi.fn()}
      onMarkTasksDone={vi.fn()} onCloseTask={vi.fn()} onStartDraft={vi.fn()} onHoldDraft={vi.fn()} onToggleProjectPin={vi.fn()}
      onMoveProjectBy={vi.fn()} onRemoveProject={vi.fn()} onOpenProjectTerminals={vi.fn()}
      onCopyProjectPath={vi.fn()} onAddProject={vi.fn()}
    />,
  ));
}

const byClass = (name: string) => (node: TestNode) => (node.getAttribute("class") ?? "").split(" ").includes(name);
const click = (node: TestNode) => act(() => { node.dispatchEvent(new Event("click", { bubbles: true, cancelable: true })); });
const more = () => findOptional(container, byClass("project-chat-more-projects-toggle"))!;
const heading = (label: string) => findOptional(
  findAll(container, (node) => node.tagName === "SECTION" && node.getAttribute("aria-label") === label)[0]!,
  byClass("project-chat-group-toggle"),
)!;
const badges = (line: TestNode) =>
  findAll(line, byClass("project-chat-attention-badge")).map((node) => [node.getAttribute("data-kind"), node.textContent]);
/** A quiet line: no badge, and its plain name (nothing said over its own text). */
const expectQuiet = (line: TestNode) => {
  expect(badges(line)).toEqual([]);
  expect([line.getAttribute("aria-label"), line.getAttribute("title")]).toEqual([null, null]);
};
const expectSaid = (line: TestNode, words: string) =>
  expect([line.getAttribute("aria-label"), line.getAttribute("title")]).toEqual([words, words]);

describe("More projects, folded", () => {
  it("shows nothing when nothing waits", () => {
    show(listed());
    expect(more().getAttribute("aria-expanded")).toBe("false");
    expect(more().textContent).toContain("More projects (6)");
    expectQuiet(more());
  });

  it("shows an unread reply, and leaves the number of projects as it was", () => {
    show(listed({ atlas: [chatRow(MAIN_SESSION, replied)] }));
    expect(badges(more())).toEqual([["unread", "1"]]);
    expect(more().textContent).toContain("More projects (6)");
    expectSaid(more(), "More projects, 6 projects, 1 unread reply in Atlas");
  });

  it("shows a chat that needs the person", () => {
    show(listed({ beacon: [chatRow(MAIN_SESSION, asking)] }));
    expect(badges(more())).toEqual([["needs-attention", "!"]]);
    expectSaid(more(), "More projects, 6 projects, 1 chat needs you in Beacon");
  });

  it("shows both kinds, as the row does, counting every chat tab of the project", () => {
    const sessions = listed({ atlas: [chatRow(MAIN_SESSION, replied), chatRow("chat-2", asking), chatRow("chat-3", replied)] });
    show(sessions);
    const folded = badges(more());
    expect(folded).toEqual([["needs-attention", "!"], ["unread", "2"]]);
    expectSaid(more(), "More projects, 6 projects, 1 chat needs you in Atlas, 2 unread replies in Atlas");
    click(more());
    const list = findOptional(findOptional(container, byClass("project-chat-more-projects"))!, byClass("project-chat-session-list"))!;
    expect(badges(list)).toEqual(folded);
  });

  it("adds up several hidden projects and names each", () => {
    show(listed({
      atlas: [chatRow(MAIN_SESSION, replied)], beacon: [chatRow(MAIN_SESSION, asking)],
      cedar: [chatRow(MAIN_SESSION, asking), chatRow("chat-2", replied)], dune: [chatRow(MAIN_SESSION, replied)],
    }));
    expect(badges(more())).toEqual([["needs-attention", "2"], ["unread", "3"]]);
    expectSaid(more(), "More projects, 6 projects, 2 chats need you in Beacon and Cedar, 3 unread replies in Atlas, Cedar and Dune");
  });

  it("goes quiet when the reply is read and when the question is answered", () => {
    const sessions = listed({ atlas: [chatRow(MAIN_SESSION, replied)], beacon: [chatRow(MAIN_SESSION, asking)] });
    const waiting = attentionOf(sessions);
    show(sessions, waiting);
    expect(badges(more())).toHaveLength(2);

    const atlasChat = projectChatTabKey("atlas", MAIN_SESSION);
    const read = markProjectChatTabRead(waiting, atlasChat);
    show(sessions, read, atlasChat);
    expect(badges(more())).toEqual([["needs-attention", "!"]]);

    const answered = { ...sessions, beacon: [chatRow(MAIN_SESSION, { running: true })] };
    show(answered, reconcileProjectChatAttention(read, answered, atlasChat), atlasChat);
    expectQuiet(more());
  });

  it("is quiet while open, and shows the mark again when folded", () => {
    show(listed({ atlas: [chatRow(MAIN_SESSION, replied)] }));
    click(more());
    expect(more().getAttribute("aria-expanded")).toBe("true");
    expectQuiet(more());
    expect(findAll(container, byClass("project-chat-attention-badge"))).toHaveLength(1);
    click(more());
    expect(badges(more())).toEqual([["unread", "1"]]);
  });

  it("leaves a pinned project's reply to its own row", () => {
    const sessions = listed({ harbor: [chatRow(MAIN_SESSION), chatRow("chat-2", replied)] });
    show(sessions);
    expectQuiet(more());
    expect(findAll(container, byClass("project-chat-attention-badge"))).toHaveLength(1);
  });

  it("a search shows the matching rows themselves, so there is no folded line to mark", () => {
    show(listed({ atlas: [chatRow(MAIN_SESSION, replied)] }));
    const input = findOptional(container, byClass("project-chat-search-input"))!;
    const props = Object.entries(input).find(([key]) => key.startsWith("__reactProps$"))![1] as { onChange: (event: unknown) => void };
    act(() => props.onChange({ target: { value: "atl" } }));
    expect(more()).toBeUndefined();
    expect(findAll(container, byClass("project-chat-attention-badge"))).toHaveLength(1);
  });
});

describe("the other groups that can fold a waiting row away", () => {
  it("Project Chats, folded, speaks for the pinned projects and for More projects", () => {
    show(listed({ harbor: [chatRow(MAIN_SESSION), chatRow("chat-2", replied)], beacon: [chatRow(MAIN_SESSION, asking)] }));
    expectQuiet(heading("Project Chats"));
    click(heading("Project Chats"));
    expect(badges(heading("Project Chats"))).toEqual([["needs-attention", "!"], ["unread", "1"]]);
    expect(findOptional(heading("Project Chats"), byClass("project-chat-group-count"))?.textContent).toBe("7");
    expectSaid(heading("Project Chats"), "Project Chats, 7 projects, 1 chat needs you in Beacon, 1 unread reply in Harbor");
    click(heading("Project Chats"));
    expectQuiet(heading("Project Chats"));
    expect(badges(more())).toEqual([["needs-attention", "!"]]);
  });

  const dated = (over: Sessions = {}) => listed({
    atlas: [chatRow(MAIN_SESSION), session({ id: "a", title: "Ready", commits: 2 }), session({ id: "b", title: "Busy", running: true })],
    beacon: [chatRow(MAIN_SESSION), session({ id: "c", title: "Answered", messageCount: 2 }), session({ id: "d", title: "Shipped", landed: true, done: false })],
    ...over,
  });
  const waitingIn = (line: TestNode) => findOptional(line, (node) => node.getAttribute("data-kind") === "waiting")?.textContent;

  it("a folded date counts the tasks in Needs you, and only while it is folded", () => {
    storage.set(TASK_SIDEBAR_GROUP_BY_KEY, "date");
    show(dated());
    expect(waitingIn(heading("Older"))).toBeUndefined();
    click(heading("Older"));
    expect(waitingIn(heading("Older"))).toBe("2");
    expect(findOptional(heading("Older"), byClass("project-chat-group-count"))?.textContent).toBe("4");
    expectSaid(heading("Older"), "Older, 4 tasks, 2 need you");
    show(listed({ atlas: [chatRow(MAIN_SESSION), session({ id: "b", title: "Busy", running: true })] }));
    expect(waitingIn(heading("Older"))).toBeUndefined();
    expectQuiet(heading("Older"));
  });

  it("a folded date counts only the project it is filtered to", () => {
    storage.set(TASK_SIDEBAR_GROUP_BY_KEY, "date");
    storage.set(TASK_COLLAPSED_KEY, JSON.stringify(["d:older"]));
    storage.set(TASK_SIDEBAR_CATEGORY_PROJECTS_KEY, JSON.stringify({ "d:older": "atlas" }));
    show(dated());
    expect(waitingIn(heading("Older"))).toBe("1");
    expectSaid(heading("Older"), "Older, 2 tasks, 1 needs you");
  });

  it("a folded status group says it with its own name and count", () => {
    storage.set(TASK_COLLAPSED_KEY, JSON.stringify(["s:needs-you", "s:working"]));
    show(dated());
    expect(findOptional(heading("Needs you"), byClass("project-chat-group-count"))?.textContent).toBe("2");
    expect(waitingIn(heading("Needs you"))).toBeUndefined();
    expect(waitingIn(heading("Working"))).toBeUndefined();
  });
});
