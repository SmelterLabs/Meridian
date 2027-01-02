import { act, Children, isValidElement, Profiler, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectChatEvent } from "../../../../shared/contracts/project-chat";
import { Shell } from "../Shell";
import { Titlebar } from "../Titlebar";
import { getTransport } from "../transport";
const NOTES_FOLDER = "C:\\Projects\\Notes";
/** Every starting answer for existing folders the page asked the stand-in Bridge to remember. */
const savedStarterAnswers: boolean[] = [];
/** What the stand-in Bridge answers for the projects folder setting. */
const PROJECTS_FOLDER = "D:\\Work\\Projects";
import { setAppearance } from "../theme/appearance";
import { ProjectChat } from "./ProjectChat";
import { ASK_TO_FINISH } from "../../../../shared/review-recommendation.js";
import { PHONE_QUERY } from "../smallScreen";
import { CHAT_TARGET_MARK } from "./chatTarget";
import type { ChatSession } from "./chatClient";
import { drafts, SESSION_KEY_PREFIX as SAVED_SESSION_KEY_PREFIX } from "./chatShared";
import { dingForTests, playDing, setDingEnabled } from "../sound/ding";
import { HIDDEN_DING_HEARTBEAT_MS } from "./needsYou";
import { forgetClearChatNudges } from "./ClearChatNudge";

const fixture = vi.hoisted(() => ({
  mounted: false,
  chatOpen: false,
  project: null as { key: string; name: string } | null,
  session: {} as Partial<ReturnType<ChatSession["getState"]>>,
}));

vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    useCallback: (fn: () => unknown, deps: []) => fixture.mounted ? react.useCallback(fn, deps) : fn,
    useEffect: (...args: Parameters<typeof react.useEffect>) => {
      if (fixture.mounted) react.useEffect(...args);
    },
    useLayoutEffect: (...args: Parameters<typeof react.useLayoutEffect>) => {
      if (fixture.mounted) react.useLayoutEffect(...args);
    },
    useMemo: (fn: () => unknown, deps: []) => fixture.mounted ? react.useMemo(fn, deps) : fn(),
    useRef: (value: unknown) => fixture.mounted ? react.useRef(value) : { current: value },
    useState: (initial: unknown) => fixture.mounted ? react.useState(initial) : [
      typeof initial === "function" ? initial() :
        initial === false ? fixture.chatOpen :
        initial === null ? fixture.project : initial,
      (value: boolean) => { fixture.chatOpen = value; },
    ],
    useSyncExternalStore: (...args: Parameters<typeof react.useSyncExternalStore>) => {
      if (fixture.mounted) return react.useSyncExternalStore(...args);
      const value = args[1]();
      return value && typeof value === "object" && "connection" in value
        ? { ...value, ...fixture.session }
        : value;
    },
  };
});

vi.mock("react-markdown", async (original) => ({
  default: vi.fn((await original<typeof import("react-markdown")>()).default),
}));

type Element = ReactElement<Record<string, unknown> & { children?: ReactNode }>;

function find(tree: ReactNode, predicate: (element: Element) => boolean): Element | undefined {
  for (const child of Children.toArray(tree)) {
    if (!isValidElement<Element["props"]>(child)) continue;
    if (predicate(child)) return child;
    const match = find(child.props.children, predicate);
    if (match) return match;
  }
}

let root: Root | undefined;
afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = undefined;
  }
  if (fixture.mounted) {
    vi.clearAllTimers();
    vi.useRealTimers();
  }
  fixture.mounted = false;
  fixture.chatOpen = false;
  fixture.project = null;
  fixture.session = {};
  vi.mocked(Markdown).mockClear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("shows Tasks as the main screen by default and switches to Terminals from the title bar", () => {
  const titlebar = find(Shell(), (node) => node.type === Titlebar) as ReactElement<Parameters<typeof Titlebar>[0]>;
  const button = find(Titlebar(titlebar.props), (node) => node.type === "button" && node.props.children === "Terminals");
  expect(button?.props["aria-expanded"]).toBe(false);
  const workspace = find(Shell(), (node) => node.type === ProjectChat);
  expect(workspace).toBeDefined();
  expect(workspace?.props.mode).toBe("main");
  (button?.props.onClick as () => void)();
  expect(find(Shell(), (node) => node.type === ProjectChat)).toBeUndefined();
});

it("shows the selected project, renders safe GFM, and keeps Send with a Stop beside it during a turn", () => {
  vi.stubGlobal("localStorage", { getItem: () => "C:/Projects/A", setItem: () => {} });
  const workspace = ProjectChat({ onClose: () => {} });
  const selected = find(workspace, (element) => element.props.folder === "c:\\projects\\a")!;
  fixture.project = { key: "project-a", name: "Project A" };
  const conversation = (selected.type as (props: Element["props"]) => Element)(selected.props);
  fixture.project = null;
  fixture.session = {
    connection: "connected",
    turnId: "turn-1",
    model: "claude:claude-opus-5-5",
    models: [
      { id: "claude:claude-opus-5-5", label: "Claude · Opus 5.5", efforts: ["low", "medium", "high"] },
      { id: "codex:gpt-6.2-sol", label: "Codex · GPT-6.2 Sol" },
      { id: "antigravity:gemini-4-neon-high", label: "Antigravity · Gemini 4 Neon (High)" },
    ],
    permission: { id: "p1", title: "Write a file?", options: [{ id: "x", label: "Deny", kind: "reject_once" }] },
    messages: [{
      id: "answer", role: "assistant",
      text: "| A | B |\n| - | - |\n| 1 | 2 |\n\n```txt\ncontent\n```\n\n![remote](https://example.com/image.png)\n\n<iframe src='https://example.com'></iframe>",
    }],
  };
  const renderConversation = () => renderToStaticMarkup(
    (conversation.type as (props: Element["props"]) => Element)(conversation.props),
  );
  const html = renderConversation();
  expect(html).toContain('<h2 title="Project A">Project A</h2>');
  expect(html).toMatch(/<form[^>]*project-chat-composer[^>]*>.*<button[^>]*aria-label="Model"[^>]*disabled=""[^>]*>.*<span>Opus 5\.5<\/span>.*· Medium/);
  expect(html).toContain("<h4>Claude</h4>");
  expect(html).toContain("<table>");
  expect(html).toContain("<pre><code");
  expect(html).not.toMatch(/<img\b|<iframe\b|example\.com/);
  expect(html).toContain(">Deny</button>");
  expect(html).toContain('aria-label="Stop"');
  expect(html).toContain(">Stop</span></button>");

  // An approval shows the whole request above its answers, and says so when a part was shortened.
  const command = `npm test ${"-- --quiet ".repeat(40)}; ./last-part.sh`;
  fixture.session.permission = {
    id: "p2", title: "Codex asks to run a command",
    details: [{ label: "Command", text: command }, { label: "Files", text: "Change a.ts\nDelete b.ts", omitted: 12 }],
    options: [{ id: "accept", label: "Allow once", kind: "allow_once" }],
  };
  const approval = renderConversation().match(/<section[^>]*aria-label="Approval requested".*?<\/section>/s)![0];
  expect(approval).toContain(`>${command}</pre>`);
  expect(approval).toContain(`Command · 1 line, ${command.length} characters`);
  expect(approval).toContain(">Change a.ts\nDelete b.ts</pre>");
  expect(approval).toContain("Shortened: 12 more characters are not shown here.");
  expect(approval.indexOf("./last-part.sh")).toBeLessThan(approval.indexOf(">Allow once</button>"));

  fixture.session.interrupting = true;
  expect(renderConversation()).toMatch(/<button[^>]*disabled=""[^>]*aria-busy="true"[^>]*>.*Stopping…<\/span><\/button>/);
});

// Minimal host nodes for a mounted React test in the repository's Node test environment.
class TestNode {
  readonly namespaceURI = "http://www.w3.org/1999/xhtml";
  readonly style = {};
  readonly attributes = new Map<string, string>();
  readonly children: TestNode[] = [];
  nodeValue = "";
  checked = false;
  scrollTop = 0;
  scrollHeight = 200;
  clientHeight = 0;
  constructor(readonly ownerDocument: object, readonly nodeName: string, readonly nodeType = 1) {}
  get tagName() { return this.nodeName; }
  get options() { return this.children; }
  get textContent(): string {
    return this.children.length ? this.children.map((child) => child.textContent).join("") : this.nodeValue;
  }
  set textContent(value: string) {
    this.children.length = 0;
    this.nodeValue = value;
  }
  appendChild(child: TestNode) {
    const existing = this.children.indexOf(child);
    if (existing >= 0) this.children.splice(existing, 1);
    this.children.push(child);
  }
  insertBefore(child: TestNode, before: TestNode) {
    const existing = this.children.indexOf(child);
    if (existing >= 0) this.children.splice(existing, 1);
    const target = this.children.indexOf(before);
    if (target >= 0) this.children.splice(target, 0, child);
    else this.children.push(child);
  }
  removeChild(child: TestNode) { this.children.splice(this.children.indexOf(child), 1); }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  removeAttribute(name: string) { this.attributes.delete(name); }
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  get disabled() { return this.attributes.has("disabled"); }
  set disabled(value: boolean) {
    if (value) this.attributes.set("disabled", "");
    else this.attributes.delete("disabled");
  }
  addEventListener() {}
  removeEventListener() {}
  focus() { (this.ownerDocument as { activeElement?: TestNode }).activeElement = this; }
  getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
  contains(other: TestNode | null): boolean { return Boolean(other && this.find((node) => node === other)); }
  find(predicate: (node: TestNode) => boolean): TestNode | undefined {
    if (predicate(this)) return this;
    for (const child of this.children) {
      const match = child.find(predicate);
      if (match) return match;
    }
  }
}

/** Every node under `root` (itself included) that matches, in document order. */
function findAllNodes(root: TestNode, predicate: (node: TestNode) => boolean): TestNode[] {
  return [...(predicate(root) ? [root] : []), ...root.children.flatMap((child) => findAllNodes(child, predicate))];
}

const snapshot: Extract<ProjectChatEvent, { type: "snapshot" }> = {
  type: "snapshot", messages: [], models: [], model: "codex:gpt",
  turnId: "turn-1", interrupting: false, permission: null,
};
const burst = "A long assistant response delivered in one network burst. ".repeat(3).trimEnd();
function assistant(id: string, text: string): ProjectChatEvent {
  return { type: "message", mode: "append", message: { id, role: "assistant", text } };
}

/** `mainSession` opens the project's own chat; without it the saved selection names a session the list does not have. */
async function mountChat(opts: { mainSession?: boolean } = {}) {
  fixture.mounted = true;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const document = Object.assign(new EventTarget(), {
    nodeType: 9,
    body: undefined as unknown as TestNode,
    createElement: (tag: string) => new TestNode(document, tag.toUpperCase()),
    createElementNS: (_ns: string, tag: string) => new TestNode(document, tag.toUpperCase()),
    createTextNode: (text: string) => Object.assign(new TestNode(document, "#text", 3), { nodeValue: text }),
  });
  document.body = new TestNode(document, "BODY");
  const motion = Object.assign(new EventTarget(), { matches: false });
  const window = Object.assign(new EventTarget(), { document, HTMLIFrameElement: class {}, matchMedia: () => motion });
  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  let frameTime = 0;
  const resizeCallbacks: (() => void)[] = [];
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("HTMLElement", TestNode);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => opts.mainSession && key.startsWith(SAVED_SESSION_KEY_PREFIX) ? null : "C:/Projects/A",
    setItem: () => {},
  });
  vi.stubGlobal("ResizeObserver", class {
    constructor(cb: () => void) { resizeCallbacks.push(cb); }
    observe() {}
    disconnect() {}
  });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++frameId, callback);
    return frameId;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));

  let writer!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (controller) => { writer = controller; } });
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(Response.json([{ key: "project-a", name: "Project A", folder: "C:/Projects/A" }]))
    .mockResolvedValueOnce(new Response(body)));
  const container = document.createElement("div");
  root = createRoot(container as unknown as HTMLElement);
  await act(async () => root?.render(<ProjectChat onClose={() => {}} />));
  // React keeps each host node's props on it; calling a handler stands in for the browser event.
  const fire = (node: TestNode, handler: string, event: object = {}) => act(() => {
    const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"))!;
    (node as unknown as Record<string, Record<string, (event: object) => void>>)[key]![handler]!(
      { target: node, currentTarget: node, preventDefault() {}, stopPropagation() {}, ...event });
  });
  const find = (predicate: (node: TestNode) => boolean) => container.find(predicate) ?? document.body.find(predicate);

  return {
    find,
    fire,
    click: (node: TestNode) => fire(node, "onClick"),
    paste: (file: File) => fire(find((node) => node.nodeName === "TEXTAREA")!, "onPaste", { clipboardData: { files: [file] } }),
    escape: () => act(() => { document.dispatchEvent(Object.assign(new Event("keydown"), { key: "Escape" })); }),
    dialog: () => document.body.find((node) => node.attributes.get("role") === "dialog"),
    emit: (...events: ProjectChatEvent[]) => act(async () => {
      writer.enqueue(new TextEncoder().encode(events.map((event) => JSON.stringify(event) + "\n").join("")));
    }),
    frame: () => act(() => {
      frameTime += 16;
      const scheduled = [...frames.keys()];
      for (const id of scheduled) {
        const callback = frames.get(id);
        frames.delete(id);
        callback?.(frameTime);
      }
    }),
    resize: () => act(() => { for (const callback of resizeCallbacks) callback(); }),
    /** The connection is cut: the stream ends, and every later request fails like a dead network. */
    drop: () => act(async () => {
      writer.close();
      await new Promise<void>((resolve) => setImmediate(resolve));
    }),
    wait: (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); }),
    frames,
    region: () => container.find((node) => node.attributes.get("aria-label") === "Conversation")!,
    active: () => container.find((node) => node.attributes.get("data-streaming") === "true"),
    text: () => container.textContent,
    reduceMotion: () => act(() => {
      motion.matches = true;
      motion.dispatchEvent(new Event("change"));
    }),
  };
}

it("shows snapshot history immediately and animates only the new suffix without re-parsing completed replies", async () => {
  const chat = await mountChat();
  await chat.emit({ ...snapshot, messages: [
    { id: "completed", role: "assistant", text: "An earlier answer" },
    { id: "resumed", role: "assistant", text: "Already received." },
  ] });
  expect(chat.text()).toContain("Already received.");
  expect(chat.active()).toBeUndefined();
  vi.mocked(Markdown).mockClear();

  await chat.emit(assistant("resumed", " " + burst));
  const active = chat.active()!;
  expect(active.textContent).toBe("CodexAlready received.");
  chat.frame();
  const firstFrame = active.textContent;
  expect(firstFrame).toContain("Already received. A long");
  expect(firstFrame).not.toContain(burst);
  chat.frame();
  expect(active.textContent.length).toBeGreaterThan(firstFrame.length);
  expect(chat.text()).toContain("An earlier answer");
  expect(vi.mocked(Markdown).mock.calls.some(([props]) => props.children === "An earlier answer")).toBe(false);

  await chat.emit({ type: "turn", state: "finished", turnId: "turn-1" });
  expect(chat.text()).toContain(burst);
  expect(chat.active()).toBeUndefined();
});

it("catches up with a large burst while the turn is still running", async () => {
  const chat = await mountChat();
  const largeBurst = Array.from({ length: 100 }, (_, i) => `${i}: ${burst}\n\n`).join("");
  await chat.emit(snapshot, assistant("answer", largeBurst));
  chat.frame();
  expect(chat.active()?.textContent).not.toContain("99: " + burst);
  for (let i = 1; i < 18; i++) chat.frame();
  expect(chat.active()?.textContent).toContain("99: " + burst);
});

it("flushes immediately when a tool arrives, a snapshot replaces the active row, or motion is reduced", async () => {
  const chat = await mountChat();
  await chat.emit(snapshot, assistant("answer", burst));
  chat.frame();
  expect(chat.active()?.textContent).not.toContain(burst);
  await chat.emit({ type: "message", mode: "replace", message: { id: "tool", role: "tool", text: "$ ls" } });
  expect(chat.active()).toBeUndefined();
  expect(chat.text()).toContain(burst);

  await chat.emit(assistant("next", burst));
  chat.frame();
  expect(chat.active()?.textContent).not.toContain(burst);
  await chat.emit({ ...snapshot, messages: [{ id: "next", role: "assistant", text: "Replayed " + burst }] });
  expect(chat.active()).toBeUndefined();
  expect(chat.text()).toContain("Replayed " + burst);

  await chat.emit(assistant("reduced", burst));
  chat.frame();
  expect(chat.active()?.textContent).not.toContain(burst);
  chat.reduceMotion();
  expect(chat.active()?.textContent).toContain(burst);
  await chat.emit(assistant("reduced", " now visible immediately"));
  expect(chat.active()?.textContent).toContain(burst + " now visible immediately");
});

it("remeasures a draft when the density changes without another keystroke", async () => {
  const chat = await mountChat();
  const textarea = chat.find((node) => node.nodeName === "TEXTAREA")!;
  textarea.scrollHeight = 60;
  chat.fire(textarea, "onChange", { target: { value: "An unsent draft" } });
  expect(textarea.style).toMatchObject({ height: "60px" });
  textarea.scrollHeight = 90;
  act(() => setAppearance({ density: "Comfortable" }));
  expect(textarea.style).toMatchObject({ height: "90px" });
  act(() => setAppearance({ density: "Default" }));
});

it("coalesces tail scrolling into a frame and cancels it on unmount", async () => {
  const chat = await mountChat();
  const transcript = chat.region();
  await chat.emit(snapshot, assistant("answer", burst));
  await chat.emit(assistant("answer", " More text."));
  expect(transcript.scrollTop).toBe(0);
  expect(chat.frames.size).toBe(2); // One scroll and one text reveal.
  chat.frame();
  expect(transcript.scrollTop).toBe(transcript.scrollHeight);
  act(() => root?.unmount());
  root = undefined;
  expect(chat.frames.size).toBe(0);
});

it("snaps to bottom and re-locks auto-scroll when sending a message or mid-turn steer from a scrolled-up position", async () => {
  const chat = await mountChat();
  const transcript = chat.region();
  transcript.clientHeight = 300;
  transcript.scrollHeight = 900;
  await chat.emit({
    ...snapshot,
    turnId: null,
    messages: [
      { id: "u1", role: "user", text: "Earlier question" },
      { id: "a1", role: "assistant", text: "Earlier answer" },
    ],
  });
  chat.frame();
  expect(transcript.scrollTop).toBe(900);
  expect(chat.find(byLabel("Jump to latest message"))).toBeUndefined();

  // User scrolls up intentionally.
  chat.fire(transcript, "onWheel", { deltaY: -120 });
  transcript.scrollTop = 120;
  chat.fire(transcript, "onScroll");
  expect(chat.find(byLabel("Jump to latest message"))).toBeDefined();

  // User types and sends a new message — immediately snaps to bottom and hides the down arrow.
  vi.mocked(fetch).mockImplementation(async () => Response.json({ ok: true }));
  const textarea = chat.find((node) => node.nodeName === "TEXTAREA")!;
  const form = chat.find((node) => node.nodeName === "FORM")!;
  chat.fire(textarea, "onChange", { target: { value: "Follow up" } });
  chat.fire(form, "onSubmit");
  // Wait for async readAttachments + session.act POST /project-chat/send to settle.
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(transcript.scrollTop).toBe(900);
  expect(chat.find(byLabel("Jump to latest message"))).toBeUndefined();

  // Content grows as the new turn streams in — stays pinned to the bottom.
  await chat.emit(
    { type: "turn", state: "running", turnId: "turn-2" },
    { type: "message", mode: "replace", message: { id: "u2", role: "user", text: "Follow up" } },
    assistant("a2", burst),
  );
  transcript.scrollHeight = 1250;
  chat.resize();
  expect(transcript.scrollTop).toBe(1250);
  expect(chat.find(byLabel("Jump to latest message"))).toBeUndefined();

  // Scroll up mid-turn, then send a mid-turn steer — re-locks and snaps immediately.
  chat.fire(transcript, "onWheel", { deltaY: -120 });
  transcript.scrollTop = 200;
  chat.fire(transcript, "onScroll");
  expect(chat.find(byLabel("Jump to latest message"))).toBeDefined();

  chat.fire(textarea, "onChange", { target: { value: "Mid-turn steer" } });
  chat.fire(form, "onSubmit");
  expect(transcript.scrollTop).toBe(1250);
  expect(chat.find(byLabel("Jump to latest message"))).toBeUndefined();
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
});

it("keeps bottom lock when a layout-induced scrollTop clamp and content growth happen in the same frame without user input", async () => {
  const chat = await mountChat();
  const transcript = chat.region();
  transcript.clientHeight = 300;
  transcript.scrollHeight = 1500;
  await chat.emit(snapshot, assistant("a1", "Working reply"));
  chat.frame();
  expect(transcript.scrollTop).toBe(1500);
  expect(chat.find(byLabel("Jump to latest message"))).toBeUndefined();

  // Simulate shrink-then-grow within one frame: browser clamps scrollTop down slightly while
  // scrollHeight grows so distance >= 48, then fires onScroll with no preceding user input.
  transcript.scrollTop = 1470;
  transcript.scrollHeight = 1850; // distance = 1850 - 1470 - 300 = 80 >= 48
  chat.fire(transcript, "onScroll");
  expect(chat.find(byLabel("Jump to latest message"))).toBeUndefined();
  expect(transcript.scrollTop).toBe(1850);

  // Subsequent streaming chunks and ResizeObserver callbacks stay locked at the bottom.
  transcript.scrollHeight = 2200;
  await chat.emit(assistant("a1", " " + burst));
  chat.resize();
  chat.frame();
  expect(transcript.scrollTop).toBe(2200);
  expect(chat.find(byLabel("Jump to latest message"))).toBeUndefined();
});

it("unlocks on a no-input upward scroll when layout dimensions are unchanged (focus traversal, scrollIntoView, find-in-page)", async () => {
  const chat = await mountChat();
  const transcript = chat.region();
  transcript.clientHeight = 300;
  transcript.scrollHeight = 1200;
  await chat.emit({ ...snapshot, turnId: null, messages: [{ id: "a1", role: "assistant", text: "Completed reply" }] });
  chat.frame();
  expect(transcript.scrollTop).toBe(1200);
  expect(chat.find(byLabel("Jump to latest message"))).toBeUndefined();

  // Upward scroll with unchanged scrollHeight and clientHeight and no preceding wheel/key/touch/pointer.
  transcript.scrollTop = 240;
  chat.fire(transcript, "onScroll");
  expect(transcript.scrollTop).toBe(240);
  expect(chat.find(byLabel("Jump to latest message"))).toBeDefined();
});

it("does not snap clicked tool-group expansions off-screen and re-locks when collapsed back to the bottom", async () => {
  const chat = await mountChat();
  const transcript = chat.region();
  const reading = chat.find(byClass("project-chat-reading"))!;
  transcript.clientHeight = 300;
  transcript.scrollHeight = 900;
  await chat.emit({
    ...snapshot,
    turnId: null,
    messages: [
      { id: "t1", role: "tool", title: "Bash: pnpm gate", status: "completed", text: "ok" },
      { id: "t2", role: "tool", title: "Read: src/chat/ProjectChat.tsx", status: "completed", text: "code" },
    ],
  });
  chat.frame();
  // Position at browser-clamped bottom (distance = 900 - 600 - 300 = 0).
  transcript.scrollTop = 600;
  chat.fire(transcript, "onScroll");
  expect(chat.find(byLabel("Jump to latest message"))).toBeUndefined();

  // Schedule a pending tail frame, then click a tool row to show its output (grows 65px).
  const summaryBtn = chat.find(byClass("project-chat-activity-line project-chat-activity-button"))!;
  await chat.emit(assistant("a1", "Working…"));
  chat.fire(reading, "onClickCapture", { target: summaryBtn });
  chat.click(summaryBtn);
  transcript.scrollHeight = 965;
  chat.frame();
  chat.resize();
  // Neither the pending rAF nor ResizeObserver pushes the clicked row off-screen; jump button appears.
  expect(transcript.scrollTop).toBe(600);
  expect(chat.find(byLabel("Jump to latest message"))).toBeDefined();

  // Close the output again, back to distance 0: ResizeObserver re-locks and hides the jump button.
  chat.fire(reading, "onClickCapture", { target: summaryBtn });
  chat.click(summaryBtn);
  transcript.scrollHeight = 900;
  chat.resize();
  expect(chat.find(byLabel("Jump to latest message"))).toBeUndefined();

  // A subsequent reply growth follows to the new scrollHeight.
  transcript.scrollHeight = 1150;
  chat.resize();
  expect(transcript.scrollTop).toBe(1150);
  expect(chat.find(byLabel("Jump to latest message"))).toBeUndefined();
});

it("keeps auto-scroll locked on non-disclosure clicks mid-stream and reconciles after a small wheel-up nudge", async () => {
  let now = 10_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const chat = await mountChat();
  const transcript = chat.region();
  const reading = chat.find(byClass("project-chat-reading"))!;
  transcript.clientHeight = 300;
  transcript.scrollHeight = 900;
  await chat.emit(snapshot, assistant("a1", "Streaming reply"));
  chat.frame();
  transcript.scrollTop = 600;
  chat.fire(transcript, "onScroll");

  // (a) Plain non-disclosure click inside the transcript while streaming grows > 48px inside 300ms.
  const prose = chat.find(byClass("project-chat-prose"))!;
  chat.fire(reading, "onClickCapture", { target: prose });
  transcript.scrollHeight = 1100;
  chat.resize();
  expect(transcript.scrollTop).toBe(1100);
  expect(chat.find(byLabel("Jump to latest message"))).toBeUndefined();

  // (b) Small 20px wheel-up nudge followed 40ms later by final turn growth (175px) and no further events.
  transcript.scrollTop = 800; // browser-clamped bottom: 1100 - 300 = 800
  chat.fire(transcript, "onScroll");
  chat.fire(transcript, "onWheel", { deltaY: -20 });
  transcript.scrollTop = 780;
  chat.fire(transcript, "onScroll");
  now += 40;
  transcript.scrollHeight = 1275; // distance = 1275 - 780 - 300 = 195px
  chat.resize();
  // Still inside the 400ms intent window: not snapped yet.
  expect(transcript.scrollTop).toBe(780);

  // Once the 400ms intent window expires, the scheduled reconcile snaps back to bottom so the
  // view is never stranded off-bottom without a jump button.
  now += 450;
  act(() => { vi.advanceTimersByTime(450); });
  expect(transcript.scrollTop).toBe(1275);
  expect(chat.find(byLabel("Jump to latest message"))).toBeUndefined();
});

it("keeps scrollTop pinned through rapid streaming deltas, tool blocks, and scrollHeight jumps without flashing the down arrow", async () => {
  const chat = await mountChat();
  const transcript = chat.region();
  transcript.clientHeight = 300;
  transcript.scrollHeight = 600;
  await chat.emit(snapshot, { type: "message", mode: "replace", message: { id: "u1", role: "user", text: "Run checks" } });
  chat.frame();
  expect(transcript.scrollTop).toBe(600);

  // Simulate content height jumping (tool call + large streaming chunk) and a browser scroll event
  // firing before the next rAF with scrollTop still at its previous value.
  transcript.scrollHeight = 1050;
  await chat.emit(
    { type: "message", mode: "replace", message: { id: "t1", role: "tool", title: "Bash: pnpm gate", status: "running", text: "$ pnpm gate" } },
    assistant("a1", burst),
  );
  chat.fire(transcript, "onScroll");
  expect(chat.find(byLabel("Jump to latest message"))).toBeUndefined();

  // ResizeObserver and rAF snap scrollTop to the new bottom without ever unlocking.
  chat.resize();
  expect(transcript.scrollTop).toBe(1050);

  transcript.scrollHeight = 1480;
  await chat.emit(
    assistant("a1", " " + burst),
    { type: "message", mode: "replace", message: { id: "n1", role: "notice", text: "Committed 2 files." } },
  );
  chat.fire(transcript, "onScroll");
  expect(chat.find(byLabel("Jump to latest message"))).toBeUndefined();
  chat.frame();
  expect(transcript.scrollTop).toBe(1480);
  expect(chat.find(byLabel("Jump to latest message"))).toBeUndefined();
});

it("unlocks on wheel-up, small trackpad deltas, Shift+Space, and bubbled PageUp during streaming while ignoring Ctrl+wheel", async () => {
  const chat = await mountChat();
  const transcript = chat.region();
  transcript.clientHeight = 300;
  transcript.scrollHeight = 900;
  await chat.emit(snapshot, assistant("a1", "Initial reply"));
  chat.frame();
  expect(transcript.scrollTop).toBe(900);

  // Ctrl+wheel (zoom) must not mark scroll intent or interfere with pinning.
  chat.fire(transcript, "onWheel", { deltaY: -120, ctrlKey: true });
  transcript.scrollHeight = 1100;
  chat.resize();
  expect(transcript.scrollTop).toBe(1100);
  expect(chat.find(byLabel("Jump to latest message"))).toBeUndefined();

  // Small trackpad wheel deltas (-6px across streaming frames) accumulate and unlock once >= 48px.
  transcript.scrollTop = 800; // browser-clamped bottom: scrollHeight (1100) - clientHeight (300) = 800
  chat.fire(transcript, "onScroll");
  for (let i = 0; i < 10; i++) {
    chat.fire(transcript, "onWheel", { deltaY: -6 });
    transcript.scrollTop -= 6;
    chat.fire(transcript, "onScroll");
    transcript.scrollHeight += 4;
    chat.resize();
  }
  expect(transcript.scrollTop).toBe(740);
  expect(chat.find(byLabel("Jump to latest message"))).toBeDefined();

  // Re-lock via jump button, then verify Shift+Space and bubbled PageUp from a child button unlock during streaming.
  chat.click(chat.find(byLabel("Jump to latest message"))!);
  expect(chat.find(byLabel("Jump to latest message"))).toBeUndefined();
  const childBtn = chat.find(byClass("project-chat-reading"))!;
  transcript.scrollHeight += 40;
  chat.fire(transcript, "onKeyDown", { key: "PageUp", target: childBtn });
  transcript.scrollTop = 250;
  chat.fire(transcript, "onScroll");
  expect(chat.find(byLabel("Jump to latest message"))).toBeDefined();

  // Streaming continues and content grows — scrollTop must remain at 250.
  transcript.scrollHeight = 1500;
  await chat.emit(assistant("a1", " More streaming content."));
  chat.resize();
  chat.frame();
  expect(transcript.scrollTop).toBe(250);
  expect(chat.find(byLabel("Jump to latest message"))).toBeDefined();
});

it("re-engages auto-scroll when clicking the down arrow or manually scrolling back to the bottom", async () => {
  const chat = await mountChat();
  const transcript = chat.region();
  transcript.clientHeight = 300;
  transcript.scrollHeight = 1000;
  await chat.emit(snapshot, assistant("a1", "Streaming reply"));
  chat.frame();
  expect(transcript.scrollTop).toBe(1000);

  // Scroll up via scrollbar pointer drag -> down arrow shows.
  chat.fire(transcript, "onPointerDown");
  transcript.scrollTop = 150;
  chat.fire(transcript, "onScroll");
  const jumpBtn = chat.find(byLabel("Jump to latest message"))!;
  expect(jumpBtn).toBeDefined();

  // Clicking the down arrow snaps to bottom, hides the button, and re-engages auto-scroll.
  chat.click(jumpBtn);
  expect(transcript.scrollTop).toBe(1000);
  expect(chat.find(byLabel("Jump to latest message"))).toBeUndefined();

  transcript.scrollHeight = 1300;
  await chat.emit(assistant("a1", " More text after click."));
  chat.resize();
  expect(transcript.scrollTop).toBe(1300);

  // Scroll up again via Shift+Space, then manually scroll back down to the bottom -> hides button and re-engages.
  chat.fire(transcript, "onKeyDown", { key: " ", shiftKey: true });
  transcript.scrollTop = 200;
  chat.fire(transcript, "onScroll");
  expect(chat.find(byLabel("Jump to latest message"))).toBeDefined();

  transcript.scrollTop = 1000; // scrollHeight (1300) - clientHeight (300) = 1000
  chat.fire(transcript, "onScroll");
  expect(chat.find(byLabel("Jump to latest message"))).toBeUndefined();

  transcript.scrollHeight = 1600;
  await chat.emit(assistant("a1", " Even more text."));
  chat.frame();
  expect(transcript.scrollTop).toBe(1600);
  expect(chat.find(byLabel("Jump to latest message"))).toBeUndefined();
});

const mainTextarea = (node: TestNode) => node.nodeName === "TEXTAREA" && node.attributes.get("class") !== "quick-task-input";
const byClass = (name: string) => (node: TestNode) => node.attributes.get("class") === name;
const hasClass = (name: string) => (node: TestNode) => (node.attributes.get("class") ?? "").split(" ").includes(name);
const byLabel = (label: string) => (node: TestNode) => node.attributes.get("aria-label") === label;
const byRole = (role: string) => (node: TestNode) => node.attributes.get("role") === role;
const isImg = (node: TestNode) => node.nodeName === "IMG";

/** The sidebar's View options menu: one icon button whose menu holds the Grouping and Ordering submenus. */
type SidebarViewHost = {
  find: (predicate: (node: TestNode) => boolean) => TestNode | undefined;
  click: (node: TestNode) => Promise<void>;
  window: object;
};
const byMenu = (label: string) => (node: TestNode) =>
  node.attributes.get("role") === "menu" && node.attributes.get("aria-label") === label;
/** The button, given a place on screen (these host nodes have no layout) at the top right of a 272px sidebar. */
const viewButton = (chat: SidebarViewHost) => {
  const viewport = chat.window as { innerWidth?: number };
  viewport.innerWidth ??= 1400;
  return Object.assign(chat.find(byLabel("View options"))!, {
    getBoundingClientRect: () => ({ top: 8, bottom: 36, left: 204, right: 232, width: 28, height: 28 }),
  });
};
const viewMenu = (chat: SidebarViewHost) => chat.find(byMenu("View options"));
const viewRow = (chat: SidebarViewHost, row: "Grouping" | "Ordering") =>
  viewMenu(chat)!.find((node) => node.nodeName === "BUTTON" && node.attributes.get("role") === "menuitem" && node.textContent.startsWith(row))!;
const viewChoices = (chat: SidebarViewHost, row: "Grouping" | "Ordering") => {
  const out: TestNode[] = [];
  const walk = (node: TestNode) => {
    if (node.attributes.get("role") === "menuitemradio") out.push(node);
    for (const child of node.children) walk(child);
  };
  const submenu = chat.find(byMenu(row));
  if (submenu) walk(submenu);
  return out;
};
/** Picks a Grouping or Ordering value the way a user does: open the menu, open the submenu, click the choice. */
async function pickSidebarView(chat: SidebarViewHost, row: "Grouping" | "Ordering", choice: string) {
  if (!viewMenu(chat)) await chat.click(viewButton(chat));
  if (!chat.find(byMenu(row))) await chat.click(viewRow(chat, row));
  await chat.click(viewChoices(chat, row).find((node) => node.textContent === choice)!);
}

it("shows a sent image as a thumbnail that opens full size and closes by button, Escape, or backdrop", async () => {
  const chat = await mountChat();
  const image = { name: "shot.png", mediaType: "image/png", base64: "iVBORw0KGgo=" };
  const src = "data:image/png;base64,iVBORw0KGgo=";
  await chat.emit({ ...snapshot, turnId: null, messages: [{ id: "pasted", role: "user", text: "", images: [image] }] });
  const thumb = chat.find(byClass("project-chat-thumb"))!;
  expect(thumb.find(isImg)?.attributes.get("src")).toBe(src);
  expect(thumb.find(isImg)?.attributes.get("alt")).toBe("shot.png");
  expect(chat.find(byClass("project-chat-plain"))).toBeUndefined();
  expect(chat.dialog()).toBeUndefined();

  chat.click(thumb);
  const dialog = chat.dialog()!;
  expect(dialog.attributes.get("aria-modal")).toBe("true");
  expect(dialog.attributes.get("aria-label")).toBe("shot.png");
  expect(dialog.find(isImg)?.attributes.get("src")).toBe(src);
  chat.click(dialog.find(byLabel("Close image"))!);
  expect(chat.dialog()).toBeUndefined();

  chat.click(thumb);
  expect(chat.dialog()).toBeDefined();
  chat.escape();
  expect(chat.dialog()).toBeUndefined();

  chat.click(thumb);
  chat.click(chat.dialog()!);
  expect(chat.dialog()).toBeUndefined();
});

it("asks in the themed confirm dialog, saying in plain words what clearing keeps and what goes, before clearing", async () => {
  const chat = await mountChat({ mainSession: true });
  const confirmSpy = vi.fn(() => true);
  vi.stubGlobal("confirm", confirmSpy);
  await chat.emit({ ...snapshot, turnId: null, messages: [{ id: "hello", role: "user", text: "Hello" }] });
  vi.mocked(fetch).mockResolvedValue(Response.json({}));
  const newCalls = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/project-chat/new"));
  const ask = () => chat.find((node) => node.attributes.get("role") === "alertdialog");
  const newButton = chat.find(hasClass("project-chat-clear-btn"))!;
  // "Clear chat" on a desktop; the second word is the part a phone's stylesheet hides, leaving "Clear".
  expect(newButton.textContent).toBe("Clear chat");
  expect(newButton.find(byClass("project-chat-new-btn-rest"))!.textContent).toBe(" chat");
  expect(newButton.attributes.get("aria-label")).toBe("Clear chat");
  expect(newButton.attributes.get("title")).toBe("Clear chat: keep this conversation to read, and start the assistant fresh");
  // An eraser, not the plus that opens a new tab.
  expect(newButton.find((node) => node.nodeName === "PATH")!.attributes.get("d")).not.toBe("M8 3.25v9.5M3.25 8h9.5");

  await act(async () => chat.click(newButton));
  expect(ask()?.find(byClass("meridian-confirm-title"))?.textContent).toBe("Clear the chat in Project A?");
  const detail = ask()!.find(byClass("meridian-confirm-detail"))!.textContent;
  expect(detail).toContain("The conversation is kept. It stays at the top of this chat, folded, for you to open and read.");
  expect(detail).toContain("The assistant starts fresh: it does not remember this chat, and it reads the project's guide and work list again.");
  expect(detail).toContain("Your tasks and the project's files are not touched.");
  expect(ask()!.find(byClass("meridian-confirm-ok"))!.textContent).toBe("Clear chat");
  await act(async () => chat.click(ask()!.find(byClass("meridian-confirm-cancel"))!));
  expect(ask()).toBeUndefined();
  expect(newCalls()).toHaveLength(0);

  await act(async () => chat.click(newButton));
  await act(async () => chat.click(ask()!.find(byClass("meridian-confirm-ok"))!));
  expect(ask()).toBeUndefined();
  expect(newCalls()).toHaveLength(1);
  expect(confirmSpy).not.toHaveBeenCalled();
});

it("keeps Clear chat disabled while a turn is running or waiting for approval, saying on the button when it comes back, and clears an empty chat unasked", async () => {
  const chat = await mountChat({ mainSession: true });
  vi.mocked(fetch).mockResolvedValue(Response.json({ ok: true }));
  const newCalls = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/project-chat/new"));
  const button = () => chat.find(hasClass("project-chat-clear-btn"))!;
  const said = [{ id: "hello", role: "user" as const, text: "Hello" }];

  await chat.emit({ ...snapshot, turnId: "turn-1", messages: said });
  expect(button().disabled).toBe(true);
  // In view, not only in the tooltip.
  expect(button().find(byClass("project-chat-clear-btn-when"))!.textContent).toBe("after this reply");
  expect(button().attributes.get("aria-label")).toBe("Clear chat (available after this reply)");
  expect(button().attributes.get("title")).toBe("Clear chat is available after this reply");
  await act(async () => chat.click(button()));
  expect(chat.find((node) => node.attributes.get("role") === "alertdialog")).toBeUndefined();
  expect(newCalls()).toHaveLength(0);

  await chat.emit({ type: "turn", turnId: "turn-1", state: "finished" });
  expect(button().disabled).toBe(false);
  expect(button().find(byClass("project-chat-clear-btn-when"))).toBeUndefined();
  await chat.emit({ ...snapshot, turnId: null, messages: said, permission: { id: "p", title: "Allow?", options: [] } });
  expect(button().disabled).toBe(true);
  expect(button().textContent).toBe("Clear chatafter this reply");

  // An empty conversation has nothing to archive: no question is asked.
  await chat.emit({ ...snapshot, turnId: null, messages: [] });
  expect(button().disabled).toBe(false);
  await act(async () => chat.click(button()));
  expect(chat.find((node) => node.attributes.get("role") === "alertdialog")).toBeUndefined();
  expect(newCalls()).toHaveLength(1);
});

const contextAt = (percent: number) => ({
  used: percent * 2_000, window: 200_000, basis: "gauge" as const, model: "codex:gpt", at: "2026-01-01T00:00:00.000Z",
});

it("runs the one Clear chat action, with its confirmation, from the header, the right-click menu, the ring's detail and the amber line", async () => {
  forgetClearChatNudges();
  const chat = await mountMainWorkspace();
  const said = [{ id: "hello", role: "user" as const, text: "Hello" }];
  const full = () => chat.emitMain({ ...snapshot, turnId: null, models: [{ id: "codex:gpt", label: "Codex · GPT" }], messages: said, context: contextAt(83) });
  await full();
  const newCalls = () => chat.requests.filter(({ url }) => url.endsWith("/project-chat/new"));
  const ask = () => chat.find((node) => node.attributes.get("role") === "alertdialog");
  const byTestId = (id: string) => (node: TestNode) => node.attributes.get("data-testid") === id;
  const isButton = (text: string) => (node: TestNode) => node.nodeName === "BUTTON" && node.textContent === text;

  const entries: Array<() => Promise<unknown> | void> = [
    () => chat.click(chat.find(hasClass("project-chat-clear-btn"))!),
    async () => {
      const shell = chat.find(byClass("project-chat-shell"))!;
      await chat.fire(shell, "onContextMenu", { target: shell.find(byLabel("Conversation"))!, button: 2, clientX: 10, clientY: 10 });
      const item = chat.find((node) => node.attributes.get("role") === "menuitem" && node.textContent === "Clear chat…")!;
      expect(item.attributes.get("aria-disabled")).toBeUndefined();
      return chat.click(item);
    },
    async () => {
      await chat.click(chat.find(byTestId("context-ring"))!);
      const inDetail = chat.find(byTestId("context-ring-clear"))!;
      expect(inDetail.textContent).toBe("Clear chat");
      expect(chat.find(byTestId("context-ring-headline"))!.textContent).toBe("83% used");
      await chat.click(inDetail);
      // The detail steps aside for the question.
      expect(chat.find(byTestId("context-ring-panel"))).toBeUndefined();
    },
    () => chat.click(chat.find(byTestId("clear-chat-nudge"))!.find(isButton("Clear chat"))!),
  ];
  for (const [index, enter] of entries.entries()) {
    await enter();
    // The same question each time, and nothing is cleared until it is answered.
    expect(ask()?.find(byClass("meridian-confirm-title"))?.textContent).toBe("Clear the chat in Project A?");
    expect(newCalls()).toHaveLength(index);
    await act(async () => chat.click(ask()!.find(byClass("meridian-confirm-ok"))!));
    expect(ask()).toBeUndefined();
    expect(newCalls()).toHaveLength(index + 1);
    expect(newCalls().at(-1)!.body).toMatchObject({ project: "project-a" });
    // The chat fills again, for the next way in.
    await chat.tickPoll();
    await full();
  }

  // The cleared chat: no reading, so an empty ring, no percent anywhere and no amber line.
  await chat.emitMain({ ...snapshot, turnId: null, messages: [], context: null, earlier: [{ id: "e-1", endedAt: "2026-03-04T15:42:00.000Z", messageCount: 1 }] });
  expect(chat.find(byTestId("context-ring"))!.attributes.get("data-level")).toBe("unknown");
  expect(chat.find(byTestId("context-ring"))!.attributes.get("data-percent")).toBe("");
  expect(chat.find(byTestId("clear-chat-nudge"))).toBeUndefined();
});

it("suggests clearing once a Project Chat passes 75%, again at 90% after a dismissal, never while a reply runs, and anew after a clear", async () => {
  forgetClearChatNudges();
  const chat = await mountChat({ mainSession: true });
  vi.mocked(fetch).mockResolvedValue(Response.json({}));
  const said = [{ id: "hello", role: "user" as const, text: "Hello" }];
  const line = () => chat.find((node) => node.attributes.get("data-testid") === "clear-chat-nudge");
  const at = (percent: number, patch: Partial<typeof snapshot> = {}) =>
    chat.emit({ ...snapshot, turnId: null, messages: said, context: contextAt(percent), ...patch });

  await at(74);
  expect(line()).toBeUndefined();
  await at(75);
  expect(line()!.find((node) => node.nodeName === "SPAN")!.textContent)
    .toBe("This chat is 75% full. Clear it to start fresh; the conversation is kept.");
  expect(line()!.attributes.get("role")).toBe("status");
  await at(78);
  expect(line()!.textContent).toContain("This chat is 78% full.");

  // Never while a reply is running or an approval is asked; it is back when the reply ends.
  await at(78, { turnId: "turn-1" });
  expect(line()).toBeUndefined();
  await at(78, { permission: { id: "p", title: "Allow?", options: [] } });
  expect(line()).toBeUndefined();
  await at(78);
  expect(line()).toBeDefined();

  // Dismissed: gone for this session of the chat, whatever the reading does below 90%.
  await chat.click(line()!.find(byLabel("Dismiss"))!);
  expect(line()).toBeUndefined();
  await at(60);
  await at(89);
  expect(line()).toBeUndefined();
  // Once more at 90%, and dismissing that is final for the session.
  await at(90);
  expect(line()!.textContent).toContain("This chat is 90% full.");
  await chat.click(line()!.find(byLabel("Dismiss"))!);
  await at(99);
  expect(line()).toBeUndefined();
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/project-chat/new"))).toHaveLength(0);

  // A cleared chat is a new session of the chat: it is suggested again when that one fills.
  const earlier = [{ id: "e-1", endedAt: "2026-03-04T15:42:00.000Z", messageCount: 1 }];
  await at(40, { earlier });
  expect(line()).toBeUndefined();
  await at(76, { earlier });
  expect(line()!.textContent).toContain("This chat is 76% full.");
});

it("offers a task no Clear chat anywhere: its ring's detail says in one line how a task gets a fresh session", async () => {
  forgetClearChatNudges();
  const chat = await mountChat();
  await chat.emit({ ...snapshot, turnId: null, messages: [{ id: "hello", role: "user", text: "Hello" }], context: contextAt(83) });
  const byTestId = (id: string) => (node: TestNode) => node.attributes.get("data-testid") === id;
  expect(chat.find(hasClass("project-chat-clear-btn"))).toBeUndefined();
  expect(chat.find(byTestId("clear-chat-nudge"))).toBeUndefined();
  await chat.click(chat.find(byTestId("context-ring"))!);
  expect(chat.find(byTestId("context-ring-headline"))!.textContent).toBe("83% used");
  expect(chat.find(byTestId("context-ring-clear"))).toBeUndefined();
  expect(chat.find(byTestId("context-ring-task-note"))!.textContent)
    .toBe("A task keeps one conversation. For a fresh session, change its model.");
});

it("lists a chat's earlier sessions above the conversation and reads one from the Bridge when it is opened", async () => {
  const chat = await mountChat({ mainSession: true });
  const earlier = [
    { id: "e-1", endedAt: "2026-03-04T15:42:00.000Z", messageCount: 2, model: "codex:gpt" },
    { id: "e-2", endedAt: "2026-03-05T09:00:00.000Z", messageCount: 1 },
  ];
  await chat.emit({ ...snapshot, turnId: null, messages: [], earlier });
  const toggles = () => findAllNodes(chat.find(byClass("project-chat-earlier"))!, (node) =>
    node.attributes.get("class") === "project-chat-earlier-toggle" && node.attributes.has("aria-expanded"));
  // Oldest first, folded, above the empty conversation's greeting.
  expect(toggles().map((node) => node.attributes.get("aria-expanded"))).toEqual(["false", "false"]);
  expect(toggles()[0]!.textContent).toMatch(/^Earlier session · ended .+ · 2 messages$/);
  expect(toggles()[1]!.textContent).toMatch(/^Earlier session · ended .+ · 1 message$/);
  const reading = chat.find(byClass("project-chat-reading"))!.textContent;
  expect(reading.indexOf("Earlier session")).toBeLessThan(reading.indexOf("Ask the PM anything"));
  expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("/project-chat/earlier"))).toBe(false);

  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ok: true, messages: [
    { id: "old-u", role: "user", text: "What did we decide?" },
    { id: "old-a", role: "assistant", text: "To ship on Friday." },
  ] }));
  await act(async () => chat.click(toggles()[0]!));
  const read = vi.mocked(fetch).mock.calls.map(([url]) => String(url)).filter((url) => url.includes("/project-chat/earlier"));
  expect(read).toHaveLength(1);
  expect(read[0]).toContain("project=project-a");
  expect(read[0]).toContain("id=e-1");
  expect(read[0]).not.toContain("session=");
  expect(toggles()[0]!.attributes.get("aria-expanded")).toBe("true");
  const body = chat.find(byClass("project-chat-earlier-body"))!;
  expect(body.textContent).toContain("What did we decide?");
  expect(body.textContent).toContain("To ship on Friday.");
  expect(body.textContent).toContain("End of earlier session · Hide");

  // Folding and opening again reads nothing twice; a new snapshot without the list removes it.
  await act(async () => chat.click(toggles()[0]!));
  expect(chat.find(byClass("project-chat-earlier-body"))).toBeUndefined();
  await act(async () => chat.click(toggles()[0]!));
  expect(chat.find(byClass("project-chat-earlier-body"))!.textContent).toContain("To ship on Friday.");
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/project-chat/earlier"))).toHaveLength(1);

  // A session that cannot be read says so and offers another try.
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: "That earlier session is not available." }, { status: 404 }));
  await act(async () => chat.click(toggles()[1]!));
  expect(chat.find(byClass("project-chat-earlier-note project-chat-earlier-error"))!.textContent).toContain("Try again");

  await chat.emit({ ...snapshot, turnId: null, messages: [] });
  expect(chat.find(byClass("project-chat-earlier"))).toBeUndefined();
});

it("previews a pasted image in the composer, opens it full size, and releases its object URL", async () => {
  let made = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:shot-${++made}`);
  const revoked = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const chat = await mountChat();
  await chat.emit({ ...snapshot, turnId: null });

  chat.paste(new File(["png"], "shot.png", { type: "image/png" }));
  const preview = chat.find(byClass("project-chat-composer-thumb"))!;
  expect(preview.find(isImg)?.attributes.get("src")).toBe("blob:shot-1");
  chat.click(preview.find((node) => node.nodeName === "BUTTON")!);
  expect(chat.dialog()?.find(isImg)?.attributes.get("src")).toBe("blob:shot-1");
  chat.escape();

  chat.click(chat.find(byLabel("Remove shot.png"))!);
  expect(chat.find(byClass("project-chat-composer-thumb"))).toBeUndefined();
  expect(revoked).toHaveBeenCalledWith("blob:shot-1");

  chat.paste(new File(["png"], "again.png", { type: "image/png" }));
  expect(chat.find(byClass("project-chat-composer-thumb"))?.find(isImg)?.attributes.get("src")).toBe("blob:shot-2");
  expect(revoked).not.toHaveBeenCalledWith("blob:shot-2");
  act(() => root?.unmount());
  root = undefined;
  expect(revoked).toHaveBeenCalledWith("blob:shot-2");
});

it("shows each tool call as its own compact row and reveals one call's output only on click", async () => {
  const chat = await mountChat();
  await chat.emit({
    ...snapshot,
    turnId: null,
    messages: [
      { id: "t1", role: "tool", title: "Read: C:/projects/app/apps/ui/src/chat/ProjectChat.tsx", status: "completed", text: "line 1\nline 2", durationMs: 420 },
      { id: "t2", role: "tool", title: "Bash: git status -sb", status: "completed", text: "$ git status -sb\n## main", durationMs: 72_000 },
      { id: "t3", role: "tool", title: "Bash: pnpm test", status: "failed", text: "1 failed", durationMs: 9_400 },
      { id: "t4", role: "tool", title: "Grep", status: "running", text: "" },
      { id: "a1", role: "assistant", text: "All clean." },
    ],
  });

  // Every call is readable without a click: no summary card, one row each, in order.
  const rows = [] as string[];
  chat.find((node) => {
    if (node.attributes.get("class") === "project-chat-activity-item") {
      rows.push(`${node.attributes.get("data-status")}|${node.textContent}`);
    }
    return false;
  });
  expect(rows).toEqual([
    "completed|Readdonechat/ProjectChat.tsx0.4s",
    "completed|Bashdonegit status -sb1m 12s",
    "failed|Bashfailedpnpm test9.4s",
    "running|Greprunning",
  ]);
  expect(chat.text()).not.toContain("tool calls");
  expect(chat.find(byClass("project-chat-tool-summary"))).toBeUndefined();
  // Output stays out of the transcript until its row is clicked.
  expect(chat.text()).not.toContain("$ git status -sb");
  expect(chat.text()).toContain("All clean.");

  // A call with nothing to show is a plain line, not a button.
  const grep = chat.find((node) => node.attributes.get("class") === "project-chat-activity-line" && node.textContent.includes("Grep"))!;
  expect(grep.nodeName).toBe("DIV");

  // Clicking one row shows that call's output inline, and only that call's.
  const bashRow = chat.find((node) => node.nodeName === "BUTTON" && node.textContent.includes("git status"))!;
  expect(bashRow.attributes.get("aria-expanded")).toBe("false");
  chat.click(bashRow);
  expect(bashRow.attributes.get("aria-expanded")).toBe("true");
  expect(chat.find(byClass("project-chat-tool-output"))!.textContent).toContain("$ git status -sb");
  expect(chat.text()).not.toContain("line 1");
  chat.click(bashRow);
  expect(chat.find(byClass("project-chat-tool-output"))).toBeUndefined();
});

it("keeps a long run of tool calls to the rows it renders and adds more on request", async () => {
  const chat = await mountChat();
  const tools = Array.from({ length: 160 }, (_, index) => (
    { id: `t${index}`, role: "tool" as const, title: `Read: file-${index}.ts`, status: "completed", text: "" }
  ));
  await chat.emit({ ...snapshot, turnId: null, messages: tools });
  const count = () => {
    let rows = 0;
    chat.find((node) => { if (node.attributes.get("class") === "project-chat-activity-item") rows++; return false; });
    return rows;
  };
  // A settled run starts at its first rows; the rest wait behind one line at the end.
  expect(count()).toBe(150);
  expect(chat.text()).toContain("file-0.ts");
  expect(chat.text()).not.toContain("file-155.ts");
  const more = chat.find((node) => node.nodeName === "BUTTON" && node.textContent === "Show 10 more lines (10 not shown)")!;
  chat.click(more);
  expect(count()).toBe(160);
  expect(chat.text()).toContain("file-159.ts");
});

it("renders attached non-image file chips on sent user messages", async () => {
  const chat = await mountChat();
  await chat.emit({
    ...snapshot,
    turnId: null,
    messages: [{
      id: "u1",
      role: "user",
      text: "Check this log",
      files: [{ name: "bridge.log", mediaType: "text/plain" }],
    }],
  });
  expect(chat.find(byClass("project-chat-file-chip"))?.textContent).toBe("bridge.log");
  expect(chat.find(byClass("project-chat-plain"))?.textContent).toBe("Check this log");
});

it("marks a message the CLI refused mid-turn, so the refusal is still there on reopening the chat", async () => {
  const chat = await mountChat();
  await chat.emit({
    ...snapshot,
    turnId: null,
    messages: [
      { id: "u1", role: "user", text: "start" },
      { id: "u2", role: "user", text: "and this too", status: "refused" },
    ],
  });
  expect(chat.find(byClass("project-chat-refused"))?.textContent).toBe("Not delivered: the CLI did not take this message mid-turn. Send it again.");
});

it("shows Meridian's own lines in a transcript, and marks one that reports a failure", async () => {
  const chat = await mountChat();
  await chat.emit({
    ...snapshot,
    turnId: null,
    messages: [
      { id: "u1", role: "user", text: "add the file" },
      { id: "n1", role: "notice", text: "Committed 1 file." },
      { id: "n2", role: "notice", status: "failed", text: "This reply's changes could not be committed: hook says no" },
      { id: "n3", role: "notice", status: "started", text: "Starting parallel wave (2 steps): 2. Part A · 3. Part B." },
    ],
  });
  // A line that says work has begun carries its own status, which is what keeps the finished tick off it.
  const started = (node: Parameters<ReturnType<typeof byClass>>[0]) => byClass("project-chat-record")(node) && node.attributes.get("data-status") === "started";
  expect(chat.find(started)?.textContent).toBe("Starting parallel wave (2 steps): 2. Part A · 3. Part B.");
  const failed = (node: Parameters<ReturnType<typeof byClass>>[0]) => byClass("project-chat-record")(node) && node.attributes.get("data-status") === "failed";
  expect(chat.find(byClass("project-chat-record"))?.textContent).toBe("Committed 1 file.");
  expect(chat.find(byClass("project-chat-record"))?.attributes.get("data-status")).toBeUndefined();
  expect(chat.find(failed)?.textContent).toBe("This reply's changes could not be committed: hook says no");
});

it("denotes model switches inline in the transcript and keeps prior assistant messages attributed to their model", async () => {
  const chat = await mountChat();
  await chat.emit({
    ...snapshot,
    turnId: null,
    model: "codex:gpt-6.2-sol",
    messages: [
      { id: "u1", role: "user", text: "first" },
      { id: "a1", role: "assistant", model: "claude:claude-opus-5-5", text: "from claude" },
      { id: "sw1", role: "notice", status: "model", model: "codex:gpt-6.2-sol", text: "Switched to Codex · GPT-6.2 Sol" },
      { id: "u2", role: "user", text: "second" },
      { id: "a2", role: "assistant", model: "codex:gpt-6.2-sol", text: "from codex" },
    ],
  });
  const divider = chat.find(byClass("project-chat-model-switch"));
  expect(divider?.attributes.get("role")).toBe("status");
  expect(divider?.textContent).toBe("Switched to Codex · GPT-6.2 Sol");
  expect(divider?.find(byClass("project-chat-provider-icon"))?.attributes.get("data-provider")).toBe("codex");
  expect(chat.find(byClass("project-chat-record"))).toBeUndefined();

  const headings: string[] = [];
  const collectHeadings = (node: Parameters<ReturnType<typeof byClass>>[0]) => {
    if (node.tagName === "H4") headings.push(node.textContent);
    for (const child of node.children) collectHeadings(child);
  };
  collectHeadings(chat.find(byClass("project-chat-reading"))!);
  expect(headings).toEqual(["Claude", "Codex"]);
});

async function mountMainWorkspace(opts: {
  tasks?: object[];
  tasksByProject?: Record<string, object[]>;
  status?: object | ((projectKey: string, sessionId: string) => object);
  projects?: Array<{ key: string; name: string; folder: string; pinned?: boolean; order?: number; permanent?: boolean; hidden?: boolean; retired?: boolean }>;
  sessionsByProject?: Record<string, object[]>;
  initialStorage?: Record<string, string>;
  pickFolder?: string | null;
  projectsFolderError?: string;
  /** The Bridge's saved starting answer for existing folders (an install that kept its earlier behaviour). */
  starterDocsForExisting?: boolean;
  scaffoldError?: string;
  githubStatus?: { installed: boolean; authenticated: boolean; username?: string; host?: string; error?: string };
  githubRepos?: Array<{ name: string; nameWithOwner: string; url: string; isPrivate: boolean; updatedAt: string; description?: string }>;
  cloneError?: string;
  onPrRequest?: (body: unknown) => Promise<Response> | Response;
  onDoneRequest?: (body: unknown) => Promise<Response> | Response;
  onSendRequest?: (body: unknown) => Promise<Response> | Response;
  onSessionsRequest?: (projectKey: string, headers: Headers) => Promise<Response> | Response;
  reviewSnapshot?: Record<string, unknown>;
  /** A phone-width window: the query that asks for one matches. */
  phone?: boolean;
} = {}) {
  fixture.mounted = true;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  const document = Object.assign(new EventTarget(), {
    nodeType: 9,
    body: undefined as unknown as TestNode,
    createElement: (tag: string) => new TestNode(document, tag.toUpperCase()),
    createElementNS: (_ns: string, tag: string) => new TestNode(document, tag.toUpperCase()),
    createTextNode: (text: string) => Object.assign(new TestNode(document, "#text", 3), { nodeValue: text }),
  });
  document.body = new TestNode(document, "BODY");
  const motion = Object.assign(new EventTarget(), { matches: false });
  const phoneWidth = Object.assign(new EventTarget(), { matches: true });
  const window = Object.assign(new EventTarget(), {
    document, HTMLIFrameElement: class {}, ...(opts.phone ? { innerWidth: 384, innerHeight: 832 } : {}),
    matchMedia: (query: string) => (opts.phone && query === PHONE_QUERY ? phoneWidth : motion),
  });
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("HTMLElement", TestNode);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const storage = new Map<string, string>(Object.entries(opts.initialStorage ?? {}));
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
    removeItem: (key: string) => { storage.delete(key); },
  });
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => {});

  const requests: Array<{ url: string; body?: unknown }> = [];
  const transportCalls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const projectsList = [...(opts.projects ?? [{ key: "project-a", name: "Project A", folder: "C:/Projects/A" }])];
  vi.spyOn(getTransport(), "call").mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    transportCalls.push({ command, args });
    if (command === "pick_folder") {
      return { folder: opts.pickFolder ?? null } as never;
    }
    if (command === "projects_set_pinned") {
      const folder = typeof args?.folder === "string" ? args.folder : "";
      const pinned = Boolean(args?.pinned);
      const target = projectsList.find((p) => p.folder === folder);
      if (target) (target as { pinned?: boolean }).pinned = pinned;
      return { ok: true } as never;
    }
    if (command === "projects_set_order") {
      const order = Array.isArray(args?.order) ? args.order.filter((item): item is string => typeof item === "string") : [];
      order.forEach((folder, index) => {
        const target = projectsList.find((p) => p.folder === folder);
        if (target) (target as { order?: number }).order = index;
      });
      return { ok: true } as never;
    }
    if (command === "project_scaffold") {
      if (opts.scaffoldError) throw new Error(opts.scaffoldError);
      const name = typeof args?.name === "string" ? args.name : "New Project";
      const folder = typeof args?.folder === "string" ? args.folder : `C:\\Projects\\${name}`;
      const key = name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
      const created = { key, name, folder };
      if (!projectsList.some((p) => p.key === key)) projectsList.push(created);
      return created as never;
    }
    return undefined as never;
  });
  let writer!: ReadableStreamDefaultController<Uint8Array>;
  const streamBody = new ReadableStream<Uint8Array>({ start: (controller) => { writer = controller; } });
  const mainSession = {
    id: "main", title: "Project chat", model: "codex:gpt", provider: "codex", kind: "project-chat",
    branch: null, folder: null, running: false, commits: 0, pr: null, landed: false, messageCount: 0, createdAt: null, updatedAt: null,
  };
  const createdSession = {
    id: "task-1", title: "shot.png", model: "codex:gpt", provider: "codex", kind: "task",
    branch: "task/shot-1", folder: "C:/Tasks/project-a/shot-1", running: false, commits: 0, pr: null, landed: false,
    createdAt: "2026-12-06T00:00:00.000Z", updatedAt: "2026-12-06T00:00:00.000Z",
  };
  let reviewWriter!: ReadableStreamDefaultController<Uint8Array>;
  let taskWriter!: ReadableStreamDefaultController<Uint8Array>;
  let firstStreamUsed = false;
  let liveSessions: Array<Record<string, unknown>> = [mainSession, ...(opts.tasks as Array<Record<string, unknown>> ?? [])];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    requests.push({ url, body });
    if (url.endsWith("/github/status")) {
      return Response.json(opts.githubStatus ?? { installed: true, authenticated: true, username: "octocat", host: "github.com" });
    }
    if (url.includes("/github/repos")) {
      return Response.json({ repos: opts.githubRepos ?? [] });
    }
    if (url.endsWith("/github/clone")) {
      if (opts.cloneError) {
        return new Response(JSON.stringify({ error: opts.cloneError }), { status: 400 });
      }
      const reqBody = body as { repo: string; parentFolder?: string; name?: string };
      const derived = reqBody.name || reqBody.repo.split(/[/:]/).filter(Boolean).at(-1)?.replace(/\.git$/, "") || "cloned";
      const parent = reqBody.parentFolder || PROJECTS_FOLDER;
      const folder = `${parent.replace(/[\\/]+$/, "")}\\${derived}`;
      const key = derived.toLowerCase().replace(/[^a-z0-9]+/g, "-");
      const created = { key, name: derived, folder };
      if (!projectsList.some((p) => p.key === key)) projectsList.push(created);
      return Response.json(created);
    }
    if (url.endsWith("/projects/starter-docs")) {
      // Which files an add would write, and whether the choice starts ticked for an existing folder.
      if (init?.method === "PUT") {
        savedStarterAnswers.push((body as { existingFolders: boolean }).existingFolders);
        return Response.json({ existingFolders: (body as { existingFolders: boolean }).existingFolders, files: ["AGENTS.md", ".gitignore"], custom: false });
      }
      return Response.json({ existingFolders: opts.starterDocsForExisting === true, files: ["AGENTS.md", ".gitignore"], custom: false });
    }
    if (url.endsWith("/projects/folder")) {
      // The Bridge's projects folder setting: the dialog builds every new project's path from it.
      if (opts.projectsFolderError) return new Response(JSON.stringify({ error: opts.projectsFolderError }), { status: 503 });
      return Response.json({ folder: PROJECTS_FOLDER, defaultFolder: PROJECTS_FOLDER, saved: false });
    }
    if (url.endsWith("/projects")) {
      return Response.json(projectsList);
    }
    if (url.endsWith("/dialog/pick-folder")) {
      return Response.json({ folder: opts.pickFolder ?? null });
    }
    if (url.endsWith("/projects/scaffold")) {
      if (opts.scaffoldError) {
        return new Response(JSON.stringify({ error: opts.scaffoldError }), { status: 400 });
      }
      const reqBody = body as { name?: string; folder?: string };
      const name = reqBody.name ?? "New Project";
      const folder = reqBody.folder ?? `C:\\Projects\\${name}`;
      const key = name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
      const created = { key, name, folder };
      if (!projectsList.some((p) => p.key === key)) projectsList.push(created);
      return Response.json(created);
    }
    if (url.includes("/project-chat/sessions")) {
      const parsed = new URL(url, "http://localhost");
      const projKey = parsed.searchParams.get("project") ?? "";
      if (opts.onSessionsRequest) {
        return await opts.onSessionsRequest(projKey, new Headers(init?.headers));
      }
      if (opts.tasksByProject) {
        return Response.json({ sessions: [mainSession, ...(opts.tasksByProject[projKey] ?? [])] });
      }
      const custom = opts.sessionsByProject?.[projKey];
      return Response.json({ sessions: custom ?? liveSessions });
    }
    if (url.includes("/project-chat/status") && opts.status) {
      if (typeof opts.status === "function") {
        const parsed = new URL(url, "http://localhost");
        return Response.json(opts.status(
          parsed.searchParams.get("project") ?? "",
          parsed.searchParams.get("session") ?? "",
        ));
      }
      return Response.json(opts.status);
    }
    if (url.endsWith("/project-chat/pr") && opts.onPrRequest) {
      return await opts.onPrRequest(body);
    }
    if (url.includes("/review/settings")) {
      return Response.json({
        rankedModels: [],
        excludeAuthorProvider: true,
        verifyUiByDefault: true,
        instructions: "",
      });
    }
    if (url.includes("/project-chat/review/stream") && opts.reviewSnapshot) {
      const line = JSON.stringify({ type: "snapshot", snapshot: opts.reviewSnapshot }) + "\n";
      const reviewStream = new ReadableStream<Uint8Array>({
        // Left open, like the Bridge's: a stream that ends is reopened by the page.
        start(controller) {
          reviewWriter = controller;
          controller.enqueue(new TextEncoder().encode(line));
        },
      });
      return new Response(reviewStream, { headers: { "Content-Type": "application/x-ndjson" } });
    }
    if (url.includes("/project-chat/review") && opts.reviewSnapshot) {
      if (url.endsWith("/review/start")) {
        return Response.json({ ok: true, reviewId: "fake-review", model: opts.reviewSnapshot.suggestedModel });
      }
      return Response.json(opts.reviewSnapshot);
    }
    if (url.includes("/project-chat/stream")) {
      if (!firstStreamUsed && !url.includes("session=")) {
        firstStreamUsed = true;
        return new Response(streamBody);
      }
      return new Response(new ReadableStream<Uint8Array>({ start(controller) {
        taskWriter = controller;
      } }));
    }
    if (url.endsWith("/project-chat/session/create")) {
      const req = body as { title?: string; projectChat?: boolean; draft?: boolean; prompt?: string; model?: string } | undefined;
      const made = req?.projectChat
        ? {
          id: "chat-new", title: req.title ?? "Chat 2", model: req.model ?? "codex:gpt", provider: "codex",
          kind: "project-chat", branch: null, folder: null, running: false, commits: 0, pr: null, landed: false,
          messageCount: 0, createdAt: "2026-12-06T00:02:00.000Z", updatedAt: "2026-12-06T00:02:00.000Z",
        }
        : req?.draft
          ? {
            id: "draft-new", title: req.title ?? "Draft task", model: req.model ?? "codex:gpt", provider: "codex",
            kind: "task", branch: null, folder: null, running: false, commits: 0, pr: null, landed: false,
            draft: true, draftPrompt: req.prompt ?? "",
            messageCount: 0, createdAt: "2026-12-06T00:03:00.000Z", updatedAt: "2026-12-06T00:03:00.000Z",
          }
          : { ...createdSession, title: req?.title?.trim() || "New task" };
      liveSessions = [...liveSessions, made];
      return Response.json({ ok: true, session: made });
    }
    if (url.endsWith("/project-chat/session/draft")) {
      const req = body as { session?: string; title?: string; prompt?: string; model?: string } | undefined;
      let updated: Record<string, unknown> | undefined;
      liveSessions = liveSessions.map((s) => {
        if (s.id !== req?.session) return s;
        updated = {
          ...s,
          ...(req?.title !== undefined ? { title: req.title } : {}),
          ...(req?.prompt !== undefined ? { draftPrompt: req.prompt } : {}),
          ...(req?.model !== undefined ? { model: req.model } : {}),
        };
        return updated;
      });
      return Response.json({ ok: true, session: updated });
    }
    if (url.endsWith("/project-chat/session/start")) {
      const req = body as { session?: string; title?: string; prompt?: string; model?: string } | undefined;
      let started: Record<string, unknown> | undefined;
      liveSessions = liveSessions.map((s) => {
        if (s.id !== req?.session) return s;
        const { draft: _d, draftPrompt: _p, ...rest } = s;
        started = {
          ...rest,
          ...(req?.title !== undefined ? { title: req.title } : {}),
          ...(req?.model !== undefined ? { model: req.model } : {}),
          branch: `task/${String(s.id)}`,
          folder: `C:/Tasks/project-a/${String(s.id)}`,
          running: Boolean(req?.prompt?.trim()),
        };
        return started;
      });
      return Response.json({ ok: true, session: started });
    }
    if (url.endsWith("/project-chat/session/close")) {
      const id = (body as { session?: string } | undefined)?.session;
      liveSessions = liveSessions.filter((s) => s.id !== id);
      return Response.json({ ok: true });
    }
    if (url.endsWith("/project-chat/session/done")) {
      if (opts.onDoneRequest) {
        return await opts.onDoneRequest(body);
      }
      const req = body as { project?: string; session?: string; done?: boolean } | undefined;
      if (req?.session && typeof req.done === "boolean") {
        liveSessions = liveSessions.map((s) => s.id === req.session ? { ...s, done: req.done } : s);
        if (req.project && opts.sessionsByProject?.[req.project]) {
          opts.sessionsByProject[req.project] = opts.sessionsByProject[req.project]!.map((s) =>
            (s as { id?: string }).id === req.session ? { ...s, done: req.done } : s,
          );
        }
      }
      return Response.json({ ok: true });
    }
    if (url.endsWith("/project-chat/send")) {
      if (opts.onSendRequest) return await opts.onSendRequest(body);
      return Response.json({ ok: true });
    }
    return Response.json({ ok: true });
  }));

  let renders = 0;
  const container = document.createElement("div");
  root = createRoot(container as unknown as HTMLElement);
  await act(async () => root?.render(
    <Profiler id="workspace" onRender={() => { renders++; }}>
      <ProjectChat mode="main" onClose={() => {}} />
    </Profiler>,
  ));
  // Flush the main conversation snapshot so the workspace learns available models.
  await act(async () => {
    writer.enqueue(new TextEncoder().encode(JSON.stringify({
      ...snapshot,
      turnId: null,
      models: [{ id: "codex:gpt", label: "Codex · GPT" }],
    }) + "\n"));
  });

  const fire = async (node: TestNode, handler: string, event: object = {}) => act(async () => {
    const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"))!;
    await (node as unknown as Record<string, Record<string, (event: object) => unknown>>)[key]![handler]!(
      { target: node, currentTarget: node, preventDefault() {}, stopPropagation() {}, ...event });
  });
  const find = (predicate: (node: TestNode) => boolean) => container.find(predicate) ?? document.body.find(predicate);
  const findAll = (predicate: (node: TestNode) => boolean) => {
    const out: TestNode[] = [];
    const walk = (node: TestNode) => {
      if (predicate(node)) out.push(node);
      for (const child of node.children) walk(child);
    };
    walk(container);
    walk(document.body);
    return out;
  };

  return {
    find,
    findAll,
    storage,
    requests,
    transportCalls,
    projectsList,
    document,
    window,
    renders: () => renders,
    fire,
    setSessions: (next: Array<Record<string, unknown>>) => { liveSessions = next; },
    emitMain: (event: object) => act(async () => { writer.enqueue(new TextEncoder().encode(JSON.stringify(event) + "\n")); }),
    emitTask: (event: object) => act(async () => { taskWriter.enqueue(new TextEncoder().encode(JSON.stringify(event) + "\n")); }),
    emitReview: (event: object) => act(async () => { reviewWriter.enqueue(new TextEncoder().encode(JSON.stringify(event) + "\n")); }),
    tickPoll: () => act(async () => { await vi.advanceTimersByTimeAsync(4000); }),
    click: (node: TestNode) => fire(node, "onClick"),
    submit: (node: TestNode) => fire(node, "onSubmit"),
    changeInput: (node: TestNode, value: string) => fire(node, "onChange", { target: { value } }),
    paste: (file: File) => fire(find(mainTextarea)!, "onPaste", { clipboardData: { files: [file] } }),
    changeTextarea: (value: string) => fire(find(mainTextarea)!, "onChange", { target: { value } }),
    escape: () => act(() => { document.dispatchEvent(Object.assign(new Event("keydown"), { key: "Escape" })); }),
    dialog: () => document.body.find((node) => node.attributes.get("role") === "dialog"),
    text: () => container.textContent,
  };
}

it("groups visible steps at the latest member and opens the whole project series from a chip", async () => {
  const task = (id: string, title: string, hour: number, fields: object = {}) => ({
    id, title, kind: "task", model: "codex:gpt", provider: "codex", running: false, commits: 0,
    branch: null, folder: null, pr: null, landed: false, createdAt: null, updatedAt: null,
    lastTurnAt: `2026-12-01T${String(hour).padStart(2, "0")}:00:00Z`, ...fields,
  });
  const alpha = [
    task("first", "Migration 1/10: Prepare", 1, { done: true }),
    task("second", "Migration 2/10: Index", 2, { landed: true, done: false }),
    task("b", "Migration 3b/10: Export", 8, { draft: true, draftDependency: "Waiting for 2/10 to merge" }),
    task("a", "Migration 3a/10: Import", 3, { draft: true }),
    task("four", "Migration 4/10: Verify", 4, { running: true }),
    task("five", "Migration 5/10: Check", 7, { commits: 1 }),
    task("ten", "Migration 10/10: Finish", 10),
    task("other", "Independent draft", 6, { draft: true }),
  ];
  const chat = await mountMainWorkspace({
    initialStorage: { "meridian.taskSidebarGroupBy": "status" },
    projects: [{ key: "alpha", name: "Alpha", folder: "/alpha" }, { key: "beta", name: "Beta", folder: "/beta" }],
    tasksByProject: { alpha, beta: [task("b", "Migration 1/10: Elsewhere", 9, { draft: true })] },
  });
  const drafts = () => chat.find(byLabel("Drafts"))!;
  expect(drafts().textContent).toMatch(/Migration: Elsewhere.*Migration: Import.*Migration: Export.*Independent draft/);
  expect(drafts().textContent.match(/3b\/10/g)).toHaveLength(1);

  const pill = (label: string) => chat.findAll(byClass("project-chat-filter-pill")).find((node) => node.textContent.startsWith(label))!;
  const titles = () => chat.findAll(byClass("project-chat-session-title")).map((node) => node.textContent);
  const groupedDrafts = ["Migration: Elsewhere", "Migration: Import", "Migration: Export", "Independent draft"];
  for (const [label, expected] of [
    ["Active", ["Migration: Verify"]],
    ["Needs you", ["Migration: Check"]],
    ["Idle", ["Migration: Finish"]],
    ["Draft", groupedDrafts],
  ] as const) {
    await chat.click(pill(label));
    expect(titles()).toEqual(expected);
    expect(pill(label).textContent).toBe(label + expected.length);
  }

  // Grouping moves the matching steps together without pulling in hidden siblings.
  for (const grouping of ["Project", "Date", "None", "Status"]) {
    await pickSidebarView(chat, "Grouping", grouping);
    expect(titles()).toEqual(grouping === "Project" ? [...groupedDrafts.slice(1), groupedDrafts[0]] : groupedDrafts);
    expect(pill("Draft").textContent).toBe("Draft4");
  }
  chat.escape();
  Object.assign(chat.window, { innerWidth: 320, innerHeight: 600 });
  const chip = chat.find(byLabel("Show steps for Migration, step 3b/10"))!;
  Object.assign(chip, { getBoundingClientRect: () => ({ top: 520, bottom: 544, left: 30 }) });
  await chat.click(chip);
  const lines = () => chat.dialog()!.children.filter((node) => node.nodeName === "BUTTON");
  expect(lines().map((node) => node.textContent)).toEqual([
    "1/10PrepareDone", "2/10IndexMerged", "3a/10ImportDraft", "3b/10ExportDraft",
    "4/10VerifyWorking", "5/10CheckNeeds you", "10/10FinishIdle",
  ]);
  expect(lines().filter((node) => node.attributes.get("aria-current") === "step")).toEqual([lines()[3]]);
  chat.escape();
  expect(chat.dialog()).toBeUndefined();
  await chat.changeInput(chat.find(byLabel("Filter projects or tasks"))!, "3b/10");
  expect(titles()).toEqual(["Migration: Export"]);
  expect(pill("Draft").textContent).toBe("Draft1");
  expect(drafts().textContent).toContain("Waiting for 2/10 to merge");
  await chat.click(chip);
  expect(lines()).toHaveLength(7);
  Object.assign(alpha[2]!, { draftDependency: "Ready to start" });
  alpha.splice(1, 1);
  await chat.tickPoll();
  expect(lines()).toHaveLength(6);
  expect(drafts().textContent).toContain("Ready to start");
  expect(drafts().textContent).not.toContain("Waiting for");
  expect(chat.dialog()!.textContent).not.toContain("Index");
  await chat.click(lines()[1]!);
  expect(chat.dialog()).toBeUndefined();
  expect(JSON.parse(chat.storage.get("meridian.selectedTask")!)).toMatchObject({ projectKey: "alpha", sessionId: "a" });
  expect(chat.requests.some(({ url }) => url.endsWith("/session/start"))).toBe(false);
});

it("leaves a live task unnamed when Enter submits a prompt, preserving its first line for the branch", async () => {
  const chat = await mountMainWorkspace();
  await chat.click(chat.find(byLabel("New task"))!);
  const input = chat.find(byLabel("Task prompt"))!;
  const text = "Fix the export dialog\nKeep the existing keyboard shortcuts.";
  await chat.changeInput(input, text);
  await chat.fire(input, "onKeyDown", { key: "Enter", nativeEvent: { isComposing: false } });
  expect(chat.requests.find((r) => r.url.endsWith("/project-chat/session/create"))?.body).toEqual({
    project: "project-a", title: "", model: "codex:gpt", prompt: "Fix the export dialog",
  });
  const sends = chat.requests.filter((r) => r.url.endsWith("/project-chat/send"));
  expect(sends).toHaveLength(1);
  expect(sends[0]?.body).toMatchObject({ project: "project-a", session: "task-1", text });
});

it("pastes a screenshot into a new task, previews it, and sends it with the first message", async () => {
  let made = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:new-shot-${++made}`);
  const revoked = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const chat = await mountMainWorkspace();

  await chat.click(chat.find(byLabel("New task"))!);
  const prompt = chat.find(byLabel("Task prompt"));
  expect(prompt).toBeDefined();

  // Pasting a screenshot stages a preview and enables Start task even without text.
  await chat.paste(new File(["pngbytes"], "shot.png", { type: "image/png" }));
  const preview = chat.find(byClass("project-chat-composer-thumb"))!;
  expect(preview.find(isImg)?.attributes.get("src")).toBe("blob:new-shot-1");

  // Clicking the thumbnail opens the lightbox; Escape closes the lightbox without cancelling New task.
  await chat.click(preview.find((node) => node.nodeName === "BUTTON")!);
  expect(chat.dialog()?.find(isImg)?.attributes.get("src")).toBe("blob:new-shot-1");
  chat.escape();
  expect(chat.dialog()).toBeUndefined();
  expect(chat.find(byLabel("Task prompt"))).toBeDefined();

  // Removing releases the object URL.
  await chat.click(chat.find(byLabel("Remove shot.png"))!);
  expect(chat.find(byClass("project-chat-composer-thumb"))).toBeUndefined();
  expect(revoked).toHaveBeenCalledWith("blob:new-shot-1");

  // An attachment name can seed the branch without locking the task title.
  await chat.paste(new File(["pngbytes"], "bug.png", { type: "image/png" }));
  await chat.submit(chat.find(byClass("project-chat-composer"))!);

  const createCall = chat.requests.find((r) => r.url.endsWith("/project-chat/session/create"));
  expect(createCall?.body).toMatchObject({ project: "project-a", title: "", prompt: "bug.png", model: "codex:gpt" });
  const sendCall = chat.requests.find((r) => r.url.endsWith("/project-chat/send"));
  expect(sendCall?.body).toMatchObject({
    project: "project-a",
    session: "task-1",
    text: "",
    attachments: [{ name: "bug.png", mediaType: "image/png", base64: btoa("pngbytes") }],
  });
});

it("renders distinct Merging… status and indicator in the task sidebar and active conversation line", async () => {
  fixture.mounted = true;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  const document = Object.assign(new EventTarget(), {
    nodeType: 9,
    body: undefined as unknown as TestNode,
    createElement: (tag: string) => new TestNode(document, tag.toUpperCase()),
    createElementNS: (_ns: string, tag: string) => new TestNode(document, tag.toUpperCase()),
    createTextNode: (text: string) => Object.assign(new TestNode(document, "#text", 3), { nodeValue: text }),
  });
  document.body = new TestNode(document, "BODY");
  const motion = Object.assign(new EventTarget(), { matches: false });
  const window = Object.assign(new EventTarget(), { document, HTMLIFrameElement: class {}, matchMedia: () => motion });
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("HTMLElement", TestNode);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => key === "meridian.selectedTask"
      ? JSON.stringify({ projectKey: "project-a", sessionId: "task-merge" })
      : null,
    setItem: () => {},
  });
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => {});

  let writer!: ReadableStreamDefaultController<Uint8Array>;
  const streamBody = new ReadableStream<Uint8Array>({ start: (controller) => { writer = controller; } });
  const sessions = [
    {
      id: "main", title: "Project chat", model: "codex:gpt", provider: "codex",
      branch: null, folder: null, running: false, commits: 0, pr: null, landed: false, createdAt: null, updatedAt: null,
    },
    {
      id: "task-merge", title: "Ship feature", model: "codex:gpt", provider: "codex",
      branch: "task/ship-1", folder: "C:/Tasks/project-a/ship-1", running: true, merging: true, commits: 2, pr: null, landed: false,
      createdAt: "2026-12-06T00:00:00.000Z", updatedAt: "2026-12-06T00:01:00.000Z",
    },
    {
      id: "task-merge-pr", title: "Ship PR feature", model: "codex:gpt", provider: "codex",
      branch: "task/ship-2", folder: "C:/Tasks/project-a/ship-2", running: true, merging: true, commits: 1,
      pr: { number: 123, url: "https://example.test/o/r/pull/123", state: "open" as const }, landed: false,
      createdAt: "2026-12-06T00:00:00.000Z", updatedAt: "2026-12-06T00:02:00.000Z",
    },
  ];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/projects")) {
      return Response.json([{ key: "project-a", name: "Project A", folder: "C:/Projects/A" }]);
    }
    if (url.includes("/project-chat/sessions")) {
      return Response.json({ sessions });
    }
    if (url.includes("/project-chat/stream")) {
      return new Response(streamBody);
    }
    return Response.json({ ok: true });
  }));

  let renders = 0;
  const container = document.createElement("div");
  root = createRoot(container as unknown as HTMLElement);
  await act(async () => root?.render(
    <Profiler id="workspace" onRender={() => { renders++; }}>
      <ProjectChat mode="main" onClose={() => {}} />
    </Profiler>,
  ));
  await act(async () => {
    writer.enqueue(new TextEncoder().encode(JSON.stringify({
      ...snapshot,
      turnId: "turn-merge",
      models: [{ id: "codex:gpt", label: "Codex · GPT" }],
    }) + "\n"));
  });

  const noPrItem = container.find((node) => node.attributes.get("data-status") === "merging" && node.textContent.includes("Ship feature"));
  expect(noPrItem).toBeDefined();
  const statusIcon = noPrItem!.find((node) => node.attributes.get("class") === "project-chat-task-status");
  expect(statusIcon?.attributes.get("data-kind")).toBe("merging");
  expect(statusIcon?.attributes.get("aria-label")).toBe("Merging…");
  const stand = noPrItem!.find((node) => node.attributes.get("class") === "project-chat-task-stand");
  expect(stand?.attributes.get("data-kind")).toBe("merging");
  expect(stand?.textContent).toBe("Merging…");

  const withPrItem = container.find((node) => node.attributes.get("data-status") === "merging" && node.textContent.includes("Ship PR feature"));
  expect(withPrItem).toBeDefined();
  const prStatusIcon = withPrItem!.find((node) => node.attributes.get("class") === "project-chat-task-status");
  expect(prStatusIcon?.attributes.get("data-kind")).toBe("merging");
  expect(prStatusIcon?.attributes.get("aria-label")).toBe("Merging PR #123…");
  const prStand = withPrItem!.find((node) => node.attributes.get("class") === "project-chat-task-stand");
  expect(prStand?.attributes.get("data-kind")).toBe("merging");
  expect(prStand?.textContent).toBe("Merging PR #123…");

  const workingLine = container.find((node) => node.attributes.get("class") === "project-chat-working");
  expect(workingLine?.attributes.get("data-state")).toBe("merging");
  expect(workingLine?.textContent).toBe("Merging…");
});

it("keeps PR controls in the right-side Pull Request rail, not above the composer, and flags a conflicted PR", async () => {
  const pr = { number: 42, url: "https://example.test/o/r/pull/42", state: "open", base: "main", conflicted: true };
  const task = {
    id: "task-9", title: "Fix rail", model: "codex:gpt", provider: "codex", branch: "task/fix-rail", folder: "C:/Tasks/project-a/fix-rail",
    running: false, commits: 2, pr, landed: false, createdAt: "2026-12-06T00:00:00.000Z", updatedAt: "2026-12-06T00:00:00.000Z",
  };
  const chat = await mountMainWorkspace({
    tasks: [task],
    status: {
      project: { key: "project-a", folder: "C:/Projects/A", branch: "main", uncommitted: [], uncommittedCount: 0, leftBehind: [] },
      task: {
        id: "task-9", title: "Fix rail", branch: "task/fix-rail", folder: task.folder, landed: false, pr,
        commits: [{ sha: "abc1234", subject: "Fix the rail" }], changedFiles: [{ status: "M", path: "rail.ts" }], uncommitted: [],
      },
    },
  });

  // The sidebar row carries a red "!", a conflicted #42 PR pill, and says PR conflict.
  const prPill = chat.find(byClass("project-chat-pr-pill"));
  expect(prPill?.textContent).toBe("#42");
  expect(prPill?.attributes.get("data-state")).toBe("conflict");
  const badge = chat.find(byClass("project-chat-conflict-badge"));
  expect(badge?.attributes.get("aria-label")).toBe("Pull request #42 has merge conflicts");
  expect(badge?.textContent).toBe("!");
  expect(chat.find((node) => node.attributes.get("class") === "project-chat-task-stand" && node.textContent.includes("conflict"))?.textContent).toBe("PR #42 · conflict");

  // Project Chat offers Clear chat; a task does not, because its reviews read its one conversation.
  expect(chat.find(hasClass("project-chat-clear-btn"))?.textContent).toBe("Clear chat");
  // Open the task: no Ship & Merge bar above the composer.
  await chat.click(chat.find((node) => node.attributes.get("class") === "project-chat-session" && node.textContent.includes("Fix rail"))!);
  expect(chat.find(hasClass("project-chat-clear-btn"))).toBeUndefined();
  const isButton = (text: string) => (node: TestNode) =>
    node.nodeName === "BUTTON" && node.textContent === text;
  expect(chat.find(isButton("Ship & Merge"))).toBeUndefined();
  expect(chat.find(isButton("Resolve conflicts"))).toBeUndefined();

  // The rail shows the conflict and offers Resolve conflicts, which asks the Bridge to resolve them.
  await chat.click(chat.find(byLabel("Show task details"))!);
  await act(async () => {});
  const rail = chat.find((node) => node.attributes.get("aria-label") === "Pull Request")!;
  expect(rail).toBeDefined();
  expect(rail.find(byClass("project-chat-pr-conflict"))?.textContent).toContain("Pull request #42 has merge conflicts with main.");
  expect(rail.find(isButton("Merge PR"))).toBeUndefined();
  expect(rail.find((node) => node.nodeName === "A" && node.textContent === "View PR")?.attributes.get("href")).toBe(pr.url);
  await chat.click(rail.find(isButton("Resolve conflicts"))!);
  expect(chat.requests.find((r) => r.url.endsWith("/project-chat/pr"))?.body).toEqual({ project: "project-a", session: "task-9", resolveConflicts: true });
});

it("filters the unified Project Tree in place with task pills, live counts, persistence, and empty states", async () => {
  const mkMain = (running = false, model = "claude:claude-opus-5-5", extra: Record<string, unknown> = {}) => ({
    id: "main", title: "Project chat", model, provider: model.split(":")[0], kind: "project-chat",
    branch: null, folder: null, running, commits: 0, pr: null, landed: false, createdAt: null, updatedAt: null,
    ...extra,
  });
  const mkTask = (id: string, title: string, opts: { running?: boolean; merging?: boolean; done?: boolean; pr?: Record<string, unknown> | null } = {}) => ({
    id, title, model: "codex:gpt", provider: "codex", kind: "task",
    branch: `task/${id}`, folder: `C:/Tasks/${id}`, running: Boolean(opts.running), merging: Boolean(opts.merging),
    commits: 1, pr: opts.pr ?? null, landed: false, done: Boolean(opts.done),
    createdAt: "2026-12-06T00:00:00.000Z", updatedAt: "2026-12-06T00:00:00.000Z",
  });

  const chat = await mountMainWorkspace({
    projects: [
      { key: "alpha", name: "Alpha", folder: "C:/Projects/Alpha" },
      { key: "beta", name: "Beta", folder: "C:/Projects/Beta" },
      { key: "gamma", name: "Gamma", folder: "C:/Projects/Gamma" },
    ],
    sessionsByProject: {
      alpha: [
        mkMain(true),
        mkTask("a-run", "Alpha active", { running: true }),
        mkTask("a-done", "Alpha finished", { done: true }),
      ],
      beta: [
        mkMain(false),
        mkTask("b-wait", "Beta waiting"),
        mkTask("b-pr", "Beta PR conflict", {
          pr: { number: 143, url: "https://example.test/b/pull/143", state: "open", conflicted: true },
        }),
      ],
      gamma: [
        mkMain(false),
      ],
    },
  });

  const sidebar = () => chat.find(byClass("project-chat-sessions"))!;
  const filterPill = (label: string) =>
    chat.find((node) => node.nodeName === "BUTTON" && (node.attributes.get("class") ?? "").includes("project-chat-filter-pill") && node.textContent.startsWith(label))!;
  const projectSections = () =>
    chat.findAll((node) => node.nodeName === "SECTION" && (node.attributes.get("class") ?? "").includes("project-chat-group"))
      .map((node) => node.attributes.get("aria-label"));

  // Old Project/Status toggle and dropdown are gone.
  expect(chat.find(byClass("project-chat-sort-toggle"))).toBeUndefined();
  expect(chat.find(byLabel("Filter by project"))).toBeUndefined();

  // All shows all projects. Only tasks contribute to the badges.
  expect(filterPill("All").attributes.get("aria-pressed")).toBe("true");
  expect(filterPill("Active").textContent).toBe("Active1");
  expect(filterPill("Needs you").textContent).toBe("Needs you2");
  expect(projectSections()).toEqual(["Alpha", "Beta", "Gamma"]);
  expect(sidebar().textContent).toContain("Done (1)");

  // Switching to Active filters in place to only the running task in Alpha and persists.
  await chat.click(filterPill("Active"));
  expect(chat.storage.get("meridian.taskSidebarFilter")).toBe("active");
  expect(filterPill("Active").attributes.get("aria-pressed")).toBe("true");
  expect(projectSections()).toEqual(["Alpha"]);
  expect(sidebar().textContent).not.toContain("Project chat");
  expect(sidebar().textContent).toContain("Alpha active");
  expect(sidebar().textContent).not.toContain("Done (1)");

  // Switching to Needs you filters in place to only Beta (with waiting task + conflicted PR task).
  await chat.click(filterPill("Needs you"));
  expect(chat.storage.get("meridian.taskSidebarFilter")).toBe("needs-you");
  expect(projectSections()).toEqual(["Beta"]);
  expect(sidebar().textContent).toContain("Beta waiting");
  expect(sidebar().textContent).toContain("Beta PR conflict");
  expect(sidebar().textContent).not.toContain("Alpha active");

  const search = chat.find(byLabel("Filter projects or tasks"))!;
  await chat.changeInput(search, "ALPHA");
  expect(filterPill("Active").textContent).toBe("Active1");
  expect(filterPill("Needs you").textContent).toBe("Needs you0");
  expect(projectSections()).toEqual([]);
  await chat.changeInput(search, "#143");
  expect(filterPill("Active").textContent).toBe("Active0");
  expect(filterPill("Needs you").textContent).toBe("Needs you1");
  expect(projectSections()).toEqual(["Beta"]);
  expect(sidebar().textContent).not.toContain("Beta waiting");

  // Empty filter state when no active tasks exist, with a "Show all" reset link.
  act(() => root?.unmount());
  root = undefined;
  const idleChat = await mountMainWorkspace({
    initialStorage: { "meridian.taskSidebarFilter": "active" },
    projects: [{ key: "solo", name: "Solo", folder: "C:/Projects/Solo" }],
    sessionsByProject: { solo: [mkMain(false)] },
  });
  expect(idleChat.find(byClass("project-chat-filter-empty"))?.textContent).toContain("No active tasks right now.");
  const showAll = idleChat.find(byClass("project-chat-filter-empty-link"))!;
  await idleChat.click(showAll);
  expect(idleChat.storage.get("meridian.taskSidebarFilter")).toBe("all");
  expect(idleChat.find(byClass("project-chat-filter-empty"))).toBeUndefined();
});

it("keeps pill counts and filtered rows identical to the Status sections across session polls", async () => {
  const task = (id: string, extra: object = {}) => ({
    id, title: id, kind: "task", model: "codex:gpt", provider: "codex", branch: null, folder: null,
    running: false, commits: 0, messageCount: 0, pr: null, landed: false, createdAt: null, updatedAt: null, ...extra,
  });
  const review = {
    id: "review", commitSha: "abc1234", model: "codex:gpt", status: "running",
    verdict: null, findingCount: 0, stale: false, finishedAt: null,
  };
  const working = [
    ...Array.from({ length: 4 }, (_, i) => task(`Working ${i}`, { running: true })),
    task("Merging", { merging: true }),
    task("First review", { latestReview: review }),
    task("Second review", { latestReview: review }),
  ];
  const waiting = Array.from({ length: 5 }, (_, i) => task(`Waiting ${i}`, { commits: 1 }));
  const merged = Array.from({ length: 4 }, (_, i) => task(`Merged ${i}`, { landed: true, done: false }));
  const draft = task("Future change", { draft: true, draftPrompt: "Add an example" });
  const idle = task("Quiet task");
  const rows = [
    task("main", { kind: "project-chat" }),
    task("tab", { kind: "project-chat", running: true, needsAttention: true }),
    ...working, ...waiting, ...merged, draft, idle, task("Finished", { done: true }),
  ];
  const chat = await mountMainWorkspace({
    tasks: rows.slice(1),
    initialStorage: { "meridian.taskSidebarGroupBy": "status", "meridian.taskSidebarFilter": "draft" },
  });
  const pills = () => chat.findAll(byClass("project-chat-filter-pill"));
  const pill = (label: string) => pills().find((button) => button.textContent.startsWith(label))!;
  const sections = () => chat.findAll((node) => node.nodeName === "SECTION" && node.attributes.get("class")?.includes("project-chat-section-bucket") === true);
  const titles = () => chat.findAll(byClass("project-chat-session-title")).map((node) => node.textContent).sort();
  expect(pill("Draft").attributes.get("aria-pressed")).toBe("true");
  expect(titles()).toEqual([draft.title]);
  await chat.click(pill("All"));
  expect(pills().map((button) => button.textContent)).toEqual(["All", "Active7", "Needs you5", "Draft1", "Idle1"]);
  expect(chat.find(byLabel("Project Chats"))).toBeDefined();
  expect(sections().map((node) => node.find(byClass("project-chat-group-count"))?.textContent)).toEqual(["7", "5", "1", "1", "4"]);

  for (const [label, group, expected] of [
    ["Active", "Working", working], ["Needs you", "Needs you", waiting],
    ["Draft", "Drafts", [draft]], ["Idle", "Idle", [idle]],
  ] as const) {
    await chat.click(pill(label));
    expect(sections().map((node) => node.attributes.get("aria-label"))).toEqual([group]);
    expect(titles()).toEqual(expected.map((row) => row.title).sort());
    expect(pill(label).textContent).toBe(label + expected.length);
  }
  expect(chat.storage.get("meridian.taskSidebarFilter")).toBe("idle");

  // A task starts, then pauses for approval while the turn is still running.
  chat.setSessions(rows.map((row) => row === idle ? { ...row, running: true } : row));
  await chat.tickPoll();
  expect(titles()).toEqual([]);
  expect(pill("Idle").textContent).toBe("Idle0");
  expect(chat.find(byClass("project-chat-filter-empty"))?.textContent).toContain("No idle tasks.");
  await chat.click(pill("Active"));
  expect(pill("Active").textContent).toBe("Active8");
  expect(titles()).toContain(idle.title);
  chat.setSessions(rows.map((row) => row === idle ? { ...row, running: true, needsAttention: true } : row));
  await chat.tickPoll();
  expect(pill("Active").textContent).toBe("Active7");
  expect(titles()).not.toContain(idle.title);
  await chat.click(pill("Needs you"));
  expect(pill("Needs you").textContent).toBe("Needs you6");
  expect(titles()).toContain(idle.title);
});

it("filters projects and tasks by search query (project name, task title, branch, PR number), auto-expands collapsed projects, and clears", async () => {
  const mkMain = (model = "claude:claude-opus-5-5") => ({
    id: "main", title: "Project chat", model, provider: "claude", kind: "project-chat",
    branch: null, folder: null, running: false, commits: 0, pr: null, landed: false, createdAt: null, updatedAt: null,
  });
  const chat = await mountMainWorkspace({
    initialStorage: { "meridian.taskCollapsed": JSON.stringify(["p:alpha", "p:beta"]) },
    projects: [
      { key: "alpha", name: "Alpha", folder: "C:/Projects/Alpha" },
      { key: "beta", name: "Beta", folder: "C:/Projects/Beta" },
    ],
    sessionsByProject: {
      alpha: [
        mkMain(),
        {
          id: "t1", title: "Fix auth redirect", model: "codex:gpt", provider: "codex", kind: "task",
          branch: "task/auth-fix", folder: "C:/Tasks/a/1", running: false, commits: 1,
          pr: { number: 143, url: "https://example.test/a/pull/143", state: "open" }, landed: false,
          createdAt: "2026-12-06T00:00:00.000Z", updatedAt: "2026-12-06T00:00:00.000Z",
        },
      ],
      beta: [
        mkMain(),
        {
          id: "t2", title: "Refactor billing", model: "codex:gpt", provider: "codex", kind: "task",
          branch: "task/billing-v2", folder: "C:/Tasks/b/2", running: false, commits: 0, pr: null, landed: false,
          createdAt: "2026-12-06T00:00:00.000Z", updatedAt: "2026-12-06T00:00:00.000Z",
        },
      ],
    },
  });

  const searchInput = () => chat.find(byLabel("Filter projects or tasks"))!;
  const sidebar = () => chat.find(byClass("project-chat-groups"))!;

  // Initially both projects are folded so their tasks are hidden.
  expect(sidebar().textContent).not.toContain("Fix auth redirect");
  expect(sidebar().textContent).not.toContain("Refactor billing");
  expect(chat.find(byLabel("Clear search"))).toBeUndefined();

  // Searching by PR number (#143) auto-expands Alpha and hides Beta.
  await chat.changeInput(searchInput(), "#143");
  expect(sidebar().textContent).toContain("Alpha");
  expect(sidebar().textContent).toContain("Fix auth redirect");
  expect(sidebar().textContent).not.toContain("Beta");
  expect(chat.find(byLabel("Clear search"))).toBeDefined();

  // Searching by bare PR number (143) also matches.
  await chat.changeInput(searchInput(), "143");
  expect(sidebar().textContent).toContain("Fix auth redirect");

  // Searching by task title matches case-insensitively and auto-expands Beta.
  await chat.changeInput(searchInput(), "BILLING");
  expect(sidebar().textContent).toContain("Beta");
  expect(sidebar().textContent).toContain("Refactor billing");
  expect(sidebar().textContent).not.toContain("Alpha");

  // Searching by project name shows that project and its rows.
  await chat.changeInput(searchInput(), "alpha");
  expect(sidebar().textContent).toContain("Alpha");
  expect(sidebar().textContent).toContain("Project chat");
  expect(sidebar().textContent).toContain("Fix auth redirect");

  // Unmatched query shows empty state; clear button resets search.
  await chat.changeInput(searchInput(), "nonexistent-xyz");
  expect(chat.find(byClass("project-chat-filter-empty"))?.textContent).toContain("No matching projects or tasks.");
  await chat.click(chat.find(byLabel("Clear search"))!);
  expect(chat.find(byLabel("Clear search"))).toBeUndefined();
  expect(sidebar().textContent).toContain("Alpha");
  expect(sidebar().textContent).toContain("Beta");
});

it("unifies project pinning in the project header and conversation header, sorting pinned projects to the top", async () => {
  const mkMain = () => ({
    id: "main", title: "Project chat", model: "claude:claude-opus-5-5", provider: "claude", kind: "project-chat",
    branch: null, folder: null, running: false, commits: 0, pr: null, landed: false, createdAt: null, updatedAt: null,
  });
  const chat = await mountMainWorkspace({
    projects: [
      { key: "alpha", name: "Alpha", folder: "C:/Projects/Alpha" },
      { key: "beta", name: "Beta", folder: "C:/Projects/Beta" },
    ],
    sessionsByProject: {
      alpha: [mkMain()],
      beta: [mkMain()],
    },
  });

  const projectOrder = () =>
    chat.findAll((node) => node.nodeName === "SECTION" && (node.attributes.get("class") ?? "").includes("project-chat-group"))
      .map((node) => node.attributes.get("aria-label"));

  expect(projectOrder()).toEqual(["Alpha", "Beta"]);

  // Pin Beta directly from its project header star button -> Beta sorts to the top and calls projects_set_pinned.
  const pinBeta = chat.find(byLabel("Pin Beta"))!;
  expect(pinBeta.attributes.get("aria-pressed")).toBe("false");
  await chat.click(pinBeta);
  expect(chat.transportCalls.find((c) => c.command === "projects_set_pinned")?.args).toEqual({
    folder: "C:/Projects/Beta",
    pinned: true,
  });
  expect(projectOrder()).toEqual(["Beta", "Alpha"]);
  expect(chat.find(byLabel("Unpin Beta"))?.attributes.get("aria-pressed")).toBe("true");

  // Select Beta's Project Chat -> conversation header star reflects the same pinned state, and clicking it unpins Beta.
  const betaSection = chat.find((node) => node.nodeName === "SECTION" && node.attributes.get("aria-label") === "Beta")!;
  await chat.click(betaSection.find((node) => node.nodeName === "BUTTON" && node.attributes.get("class") === "project-chat-session")!);
  const headerUnpin = chat.find(byLabel("Unpin Project Chat"))!;
  expect(headerUnpin.attributes.get("aria-pressed")).toBe("true");
  await chat.click(headerUnpin);
  expect(chat.transportCalls.filter((c) => c.command === "projects_set_pinned").at(-1)?.args).toEqual({
    folder: "C:/Projects/Beta",
    pinned: false,
  });
  expect(projectOrder()).toEqual(["Alpha", "Beta"]);
  expect(chat.find(byLabel("Pin Beta"))?.attributes.get("aria-pressed")).toBe("false");
});

it("renders static Project Chat first with live state and compact 2-line task rows without per-task expand chevrons", async () => {
  const chat = await mountMainWorkspace({
    projects: [{ key: "project-a", name: "Project A", folder: "C:/Projects/A" }],
    sessionsByProject: {
      "project-a": [
        {
          id: "main", title: "Project chat", model: "claude:claude-opus-5-5", provider: "claude", kind: "project-chat",
          branch: null, folder: null, running: true, commits: 0, pr: null, landed: false, createdAt: null, updatedAt: null,
        },
        {
          id: "chat-2", title: "Chat 2", model: "claude:claude-opus-5-5", provider: "claude", kind: "project-chat",
          branch: null, folder: null, running: false, commits: 0, pr: null, landed: false, createdAt: null, updatedAt: null,
        },
        {
          id: "task-1", title: "Polish left pane", model: "codex:gpt-6.2-sol", provider: "codex", kind: "task",
          branch: "task/left-pane", folder: "C:/Tasks/a/1", running: false, commits: 2,
          pr: { number: 99, url: "https://example.test/a/pull/99", state: "open" }, landed: false,
          createdAt: "2026-12-06T00:00:00.000Z", updatedAt: "2026-12-06T00:00:00.000Z",
        },
      ],
    },
  });

  // No per-task expand/collapse chevrons.
  expect(chat.find(byClass("project-chat-tree-toggle"))).toBeUndefined();

  const items = chat.findAll((node) => node.nodeName === "LI" && (node.attributes.get("class") ?? "").includes("project-chat-task"));
  expect(items.length).toBe(2);

  // First row is always Project Chat with live spinner, short model, Working + tab count.
  const mainItem = items[0]!;
  expect(mainItem.textContent).toContain("Project chat");
  expect(mainItem.find(byClass("project-chat-task-spinner"))).toBeDefined();
  expect(mainItem.find(byClass("project-chat-row-line2"))?.textContent).toContain("Opus 5.5");
  expect(mainItem.find(byClass("project-chat-row-line2"))?.textContent).not.toContain("Claude Opus 5.5");
  expect(mainItem.find(byClass("project-chat-row-line2"))?.textContent).not.toContain("claude-opus-5-5");
  expect(mainItem.find(byClass("project-chat-task-stand"))?.textContent).toBe("Working · 2 tabs");

  // Second row is compact 2-line task row with PR pill #99, short model, and PR open status.
  const taskItem = items[1]!;
  expect(taskItem.find(byClass("project-chat-row-line1"))?.textContent).toContain("Polish left pane");
  expect(taskItem.find(byClass("project-chat-pr-pill"))?.textContent).toBe("#99");
  expect(taskItem.find(byClass("project-chat-row-line2"))?.textContent).toContain("GPT-6.2 Sol");
  expect(taskItem.find(byClass("project-chat-row-line2"))?.textContent).not.toContain("gpt-6.2-sol");
  expect(taskItem.find(byClass("project-chat-task-stand"))?.textContent).toBe("PR #99 · not reviewed");
});

it("renders the project-chat tab strip, opens and switches tabs, rolls up running state, and confirms before closing non-empty tabs", async () => {
  const secondaryRunning = {
    id: "chat-existing", title: "Chat 2", model: "codex:gpt", provider: "codex", kind: "project-chat",
    branch: null, folder: null, running: true, commits: 0, pr: null, landed: false, messageCount: 2,
    createdAt: "2026-12-06T00:00:00.000Z", updatedAt: "2026-12-06T00:00:00.000Z",
  };
  const worktreeTask = {
    id: "task-work", title: "Real worktree task", model: "codex:gpt", provider: "codex", kind: "task",
    branch: "task/real", folder: "C:/Tasks/project-a/real", running: false, commits: 0, pr: null, landed: false,
    createdAt: "2026-12-06T00:01:00.000Z", updatedAt: "2026-12-06T00:01:00.000Z",
  };
  const chat = await mountMainWorkspace({ tasks: [secondaryRunning, worktreeTask] });

  // Secondary project-chat tab is in the header tab strip, NOT listed as a separate sidebar task.
  const sidebar = chat.find(byClass("project-chat-sessions"))!;
  expect(sidebar.textContent).toContain("Project chat");
  expect(sidebar.textContent).toContain("Real worktree task");
  expect(sidebar.textContent).not.toContain("Chat 2");
  // The main Project chat sidebar row reflects that a secondary tab is running.
  expect(sidebar.find(byClass("project-chat-task-spinner"))).toBeDefined();

  // Header tab strip shows both Project chat and Chat 2, plus the + button.
  const tablist = chat.find((node) => node.attributes.get("role") === "tablist")!;
  expect(tablist).toBeDefined();
  const mainTab = tablist.find((node) => node.attributes.get("role") === "tab" && node.textContent === "Project chat")!;
  const chat2Tab = tablist.find((node) => node.attributes.get("role") === "tab" && node.textContent === "Chat 2")!;
  expect(mainTab.attributes.get("aria-selected")).toBe("true");
  expect(chat2Tab.attributes.get("aria-selected")).toBe("false");
  expect(tablist.find(byLabel("Close Project chat"))).toBeUndefined();
  expect(tablist.find(byLabel("Close Chat 2"))).toBeDefined();

  // Clicking + creates a new projectChat tab ("Chat 3") and switches straight to it.
  await chat.click(tablist.find(byLabel("New project chat tab"))!);
  const createCall = chat.requests.find((r) => r.url.endsWith("/project-chat/session/create"));
  expect(createCall?.body).toEqual({ project: "project-a", title: "Chat 3", model: "codex:gpt", projectChat: true });
  expect(chat.find((node) => node.attributes.get("role") === "tab" && node.textContent === "Chat 3")?.attributes.get("aria-selected")).toBe("true");

  // Switching to Chat 2 selects it; switching back to Project chat selects main.
  await chat.click(chat.find((node) => node.attributes.get("role") === "tab" && node.textContent === "Chat 2")!);
  expect(chat.find((node) => node.attributes.get("role") === "tab" && node.textContent === "Chat 2")?.attributes.get("aria-selected")).toBe("true");
  await chat.click(chat.find((node) => node.attributes.get("role") === "tab" && node.textContent === "Project chat")!);
  expect(chat.find((node) => node.attributes.get("role") === "tab" && node.textContent === "Project chat")?.attributes.get("aria-selected")).toBe("true");

  // Closing an empty idle secondary tab ("Chat 3") closes immediately without ConfirmDialog.
  await chat.click(chat.find(byLabel("Close Chat 3"))!);
  expect(chat.find((node) => node.attributes.get("role") === "alertdialog")).toBeUndefined();
  expect(chat.requests.some((r) => r.url.endsWith("/project-chat/session/close") && (r.body as { session?: string })?.session === "chat-new")).toBe(true);
  expect(chat.find((node) => node.attributes.get("role") === "tab" && node.textContent === "Chat 3")).toBeUndefined();

  // Closing a secondary tab that is running / has messages prompts with ConfirmDialog, then closes it.
  await chat.click(chat.find(byLabel("Close Chat 2"))!);
  const dialog = chat.find((node) => node.attributes.get("role") === "alertdialog");
  expect(dialog).toBeDefined();
  expect(dialog?.textContent).toContain("Close “Chat 2”?");
  await chat.click(dialog!.find((node) => node.nodeName === "BUTTON" && node.textContent === "Close tab")!);
  const closeCall = chat.requests.filter((r) => r.url.endsWith("/project-chat/session/close")).at(-1);
  expect(closeCall?.body).toEqual({ project: "project-a", session: "chat-existing" });
  expect(chat.find((node) => node.attributes.get("role") === "tab" && node.textContent === "Chat 2")).toBeUndefined();
});

it("adds a new project from the + Project sidebar dialog, dispatches projects-changed, and opens its Project chat", async () => {
  const chat = await mountMainWorkspace();
  const changedEvents: unknown[] = [];
  chat.window.addEventListener("meridian:projects-changed", (event: Event) => {
    changedEvents.push((event as CustomEvent).detail);
  });

  await chat.click(chat.find(byLabel("Add project"))!);
  const dialog = chat.dialog();
  expect(dialog).toBeDefined();

  const nameInput = dialog!.find(byLabel("Project name"))!;
  await chat.fire(nameInput, "onChange", { target: { value: "Nova" } });

  const checkbox = dialog!.find(byLabel("Create GitHub repo"))!;
  await chat.fire(checkbox, "onChange", { target: { checked: true } });

  const form = dialog!.find(byClass("project-chat-project-form"))!;
  await chat.submit(form);
  await act(async () => {});

  const scaffoldCall = chat.transportCalls.find((c) => c.command === "project_scaffold");
  expect(scaffoldCall?.args).toEqual({
    name: "Nova",
    folder: "D:\\Work\\Projects\\Nova",
    createFolder: true,
    starterDocs: true,
    createGithubRepo: true,
  });
  expect(changedEvents).toEqual([{ selectFolder: "D:\\Work\\Projects\\Nova" }]);
  expect(chat.dialog()).toBeUndefined();

  // Sidebar reloaded /projects and selected Nova's Project chat.
  expect(chat.requests.filter((r) => r.url.endsWith("/projects")).length).toBeGreaterThanOrEqual(2);
  expect(chat.find((node) => node.nodeName === "H2" && node.textContent === "Nova")).toBeDefined();
});

it("opens an existing folder from the Open Local Folder tab and selects its Project chat", async () => {
  const chat = await mountMainWorkspace({ pickFolder: "C:\\Dev\\Orbit" });
  const changedEvents: unknown[] = [];
  chat.window.addEventListener("meridian:projects-changed", (event: Event) => {
    changedEvents.push((event as CustomEvent).detail);
  });

  await chat.click(chat.find(byLabel("Add project"))!);
  const localTab = chat.dialog()!.find((node) => node.attributes.get("role") === "tab" && node.textContent === "Open Local Folder")!;
  await chat.click(localTab);
  const openBtn = chat.dialog()!.find(byClass("project-chat-project-open-btn"))!;
  await chat.click(openBtn);
  await act(async () => {});

  expect(chat.transportCalls.some((c) => c.command === "pick_folder")).toBe(true);
  expect(chat.transportCalls.find((c) => c.command === "project_scaffold")?.args).toEqual({
    name: "Orbit",
    folder: "C:\\Dev\\Orbit",
    createFolder: false,
    // An existing folder is left alone unless the person ticks the box.
    starterDocs: false,
  });
  expect(savedStarterAnswers).toEqual([]);
  expect(changedEvents).toEqual([{ selectFolder: "C:\\Dev\\Orbit" }]);
  expect(chat.dialog()).toBeUndefined();
  expect(chat.find((node) => node.nodeName === "H2" && node.textContent === "Orbit")).toBeDefined();
});

it("starter documents are a choice on every add: ticked for a new project, unticked for an existing folder", async () => {
  savedStarterAnswers.length = 0;
  const chat = await mountMainWorkspace({ pickFolder: "C:\\Dev\\Orbit" });
  await chat.click(chat.find(byLabel("Add project"))!);
  await act(async () => {});
  const dialog = () => chat.dialog()!;
  const box = () => dialog().find(byLabel("Add starter documents"))! as unknown as { checked?: boolean };
  const note = () => dialog().find(byClass("project-chat-project-starter-note"))!.textContent;

  // New Project: on, and says which files.
  expect(box().checked).toBe(true);
  expect(note()).toBe("Starts the project with AGENTS.md and .gitignore.");
  await chat.fire(dialog().find(byLabel("Add starter documents"))!, "onChange", { target: { checked: false } });
  expect(note()).toBe("Starts the project as an empty repository.");

  // Open Local Folder: off, and says the folder is left exactly as it is.
  await chat.click(dialog().find((node) => node.attributes.get("role") === "tab" && node.textContent === "Open Local Folder")!);
  expect(box().checked).toBe(false);
  expect(note()).toBe("Nothing is written into the folder: its files and its history stay exactly as they are.");

  // Ticked: says what is written and that existing files are not changed, and the add carries the answer.
  await chat.fire(dialog().find(byLabel("Add starter documents"))!, "onChange", { target: { checked: true } });
  expect(note()).toBe("Writes AGENTS.md and .gitignore where the folder has none, in one commit of their own. Files it already has are not changed.");
  await chat.click(dialog().find(byClass("project-chat-project-open-btn"))!);
  await act(async () => {});
  expect(chat.transportCalls.find((c) => c.command === "project_scaffold")?.args).toEqual({
    name: "Orbit", folder: "C:\\Dev\\Orbit", createFolder: false, starterDocs: true,
  });
  // The answer is remembered as the starting one for the next existing folder.
  expect(savedStarterAnswers).toEqual([true]);
});

it("an install that kept its earlier behaviour starts with the choice ticked for an existing folder", async () => {
  savedStarterAnswers.length = 0;
  const chat = await mountMainWorkspace({ pickFolder: "C:\\Dev\\Orbit", starterDocsForExisting: true });
  await chat.click(chat.find(byLabel("Add project"))!);
  await act(async () => {});
  await chat.click(chat.dialog()!.find((node) => node.attributes.get("role") === "tab" && node.textContent === "Open Local Folder")!);
  expect((chat.dialog()!.find(byLabel("Add starter documents"))! as unknown as { checked?: boolean }).checked).toBe(true);
  await chat.click(chat.dialog()!.find(byClass("project-chat-project-open-btn"))!);
  await act(async () => {});
  expect(chat.transportCalls.find((c) => c.command === "project_scaffold")?.args).toMatchObject({ createFolder: false, starterDocs: true });
  // Nothing changed, so nothing is saved again.
  expect(savedStarterAnswers).toEqual([]);
});

it("warns when a GitHub repo with the same name exists, switches to Clone with it pre-selected, and clones via /github/clone", async () => {
  const chat = await mountMainWorkspace({
    githubStatus: { installed: true, authenticated: true, username: "octocat", host: "github.com" },
    githubRepos: [
      { name: "Nova", nameWithOwner: "octocat/Nova", url: "https://github.com/octocat/Nova", isPrivate: true, updatedAt: "2026-12-06T12:00:00Z" },
      { name: "Spark", nameWithOwner: "octocat/Spark", url: "https://github.com/octocat/Spark", isPrivate: false, updatedAt: "2026-12-01T00:00:00Z" },
    ],
  });
  const changedEvents: unknown[] = [];
  chat.window.addEventListener("meridian:projects-changed", (event: Event) => {
    changedEvents.push((event as CustomEvent).detail);
  });

  await chat.click(chat.find(byLabel("Add project"))!);
  await act(async () => {});
  const dialog = chat.dialog()!;

  // All 3 tabs are present with ARIA tablist/tab roles.
  const tablist = dialog.find((node) => node.attributes.get("role") === "tablist")!;
  expect(tablist).toBeDefined();
  const nameInput = dialog.find(byLabel("Project name"))!;
  await chat.fire(nameInput, "onChange", { target: { value: "nova" } });
  const checkbox = dialog.find(byLabel("Create GitHub repo"))!;
  await chat.fire(checkbox, "onChange", { target: { checked: true } });

  // Case-insensitive match shows inline warning with one-click switch to Clone tab.
  const warning = dialog.find(byClass("project-chat-project-warning"))!;
  expect(warning).toBeDefined();
  expect(warning.textContent).toContain("octocat/Nova");
  const switchBtn = warning.find(byClass("project-chat-project-warning-btn"))!;
  await chat.click(switchBtn);

  // Clone tab is now active with octocat/Nova pre-selected.
  const cloneTab = dialog.find((node) => node.attributes.get("role") === "tab" && node.textContent === "Clone from GitHub")!;
  expect(cloneTab.attributes.get("aria-selected")).toBe("true");
  const repoInput = dialog.find(byLabel("Repository URL or owner/repo"))!;
  expect((repoInput as unknown as { value?: string }).value).toBe("octocat/Nova");

  const form = dialog.find(byClass("project-chat-project-form"))!;
  await chat.submit(form);
  await act(async () => {});

  const cloneCall = chat.requests.find((r) => r.url.endsWith("/github/clone"));
  // No parent is sent unless one was typed: the Bridge puts the clone in its projects folder.
  expect(cloneCall?.body).toEqual({
    repo: "octocat/Nova",
    name: "Nova",
    // A clone is an existing repository: nothing is written into it unless asked.
    starterDocs: false,
  });
  expect(changedEvents).toEqual([{ selectFolder: "D:\\Work\\Projects\\Nova" }]);
  expect(chat.dialog()).toBeUndefined();
  expect(chat.find((node) => node.nodeName === "H2" && node.textContent === "Nova")).toBeDefined();
});

it("disables Create GitHub repo when gh CLI is not connected and allows selecting Public visibility when connected", async () => {
  const disconnected = await mountMainWorkspace({
    githubStatus: { installed: true, authenticated: false, error: "Not logged in" },
  });
  await disconnected.click(disconnected.find(byLabel("Add project"))!);
  await act(async () => {});
  const disDialog = disconnected.dialog()!;
  const disCheckbox = disDialog.find(byLabel("Create GitHub repo"))!;
  expect(disCheckbox.attributes.has("disabled")).toBe(true);
  expect(disDialog.textContent).toContain("gh auth login");
  act(() => root?.unmount());
  root = undefined;

  const connected = await mountMainWorkspace({
    githubStatus: { installed: true, authenticated: true, username: "octocat", host: "github.com" },
  });
  await connected.click(connected.find(byLabel("Add project"))!);
  await act(async () => {});
  const conDialog = connected.dialog()!;
  await connected.fire(conDialog.find(byLabel("Project name"))!, "onChange", { target: { value: "OpenLib" } });
  const conCheckbox = conDialog.find(byLabel("Create GitHub repo"))!;
  await connected.fire(conCheckbox, "onChange", { target: { checked: true } });
  const visSelect = conDialog.find(byLabel("Repository visibility"))!;
  await connected.fire(visSelect, "onChange", { target: { value: "public" } });
  await connected.submit(conDialog.find(byClass("project-chat-project-form"))!);
  await act(async () => {});

  expect(connected.transportCalls.find((c) => c.command === "project_scaffold")?.args).toEqual({
    name: "OpenLib",
    folder: "D:\\Work\\Projects\\OpenLib",
    createFolder: true,
    starterDocs: true,
    createGithubRepo: true,
    githubVisibility: "public",
  });
});

it("shows inline error on create failure and refreshes sidebar on external meridian:projects-changed", async () => {
  const chat = await mountMainWorkspace({ scaffoldError: "new project destination already exists" });

  await chat.click(chat.find(byLabel("Add project"))!);
  const nameInput = chat.dialog()!.find(byLabel("Project name"))!;
  await chat.fire(nameInput, "onChange", { target: { value: "Existing" } });
  await chat.submit(chat.dialog()!.find(byClass("project-chat-project-form"))!);

  expect(chat.dialog()).toBeDefined();
  expect(chat.dialog()!.find((node) => node.attributes.get("role") === "alert")?.textContent)
    .toContain("new project destination already exists");

  // External refresh event (e.g. from Settings) reloads /projects and selects the new project.
  chat.projectsList.push({ key: "pulse", name: "Pulse", folder: "C:\\Projects\\Pulse" });
  await act(async () => {
    chat.window.dispatchEvent(new CustomEvent("meridian:projects-changed", {
      detail: { selectFolder: "C:\\Projects\\Pulse" },
    }));
  });
  await act(async () => {});
  expect(chat.find((node) => node.nodeName === "H2" && node.textContent === "Pulse")).toBeDefined();
});

it("badges unread and needs-attention Project Chat tabs in both the tab bar and left sidebar, and clears them when viewed", async () => {
  const mainTabRow = {
    id: "main", title: "Project chat", model: "codex:gpt", provider: "codex", kind: "project-chat",
    branch: null, folder: null, running: false, commits: 0, pr: null, landed: false,
    messageCount: 2, lastAssistantMessageId: "m1", createdAt: null, updatedAt: null,
  };
  const chat2Row = {
    id: "chat-2", title: "Chat 2", model: "codex:gpt", provider: "codex", kind: "project-chat",
    branch: null, folder: null, running: false, commits: 0, pr: null, landed: false,
    messageCount: 2, lastAssistantMessageId: "c1",
    createdAt: "2026-12-06T00:00:00.000Z", updatedAt: "2026-12-06T00:00:00.000Z",
  };
  const chat3Row = {
    id: "chat-3", title: "Chat 3", model: "codex:gpt", provider: "codex", kind: "project-chat",
    branch: null, folder: null, running: true, commits: 0, pr: null, landed: false,
    messageCount: 1, lastAssistantMessageId: null,
    createdAt: "2026-12-06T00:01:00.000Z", updatedAt: "2026-12-06T00:01:00.000Z",
  };
  const worktreeTask = {
    id: "task-1", title: "Background work", model: "codex:gpt", provider: "codex", kind: "task",
    branch: "task/bg", folder: "C:/Tasks/project-a/bg", running: false, commits: 0, pr: null, landed: false,
    createdAt: "2026-12-06T00:02:00.000Z", updatedAt: "2026-12-06T00:02:00.000Z",
  };
  const chat = await mountMainWorkspace({ tasks: [chat2Row, chat3Row, worktreeTask] });
  const sidebar = () => chat.find(byClass("project-chat-sessions"))!;
  const tabByName = (name: string) =>
    chat.find((node) => node.attributes.get("class") === "project-chat-tab" && node.textContent.includes(name));
  const tabBtnByName = (name: string) =>
    chat.find((node) => node.attributes.get("role") === "tab" && node.textContent.includes(name))!;

  // Initial load: no spurious unread/attention badges on sidebar or tabs.
  expect(sidebar().find(byClass("project-chat-attention-badge"))).toBeUndefined();
  expect(tabByName("Project chat")?.attributes.get("data-attention")).toBeUndefined();
  expect(tabByName("Chat 2")?.attributes.get("data-attention")).toBeUndefined();
  expect(tabByName("Chat 3")?.attributes.get("data-attention")).toBeUndefined();

  // Next poll: active main tab gets a reply (must NOT badge), Chat 2 gets an unread reply, Chat 3 needs attention.
  chat.setSessions([
    { ...mainTabRow, messageCount: 4, lastAssistantMessageId: "m2" },
    { ...chat2Row, messageCount: 4, lastAssistantMessageId: "c2" },
    { ...chat3Row, needsAttention: true },
    worktreeTask,
  ]);
  await chat.tickPoll();

  // Active tab is never badged; Chat 2 is unread; Chat 3 needs attention.
  expect(tabByName("Project chat")?.attributes.get("data-attention")).toBeUndefined();
  expect(tabByName("Chat 2")?.attributes.get("data-attention")).toBe("unread");
  expect(tabByName("Chat 2")?.find(byLabel("New unread message"))).toBeDefined();
  expect(tabByName("Chat 3")?.attributes.get("data-attention")).toBe("needs-attention");
  expect(tabByName("Chat 3")?.find(byLabel("Needs your attention"))?.textContent).toBe("!");

  // Left-pane Project Chat row aggregates both distinct badges.
  expect(sidebar().find(byLabel("1 Project Chat tab needs your attention"))?.textContent).toBe("!");
  expect(sidebar().find(byLabel("1 Project Chat tab has a new unread message"))?.textContent).toBe("1");

  // Selecting Chat 3 clears its needs-attention badge; Chat 2 unread remains on both tab bar and sidebar.
  await chat.click(tabBtnByName("Chat 3"));
  expect(tabByName("Chat 3")?.attributes.get("data-attention")).toBeUndefined();
  expect(sidebar().find(byLabel("1 Project Chat tab needs your attention"))).toBeUndefined();
  expect(sidebar().find(byLabel("1 Project Chat tab has a new unread message"))?.textContent).toBe("1");

  // Selecting Chat 2 clears its unread badge and clears the sidebar aggregate completely.
  await chat.click(tabBtnByName("Chat 2"));
  expect(tabByName("Chat 2")?.attributes.get("data-attention")).toBeUndefined();
  expect(sidebar().find(byClass("project-chat-attention-badge"))).toBeUndefined();

  // Switching to a worktree task while main Project Chat receives a reply badges the sidebar Project Chat row,
  // and clicking Project chat clears it again.
  await chat.click(sidebar().find((node) => node.attributes.get("class") === "project-chat-session" && node.textContent.includes("Background work"))!);
  chat.setSessions([
    { ...mainTabRow, messageCount: 6, lastAssistantMessageId: "m3" },
    { ...chat2Row, messageCount: 4, lastAssistantMessageId: "c2" },
    { ...chat3Row, needsAttention: false, running: true },
    worktreeTask,
  ]);
  await chat.tickPoll();
  expect(sidebar().find(byLabel("1 Project Chat tab has a new unread message"))?.textContent).toBe("1");

  await chat.click(sidebar().find((node) => node.attributes.get("class") === "project-chat-session" && node.textContent.includes("Project chat"))!);
  expect(sidebar().find(byClass("project-chat-attention-badge"))).toBeUndefined();
});

it("scopes PR merge state per task and lets same-project tasks queue merges while other projects keep Merge PR / Ship & Merge", async () => {
  const prA = { number: 10, url: "https://example.test/a/pull/10", state: "open", base: "main" };
  const prB = { number: 11, url: "https://example.test/a/pull/11", state: "open", base: "main" };
  const prOther = { number: 21, url: "https://example.test/b/pull/21", state: "open", base: "main" };

  const taskA = {
    id: "task-a", title: "Task A", model: "codex:gpt", provider: "codex",
    branch: "task/a", folder: "C:/Tasks/project-a/a", running: false, commits: 2, pr: prA, landed: false,
    createdAt: "2026-12-06T00:00:00.000Z", updatedAt: "2026-12-06T00:00:00.000Z",
  };
  const taskB = {
    id: "task-b", title: "Task B", model: "codex:gpt", provider: "codex",
    branch: "task/b", folder: "C:/Tasks/project-a/b", running: false, commits: 1, pr: prB, landed: false,
    createdAt: "2026-12-06T00:01:00.000Z", updatedAt: "2026-12-06T00:01:00.000Z",
  };
  const taskShipA = {
    id: "task-ship-a", title: "Task Ship A", model: "codex:gpt", provider: "codex",
    branch: "task/ship-a", folder: "C:/Tasks/project-a/ship-a", running: false, commits: 3, pr: null, landed: false,
    createdAt: "2026-12-06T00:02:00.000Z", updatedAt: "2026-12-06T00:02:00.000Z",
  };
  const taskOtherMerge = {
    id: "task-other-merge", title: "Other Merge", model: "codex:gpt", provider: "codex",
    branch: "task/other-merge", folder: "C:/Tasks/project-b/m", running: false, commits: 1, pr: prOther, landed: false,
    createdAt: "2026-12-06T00:00:00.000Z", updatedAt: "2026-12-06T00:00:00.000Z",
  };
  const taskOtherShip = {
    id: "task-other-ship", title: "Other Ship", model: "codex:gpt", provider: "codex",
    branch: "task/other-ship", folder: "C:/Tasks/project-b/s", running: false, commits: 2, pr: null, landed: false,
    createdAt: "2026-12-06T00:01:00.000Z", updatedAt: "2026-12-06T00:01:00.000Z",
  };

  const allTasks = [taskA, taskB, taskShipA, taskOtherMerge, taskOtherShip];
  const pendingPrs = new Map<string, () => void>();

  const chat = await mountMainWorkspace({
    projects: [
      { key: "project-a", name: "Project A", folder: "C:/Projects/A" },
      { key: "project-b", name: "Project B", folder: "C:/Projects/B" },
    ],
    tasksByProject: {
      "project-a": [taskA, taskB, taskShipA],
      "project-b": [taskOtherMerge, taskOtherShip],
    },
    status: (projectKey, sessionId) => {
      const row = allTasks.find((t) => t.id === sessionId);
      return {
        project: {
          key: projectKey,
          folder: projectKey === "project-a" ? "C:/Projects/A" : "C:/Projects/B",
          branch: "main", uncommitted: [], uncommittedCount: 0, leftBehind: [],
        },
        task: row ? {
          id: row.id, title: row.title, branch: row.branch, folder: row.folder, landed: false, pr: row.pr,
          commits: [{ sha: "abc1234", subject: row.title }], changedFiles: [], uncommitted: [],
        } : null,
      };
    },
    onPrRequest: (body) => new Promise<Response>((resolve) => {
      const req = body as { session?: string };
      pendingPrs.set(req.session ?? "", () => resolve(Response.json({ ok: true })));
    }),
  });

  const selectRow = async (title: string) => {
    await chat.click(chat.find((node) => node.attributes.get("class") === "project-chat-session" && node.textContent.includes(title))!);
    await act(async () => {});
  };
  const rail = () => chat.find((node) => node.attributes.get("aria-label") === "Pull Request")!;
  const isButton = (text: string) => (node: TestNode) => node.nodeName === "BUTTON" && node.textContent === text;

  // Open Task A and the Details drawer, then start Merge PR (kept in flight).
  await selectRow("Task A");
  await chat.click(chat.find(byLabel("Show task details"))!);
  await act(async () => {});

  const mergeA = rail().find(isButton("Merge PR"))!;
  expect(mergeA).toBeDefined();
  expect(mergeA.attributes.has("disabled")).toBe(false);
  await chat.click(mergeA);
  expect(rail().find(isButton("Merging…"))?.attributes.has("disabled")).toBe(true);

  // Switch to Task B in the same project: button stays enabled and reads "Queue merge PR".
  await selectRow("Task B");
  const queueMergeB = rail().find(isButton("Queue merge PR"))!;
  expect(queueMergeB).toBeDefined();
  expect(queueMergeB.attributes.has("disabled")).toBe(false);

  // Switch to Task Ship A (no PR yet) in the same project: reads "Queue ship & merge" and stays enabled.
  await selectRow("Task Ship A");
  const queueShipA = rail().find(isButton("Queue ship & merge"))!;
  expect(queueShipA).toBeDefined();
  expect(queueShipA.attributes.has("disabled")).toBe(false);
  expect(rail().find(isButton("Open PR"))?.attributes.has("disabled")).toBe(false);

  // Switch to tasks in a DIFFERENT project: labels remain "Merge PR" and "Ship & Merge".
  await selectRow("Other Merge");
  expect(rail().find(isButton("Merge PR"))?.attributes.has("disabled")).toBe(false);
  expect(rail().find(isButton("Queue merge PR"))).toBeUndefined();

  await selectRow("Other Ship");
  expect(rail().find(isButton("Ship & Merge"))?.attributes.has("disabled")).toBe(false);
  expect(rail().find(isButton("Queue ship & merge"))).toBeUndefined();

  // Switch back to Task B and click "Queue merge PR": fires POST /project-chat/pr immediately while Task A is still in flight.
  await selectRow("Task B");
  await chat.click(rail().find(isButton("Queue merge PR"))!);
  const prCalls = chat.requests.filter((r) => r.url.endsWith("/project-chat/pr")).map((r) => r.body);
  expect(prCalls).toEqual([
    { project: "project-a", session: "task-a", merge: true },
    { project: "project-a", session: "task-b", merge: true },
  ]);
  expect(rail().find(isButton("Queued…"))?.attributes.has("disabled")).toBe(true);

  // Task A still shows "Merging…" (never flips to "Queued…").
  await selectRow("Task A");
  expect(rail().find(isButton("Merging…"))?.attributes.has("disabled")).toBe(true);

  // Once Task A's merge settles, Task B transitions from "Queued…" to "Merging…".
  await selectRow("Task B");
  await act(async () => { pendingPrs.get("task-a")?.(); });
  expect(rail().find(isButton("Merging…"))?.attributes.has("disabled")).toBe(true);

  // Once Task B's merge settles, its button is re-enabled.
  await act(async () => { pendingPrs.get("task-b")?.(); });
  expect(rail().find(isButton("Merge PR"))?.attributes.has("disabled")).toBe(false);
});

it("shows Queue merge PR / Queue ship & merge when another same-project session reports merging=true from the server", async () => {
  const prB = { number: 12, url: "https://example.test/a/pull/12", state: "open", base: "main" };
  const taskMerging = {
    id: "task-merging", title: "Already Merging", model: "codex:gpt", provider: "codex",
    branch: "task/m", folder: "C:/Tasks/project-a/m", running: false, merging: true, commits: 1, pr: null, landed: false,
    createdAt: "2026-12-06T00:00:00.000Z", updatedAt: "2026-12-06T00:00:00.000Z",
  };
  const taskReady = {
    id: "task-ready", title: "Ready PR", model: "codex:gpt", provider: "codex",
    branch: "task/r", folder: "C:/Tasks/project-a/r", running: false, merging: false, commits: 1, pr: prB, landed: false,
    createdAt: "2026-12-06T00:01:00.000Z", updatedAt: "2026-12-06T00:01:00.000Z",
  };
  const chat = await mountMainWorkspace({
    tasks: [taskMerging, taskReady],
    status: {
      project: { key: "project-a", folder: "C:/Projects/A", branch: "main", uncommitted: [], uncommittedCount: 0, leftBehind: [] },
      task: {
        id: "task-ready", title: "Ready PR", branch: "task/r", folder: taskReady.folder, landed: false, pr: prB,
        commits: [{ sha: "def5678", subject: "Ready PR" }], changedFiles: [], uncommitted: [],
      },
    },
  });

  await chat.click(chat.find((node) => node.attributes.get("class") === "project-chat-session" && node.textContent.includes("Ready PR"))!);
  await chat.click(chat.find(byLabel("Show task details"))!);
  await act(async () => {});

  const rail = chat.find((node) => node.attributes.get("aria-label") === "Pull Request")!;
  const btn = rail.find((node) => node.nodeName === "BUTTON" && node.textContent === "Queue merge PR");
  expect(btn).toBeDefined();
  expect(btn?.attributes.has("disabled")).toBe(false);
});

it("renders behind count and exact conflicting files (capped at 6 with +N more) in the Pull Request conflict banner", async () => {
  const pr = { number: 42, url: "https://example.test/a/pull/42", state: "open" as const, base: "main", conflicted: true };
  const conflictedTask = {
    id: "task-conflict", title: "Conflicted PR", model: "codex:gpt", provider: "codex",
    branch: "task/c", folder: "C:/Tasks/project-a/c", running: false, commits: 2, pr, landed: false,
    createdAt: "2026-12-06T00:00:00.000Z", updatedAt: "2026-12-06T00:01:00.000Z",
  };
  const files = [
    "apps/ui/src/chat/ProjectChat.tsx",
    "apps/ui/src/chat/projectChat.css",
    "apps/bridge/src/project-chat.ts",
    "apps/bridge/src/sessions/worktree.ts",
    "shared/contracts/project-chat.d.ts",
    "TECHNICAL-GUIDE.md",
    "apps/ui/src/chat/chatClient.ts",
    "README.md",
  ];
  const chat = await mountMainWorkspace({
    tasks: [conflictedTask],
    status: {
      project: { key: "project-a", folder: "C:/Projects/A", branch: "main", uncommitted: [], uncommittedCount: 0, leftBehind: [] },
      task: {
        id: "task-conflict", title: "Conflicted PR", branch: "task/c", folder: conflictedTask.folder, landed: false, pr,
        commits: [{ sha: "abc1234", subject: "Conflicted PR" }], changedFiles: [], uncommitted: [],
        behindCount: 5,
        conflictingFiles: files,
        resolvingConflicts: null,
      },
    },
  });

  await chat.click(chat.find((node) => node.attributes.get("class") === "project-chat-session" && node.textContent.includes("Conflicted PR"))!);
  await chat.click(chat.find(byLabel("Show task details"))!);
  await act(async () => {});

  const rail = chat.find((node) => node.attributes.get("aria-label") === "Pull Request")!;
  const alert = rail.find(byClass("project-chat-pr-conflict"))!;
  expect(alert).toBeDefined();
  expect(alert.textContent).toContain("Pull request #42 has merge conflicts with main.");
  expect(alert.textContent).toContain("5 commits behind main");
  expect(alert.textContent).toContain("apps/ui/src/chat/ProjectChat.tsx");
  expect(alert.textContent).toContain("TECHNICAL-GUIDE.md");
  expect(alert.textContent).not.toContain("README.md");
  expect(alert.textContent).toContain("+2 more");
  expect(rail.find((node) => node.nodeName === "BUTTON" && node.textContent === "Resolve conflicts")).toBeDefined();
});

it("shows each conflict-resolution stage only once the Bridge confirms it, across delayed polls, a failure and a retry", async () => {
  const pr = { number: 43, url: "https://example.test/a/pull/43", state: "open" as const, base: "main", conflicted: true };
  const resolvingTask = {
    id: "task-resolve", title: "Resolving PR", model: "codex:gpt", provider: "codex",
    branch: "task/r", folder: "C:/Tasks/project-a/r", running: true, commits: 2, pr, landed: false,
    createdAt: "2026-12-06T00:00:00.000Z", updatedAt: "2026-12-06T00:01:00.000Z",
  };
  type Progress = { active: true; phase?: string; step: string; remainingFiles: string[] } | null;
  let progress: Progress = { active: true, phase: "starting", step: "Starting the task’s session…", remainingFiles: [] };
  const chat = await mountMainWorkspace({
    tasks: [resolvingTask],
    status: () => ({
      project: { key: "project-a", folder: "C:/Projects/A", branch: "main", uncommitted: [], uncommittedCount: 0, leftBehind: [] },
      task: {
        id: "task-resolve", title: "Resolving PR", branch: "task/r", folder: resolvingTask.folder, landed: false, pr,
        commits: [{ sha: "abc1234", subject: "Resolving PR" }], changedFiles: [], uncommitted: [],
        behindCount: 3,
        conflictingFiles: ["ProjectChat.tsx", "TECHNICAL-GUIDE.md"],
        resolvingConflicts: progress,
      },
    }),
  });

  await chat.click(chat.find((node) => node.attributes.get("class") === "project-chat-session" && node.textContent.includes("Resolving PR"))!);
  await chat.click(chat.find(byLabel("Show task details"))!);
  await act(async () => {});

  const rail = () => chat.find((node) => node.attributes.get("aria-label") === "Pull Request")!;
  const card = () => rail().find(byClass("project-chat-pr-resolving"));
  const done = () => rail().find(byClass("project-chat-pr-resolving-done"));
  const banner = () => rail().find(byClass("project-chat-pr-conflict"));
  /** The next status poll answers with `next`: nothing on screen may run ahead of it. */
  const poll = async (next: Progress) => {
    progress = next;
    await act(async () => { vi.advanceTimersByTime(2600); });
    await act(async () => {});
  };
  const neutral = (step: string) => {
    expect(card()!.textContent).toContain("Resolving conflicts with main…");
    expect(card()!.textContent).toContain(step);
    expect(card()!.textContent).not.toContain("resolved");
    expect(card()!.textContent).not.toContain("conflicted file");
    expect(done()).toBeUndefined();
  };

  // Just after the click: the session has not merged anything, and no file list is not success.
  neutral("Starting the task’s session…");
  // The red static banner is replaced by the live card while resolving.
  expect(banner()).toBeUndefined();

  // Merging the base, conflicts not found yet.
  await poll({ active: true, phase: "merging", step: "Merging origin/main…", remainingFiles: [] });
  neutral("Merging origin/main…");

  // Conflicts found, then worked through.
  await poll({ active: true, phase: "resolving", step: "Editing ProjectChat.tsx…", remainingFiles: ["ProjectChat.tsx", "TECHNICAL-GUIDE.md"] });
  expect(card()!.textContent).toContain("Editing ProjectChat.tsx…");
  expect(card()!.textContent).toContain("2 conflicted files left:");
  expect(card()!.textContent).toContain("TECHNICAL-GUIDE.md");
  expect(done()).toBeUndefined();
  await poll({ active: true, phase: "resolving", step: "Editing TECHNICAL-GUIDE.md…", remainingFiles: ["TECHNICAL-GUIDE.md"] });
  expect(card()!.textContent).toContain("1 conflicted file left:");
  expect(done()).toBeUndefined();

  // Confirmed: only now does the card say so, and it claims no push.
  await poll({ active: true, phase: "resolved", step: "Running tests…", remainingFiles: [] });
  expect(card()!.textContent).toContain("Running tests…");
  expect(done()!.textContent).toBe("All conflicts resolved. Waiting for the task to finish its checks…");
  expect(card()!.textContent).not.toContain("push");

  // The turn is over: Meridian commits, then pushes.
  await poll({ active: true, phase: "committing", step: "Committing this turn’s changes…", remainingFiles: [] });
  expect(card()!.textContent).toContain("Updating pull request #43…");
  expect(card()!.textContent).toContain("Committing this turn’s changes…");
  expect(done()).toBeUndefined();
  await poll({ active: true, phase: "pushing", step: "Pushing to PR #43…", remainingFiles: [] });
  expect(card()!.textContent).toContain("Pushing to PR #43…");
  expect(done()).toBeUndefined();

  // The attempt ended with the pull request still conflicted: the red banner is back, with nothing green.
  await poll(null);
  expect(card()).toBeUndefined();
  expect(banner()!.textContent).toContain("Pull request #43 has merge conflicts with main.");
  expect(rail().textContent).not.toContain("resolved");

  // A retry starts neutral again, whatever the attempt before it reached.
  await poll({ active: true, phase: "starting", step: "Starting the task’s session…", remainingFiles: [] });
  neutral("Starting the task’s session…");
  expect(banner()).toBeUndefined();

  // A stage the Bridge does not name is never read as success.
  await poll({ active: true, step: "Merging origin/main…", remainingFiles: [] });
  neutral("Merging origin/main…");

  // A merge that turned out clean is confirmed without any file ever being listed.
  await poll({ active: true, phase: "resolved", step: "Merging origin/main…", remainingFiles: [] });
  expect(done()).toBeDefined();
});

it("replaces the Group and Sort dropdowns with one View options button whose menu shows both current values", async () => {
  const chat = await mountMainWorkspace({
    initialStorage: { "meridian.taskSidebarGroupBy": "date", "meridian.taskSidebarSortBy": "title" },
  });

  expect(chat.find((node) => node.nodeName === "SELECT")).toBeUndefined();
  expect(chat.find(byLabel("Group by"))).toBeUndefined();
  expect(chat.find(byLabel("Sort by"))).toBeUndefined();
  expect(chat.findAll(byLabel("View options"))).toHaveLength(1);
  expect(viewButton(chat).attributes.get("title")).toBe("Group and sort");
  expect(viewButton(chat).attributes.get("aria-haspopup")).toBe("menu");
  expect(viewButton(chat).attributes.get("aria-expanded")).toBe("false");
  expect(viewMenu(chat)).toBeUndefined();

  await chat.click(viewButton(chat));
  expect(viewButton(chat).attributes.get("aria-expanded")).toBe("true");
  const items = viewMenu(chat)!.children.flatMap((node) => node.nodeName === "BUTTON" ? [node] : node.children)
    .filter((node) => node.attributes.get("role") === "menuitem");
  expect(items.map((node) => node.textContent)).toEqual(["GroupingDate", "OrderingTitle", "Reset to defaults"]);
  expect(viewRow(chat, "Grouping").attributes.get("aria-haspopup")).toBe("menu");
  expect(viewRow(chat, "Grouping").attributes.get("aria-expanded")).toBe("false");
  // Focus moves into the menu, and there is no Collapse all item: the sidebar has no such capability to call.
  expect(document.activeElement).toBe(viewRow(chat, "Grouping"));
  expect(viewMenu(chat)!.textContent).not.toContain("Collapse all");

  // Pressing the button again closes the menu.
  await chat.click(viewButton(chat));
  expect(viewMenu(chat)).toBeUndefined();
  expect(viewButton(chat).attributes.get("aria-expanded")).toBe("false");
});

it("applies each Grouping and Ordering choice at once, keeps the menu open, and moves the check mark and row value", async () => {
  const chat = await mountMainWorkspace();
  const checked = (row: "Grouping" | "Ordering") =>
    viewChoices(chat, row).filter((node) => node.attributes.get("aria-checked") === "true").map((node) => node.textContent);
  const groupsAttr = () => chat.find(byClass("project-chat-groups"))!.attributes.get("data-group-by");

  await chat.click(viewButton(chat));
  await chat.click(viewRow(chat, "Grouping"));
  expect(viewRow(chat, "Grouping").attributes.get("aria-expanded")).toBe("true");
  expect(viewChoices(chat, "Grouping").map((node) => node.textContent)).toEqual(["Project", "Status", "Date", "None"]);
  expect(checked("Grouping")).toEqual(["Project"]);

  for (const [label, value] of [["Status", "status"], ["Date", "date"], ["None", "none"], ["Project", "project"]] as const) {
    await pickSidebarView(chat, "Grouping", label);
    expect(chat.storage.get("meridian.taskSidebarGroupBy")).toBe(value);
    expect(groupsAttr()).toBe(value);
    expect(checked("Grouping")).toEqual([label]);
    expect(viewRow(chat, "Grouping").textContent).toBe(`Grouping${label}`);
    expect(viewMenu(chat)).toBeDefined();
  }

  // The other setting can be changed without reopening the menu; only one submenu is open at a time.
  await chat.click(viewRow(chat, "Ordering"));
  expect(chat.find(byMenu("Grouping"))).toBeUndefined();
  expect(viewChoices(chat, "Ordering").map((node) => node.textContent)).toEqual(["Recent", "Status", "Project", "Title", "Created"]);
  expect(checked("Ordering")).toEqual(["Recent"]);
  for (const [label, value] of [["Status", "status"], ["Project", "project"], ["Title", "title"], ["Created", "created"], ["Recent", "recent"]] as const) {
    await pickSidebarView(chat, "Ordering", label);
    expect(chat.storage.get("meridian.taskSidebarSortBy")).toBe(value);
    expect(checked("Ordering")).toEqual([label]);
    expect(viewRow(chat, "Ordering").textContent).toBe(`Ordering${label}`);
    expect(viewMenu(chat)).toBeDefined();
  }
});

it("resets grouping and ordering to their defaults from the View options menu, and disables Reset when already there", async () => {
  const chat = await mountMainWorkspace({
    initialStorage: { "meridian.taskSidebarGroupBy": "status", "meridian.taskSidebarSortBy": "created" },
  });
  const reset = () => viewMenu(chat)!.find((node) => node.nodeName === "BUTTON" && node.textContent === "Reset to defaults")!;

  await chat.click(viewButton(chat));
  expect(reset().disabled).toBe(false);
  await chat.click(reset());
  expect(chat.storage.get("meridian.taskSidebarGroupBy")).toBe("project");
  expect(chat.storage.get("meridian.taskSidebarSortBy")).toBe("recent");
  expect(chat.find(byClass("project-chat-groups"))!.attributes.get("data-group-by")).toBe("project");
  expect(viewRow(chat, "Grouping").textContent).toBe("GroupingProject");
  expect(viewRow(chat, "Ordering").textContent).toBe("OrderingRecent");
  expect(reset().disabled).toBe(true);
  // The menu stays open and focus leaves the now-disabled item.
  expect(document.activeElement).toBe(viewRow(chat, "Grouping"));

  // Changing only one setting enables Reset again.
  await pickSidebarView(chat, "Ordering", "Title");
  expect(reset().disabled).toBe(false);
});

it("closes the View options menu on Escape and on an outside click, returning focus to the button", async () => {
  const chat = await mountMainWorkspace();
  const pressAt = (target: unknown) => act(async () => {
    const event = new Event("pointerdown");
    Object.defineProperty(event, "target", { value: target });
    document.dispatchEvent(event);
  });

  // Escape closes an open submenu first, then the menu.
  await chat.click(viewButton(chat));
  await chat.click(viewRow(chat, "Ordering"));
  expect(chat.find(byMenu("Ordering"))).toBeDefined();
  await chat.escape();
  expect(chat.find(byMenu("Ordering"))).toBeUndefined();
  expect(viewMenu(chat)).toBeDefined();
  expect(document.activeElement).toBe(viewRow(chat, "Ordering"));
  await chat.escape();
  expect(viewMenu(chat)).toBeUndefined();
  expect(document.activeElement).toBe(viewButton(chat));

  // A press inside the menu keeps it open; a press anywhere else closes it.
  await chat.click(viewButton(chat));
  await chat.click(viewRow(chat, "Grouping"));
  await pressAt(viewChoices(chat, "Grouping")[1]);
  expect(viewMenu(chat)).toBeDefined();
  await pressAt(viewButton(chat));
  expect(viewMenu(chat)).toBeDefined();
  await pressAt(document.body);
  expect(viewMenu(chat)).toBeUndefined();
  expect(chat.find(byMenu("Grouping"))).toBeUndefined();
  expect(document.activeElement).toBe(viewButton(chat));
});

it("drives the View options menu from the keyboard: arrows move, Right opens a submenu, Left leaves it", async () => {
  const chat = await mountMainWorkspace({ initialStorage: { "meridian.taskSidebarSortBy": "title" } });
  const popover = () => chat.find(byClass("project-chat-view-menu"))!;
  const key = (name: string) => chat.fire(popover(), "onKeyDown", { key: name });
  const focused = () => (document.activeElement as unknown as TestNode | null)?.textContent;

  await chat.click(viewButton(chat));
  expect(focused()).toBe("GroupingProject");
  await key("ArrowDown");
  expect(focused()).toBe("OrderingTitle");
  // Ordering is not at its default, so Reset is reachable.
  await key("ArrowDown");
  expect(focused()).toBe("Reset to defaults");
  await key("ArrowDown");
  expect(focused()).toBe("GroupingProject");
  await key("ArrowUp");
  expect(focused()).toBe("Reset to defaults");
  await key("Home");
  expect(focused()).toBe("GroupingProject");
  await key("End");
  await key("ArrowUp");
  expect(focused()).toBe("OrderingTitle");

  // Right opens the submenu with focus on the current choice.
  await key("ArrowRight");
  expect(chat.find(byMenu("Ordering"))).toBeDefined();
  expect(focused()).toBe("Title");
  await key("ArrowDown");
  expect(focused()).toBe("Created");
  await key("ArrowDown");
  expect(focused()).toBe("Recent");
  // Enter on a choice is the button's own click: it applies and the submenu stays open.
  await chat.click(document.activeElement as unknown as TestNode);
  expect(chat.storage.get("meridian.taskSidebarSortBy")).toBe("recent");
  expect(chat.find(byMenu("Ordering"))).toBeDefined();

  // Left closes the submenu and puts focus back on its row.
  await key("ArrowLeft");
  expect(chat.find(byMenu("Ordering"))).toBeUndefined();
  expect(focused()).toBe("OrderingRecent");
  // With both settings at their defaults, Reset is disabled and the arrows skip it.
  await key("ArrowDown");
  expect(focused()).toBe("GroupingProject");

  // Enter on a row is its click: it opens that submenu.
  await chat.click(document.activeElement as unknown as TestNode);
  expect(chat.find(byMenu("Grouping"))).toBeDefined();
  expect(focused()).toBe("Project");

  // Tab closes the whole menu and hands focus back to the button.
  await key("Tab");
  expect(viewMenu(chat)).toBeUndefined();
  expect(document.activeElement).toBe(viewButton(chat));
});

it("opens View options submenus beside the menu on a wide screen and inside it when there is no room", async () => {
  const wide = await mountMainWorkspace();
  await wide.click(viewButton(wide));
  await wide.click(viewRow(wide, "Grouping"));
  const widePopover = wide.find(byClass("project-chat-view-menu"))!;
  expect(widePopover.attributes.get("data-submenu-side")).toBe("right");
  // A flyout is a sibling of the main panel, not nested in it.
  expect(viewMenu(wide)!.find(byMenu("Grouping"))).toBeUndefined();
  expect(widePopover.find(byMenu("Grouping"))).toBeDefined();
  await wide.click(viewButton(wide));

  (wide.window as unknown as { innerWidth: number }).innerWidth = 360;
  await wide.click(viewButton(wide));
  await wide.click(viewRow(wide, "Ordering"));
  const narrowPopover = wide.find(byClass("project-chat-view-menu"))!;
  expect(narrowPopover.attributes.get("data-submenu-side")).toBe("inline");
  expect(viewMenu(wide)!.find(byMenu("Ordering"))).toBeDefined();
  // The menu itself is clamped inside the viewport.
  const placed = narrowPopover.style as { left?: string; width?: string };
  const left = Number.parseInt(placed.left ?? "", 10);
  const width = Number.parseInt(placed.width ?? "", 10);
  expect(left).toBeGreaterThanOrEqual(8);
  expect(left + width).toBeLessThanOrEqual(360 - 8);
  await pickSidebarView(wide, "Ordering", "Created");
  expect(wide.storage.get("meridian.taskSidebarSortBy")).toBe("created");
});

it("switches Group by across Project, Status, Date, and None with persistence, proper buckets, and project badges", async () => {
  const now = new Date();
  const isoOffsetDays = (daysAgo: number, hoursOffset = 0) => {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, 12 + hoursOffset, 0, 0);
    return d.toISOString();
  };

  const mkMain = (running = false, model = "claude:claude-opus-5-5") => ({
    id: "main", title: "Project chat", model, provider: "claude", kind: "project-chat",
    branch: null, folder: null, running, commits: 0, pr: null, landed: false, createdAt: null, updatedAt: null,
  });
  const mkTask = (
    id: string,
    title: string,
    opts: {
      running?: boolean;
      merging?: boolean;
      done?: boolean;
      pr?: Record<string, unknown> | null;
      updatedAt?: string;
      createdAt?: string;
    } = {},
  ) => ({
    id, title, model: "codex:gpt", provider: "codex", kind: "task",
    branch: `task/${id}`, folder: `C:/Tasks/${id}`,
    running: Boolean(opts.running), merging: Boolean(opts.merging),
    commits: 1, pr: opts.pr ?? null, landed: false, done: Boolean(opts.done),
    createdAt: opts.createdAt ?? opts.updatedAt ?? isoOffsetDays(0),
    updatedAt: opts.updatedAt ?? isoOffsetDays(0),
  });

  const chat = await mountMainWorkspace({
    projects: [
      { key: "alpha", name: "Alpha", folder: "C:/Projects/Alpha", pinned: true },
      { key: "beta", name: "Beta", folder: "C:/Projects/Beta", pinned: false },
    ],
    sessionsByProject: {
      alpha: [
        mkMain(true),
        mkTask("t-today", "Today working", { running: true, updatedAt: isoOffsetDays(0, 2) }),
        mkTask("t-yest", "Yesterday conflict", {
          pr: { number: 55, url: "https://example.test/a/pull/55", state: "open", conflicted: true },
          updatedAt: isoOffsetDays(1),
        }),
        mkTask("t-done", "Finished task", { done: true, updatedAt: isoOffsetDays(0, -1) }),
      ],
      beta: [
        mkMain(false),
        mkTask("t-week", "This week merging", { merging: true, updatedAt: isoOffsetDays(3) }),
        mkTask("t-older", "Older waiting", { updatedAt: isoOffsetDays(14) }),
      ],
    },
  });

  const sections = () =>
    chat.findAll((node) => node.nodeName === "SECTION" && (node.attributes.get("class") ?? "").includes("project-chat-group"));
  const sectionByLabel = (label: string) =>
    sections().find((node) => node.attributes.get("aria-label") === label);
  const taskTitlesIn = (node: TestNode | undefined) =>
    (node ? (() => {
      const titles: string[] = [];
      const walk = (n: TestNode) => {
        if (n.attributes.get("class") === "project-chat-session-title") titles.push(n.textContent);
        for (const c of n.children) walk(c);
      };
      walk(node);
      return titles;
    })() : []);

  // Default: Project grouping (no project badge on task rows).
  expect(sections().map((s) => s.attributes.get("aria-label"))).toEqual(["Alpha", "Beta"]);
  expect(chat.find(byClass("project-chat-project-badge"))).toBeUndefined();

  // Switch to Status grouping: Project Chats stays at top (running Alpha chat does NOT bounce into Working).
  await pickSidebarView(chat, "Grouping", "Status");
  expect(chat.storage.get("meridian.taskSidebarGroupBy")).toBe("status");
  expect(sections().map((s) => s.attributes.get("aria-label"))).toEqual(["Project Chats", "Working", "Needs you"]);
  expect(taskTitlesIn(sectionByLabel("Project Chats"))).toEqual(["Alpha", "Beta"]);
  expect(taskTitlesIn(sectionByLabel("Working"))).toEqual(["Today working", "This week merging"]);
  expect(taskTitlesIn(sectionByLabel("Needs you"))).toEqual(["Yesterday conflict", "Older waiting"]);
  // Project badge appears on task rows in non-Project grouping.
  expect(sectionByLabel("Working")?.find(byClass("project-chat-project-badge"))?.textContent).toBe("Alpha");
  // Done (1) is collapsible at the bottom.
  const doneToggle = () => chat.find((n) => n.nodeName === "BUTTON" && n.textContent.includes("Done (1)"))!;
  expect(doneToggle().attributes.get("aria-expanded")).toBe("false");
  await chat.click(doneToggle());
  expect(doneToggle().attributes.get("aria-expanded")).toBe("true");
  expect(chat.find((n) => (n.attributes.get("class") ?? "").includes("project-chat-completed-flat"))?.textContent).toContain("Finished task");

  // Switch to Date grouping: Today, Yesterday, This week, Older + Project Chats at top.
  await pickSidebarView(chat, "Grouping", "Date");
  expect(chat.storage.get("meridian.taskSidebarGroupBy")).toBe("date");
  expect(sections().map((s) => s.attributes.get("aria-label"))).toEqual([
    "Project Chats", "Today", "Yesterday", "This week", "Older",
  ]);
  expect(taskTitlesIn(sectionByLabel("Today"))).toEqual(["Today working"]);
  expect(taskTitlesIn(sectionByLabel("Yesterday"))).toEqual(["Yesterday conflict"]);
  expect(taskTitlesIn(sectionByLabel("This week"))).toEqual(["This week merging"]);
  expect(taskTitlesIn(sectionByLabel("Older"))).toEqual(["Older waiting"]);

  // Switch to None (flat) grouping: Project Chats + single flat Tasks list.
  await pickSidebarView(chat, "Grouping", "None");
  expect(chat.storage.get("meridian.taskSidebarGroupBy")).toBe("none");
  expect(sections().map((s) => s.attributes.get("aria-label"))).toEqual(["Project Chats", "Tasks"]);
  expect(taskTitlesIn(sectionByLabel("Tasks"))).toEqual([
    "Today working", "Yesterday conflict", "This week merging", "Older waiting",
  ]);

  // Switch back to Project grouping.
  await pickSidebarView(chat, "Grouping", "Project");
  expect(chat.storage.get("meridian.taskSidebarGroupBy")).toBe("project");
  expect(sections().map((s) => s.attributes.get("aria-label"))).toEqual(["Alpha", "Beta"]);
});

it("sorts tasks by Recent, Status, Project, Title, and Created with localStorage persistence", async () => {
  const mkMain = () => ({
    id: "main", title: "Project chat", model: "claude:claude-opus-5-5", provider: "claude", kind: "project-chat",
    branch: null, folder: null, running: false, commits: 0, pr: null, landed: false, createdAt: null, updatedAt: null,
  });
  const mkTask = (
    id: string,
    title: string,
    opts: {
      running?: boolean;
      merging?: boolean;
      pr?: Record<string, unknown> | null;
      createdAt: string;
      updatedAt: string;
    },
  ) => ({
    id, title, model: "codex:gpt", provider: "codex", kind: "task",
    branch: `task/${id}`, folder: `C:/Tasks/${id}`,
    running: Boolean(opts.running), merging: Boolean(opts.merging),
    commits: 1, pr: opts.pr ?? null, landed: false, done: false,
    createdAt: opts.createdAt, updatedAt: opts.updatedAt,
  });

  const chat = await mountMainWorkspace({
    projects: [
      { key: "zeta", name: "Zeta", folder: "C:/Projects/Zeta", pinned: true },
      { key: "alpha", name: "Alpha", folder: "C:/Projects/Alpha", pinned: false },
    ],
    sessionsByProject: {
      zeta: [
        mkMain(),
        mkTask("t-wait-new", "charlie waiting", {
          createdAt: "2026-12-01T10:00:00.000Z",
          updatedAt: "2026-12-07T15:00:00.000Z",
        }),
        mkTask("t-work", "Bravo working", {
          running: true,
          createdAt: "2026-12-05T10:00:00.000Z",
          updatedAt: "2026-12-07T12:00:00.000Z",
        }),
      ],
      alpha: [
        mkMain(),
        mkTask("t-merge", "Delta merging", {
          merging: true,
          createdAt: "2026-12-02T10:00:00.000Z",
          updatedAt: "2026-12-07T10:00:00.000Z",
        }),
        mkTask("t-conflict", "alpha conflict", {
          pr: { number: 9, url: "https://example.test/a/pull/9", state: "open", conflicted: true },
          createdAt: "2026-12-06T10:00:00.000Z",
          updatedAt: "2026-12-07T11:00:00.000Z",
        }),
        mkTask("t-pr", "Echo PR open", {
          pr: { number: 10, url: "https://example.test/a/pull/10", state: "open" },
          createdAt: "2026-12-04T10:00:00.000Z",
          updatedAt: "2026-12-07T13:00:00.000Z",
        }),
      ],
    },
  });

  // Switch to None (flat) so task order is directly observable in one list.
  await pickSidebarView(chat, "Grouping", "None");
  const flatTitles = () => {
    const flatSection = chat.find((n) => n.nodeName === "SECTION" && n.attributes.get("aria-label") === "Tasks")!;
    const out: string[] = [];
    const walk = (n: TestNode) => {
      if (n.attributes.get("class") === "project-chat-session-title") out.push(n.textContent);
      for (const c of n.children) walk(c);
    };
    walk(flatSection);
    return out;
  };

  // Default: Recent (updatedAt descending).
  expect(flatTitles()).toEqual([
    "charlie waiting", "Echo PR open", "Bravo working", "alpha conflict", "Delta merging",
  ]);

  // Status: merging -> working -> conflict -> waiting/pr (tie-broken by updatedAt desc).
  await pickSidebarView(chat, "Ordering", "Status");
  expect(chat.storage.get("meridian.taskSidebarSortBy")).toBe("status");
  expect(flatTitles()).toEqual([
    "Delta merging", "Bravo working", "alpha conflict", "charlie waiting", "Echo PR open",
  ]);

  // Project: pinned projects first (Zeta), then unpinned A-Z (Alpha), then updatedAt desc.
  await pickSidebarView(chat, "Ordering", "Project");
  expect(chat.storage.get("meridian.taskSidebarSortBy")).toBe("project");
  expect(flatTitles()).toEqual([
    "charlie waiting", "Bravo working", "Echo PR open", "alpha conflict", "Delta merging",
  ]);

  // Title: case-insensitive A-Z.
  await pickSidebarView(chat, "Ordering", "Title");
  expect(chat.storage.get("meridian.taskSidebarSortBy")).toBe("title");
  expect(flatTitles()).toEqual([
    "alpha conflict", "Bravo working", "charlie waiting", "Delta merging", "Echo PR open",
  ]);

  // Created: createdAt descending.
  await pickSidebarView(chat, "Ordering", "Created");
  expect(chat.storage.get("meridian.taskSidebarSortBy")).toBe("created");
  expect(flatTitles()).toEqual([
    "alpha conflict", "Bravo working", "Echo PR open", "Delta merging", "charlie waiting",
  ]);
});

it("keeps working tasks in place through mid-turn updates, moves a row when its turn starts, and buckets dates by the turn stamp", async () => {
  const now = new Date();
  const localIso = (daysAgo: number, hour: number, minute = 0) =>
    new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, hour, minute, 0).toISOString();
  const mkTask = (
    id: string,
    title: string,
    opts: { running?: boolean; createdAt: string; updatedAt: string; lastTurnAt?: string },
  ): Record<string, unknown> => ({
    id, title, model: "codex:gpt", provider: "codex", kind: "task",
    branch: `task/${id}`, folder: `C:/Tasks/${id}`, running: Boolean(opts.running),
    commits: 1, pr: null, landed: false, done: false, messageCount: 1,
    createdAt: opts.createdAt, updatedAt: opts.updatedAt,
    ...(opts.lastTurnAt ? { lastTurnAt: opts.lastTurnAt } : {}),
  });
  const main = {
    id: "main", title: "Project chat", model: "claude:claude-opus-5-5", provider: "claude", kind: "project-chat",
    branch: null, folder: null, running: false, commits: 0, pr: null, landed: false, createdAt: null, updatedAt: null,
  };
  const sessionsByProject: Record<string, Array<Record<string, unknown>>> = {
    alpha: [
      main,
      mkTask("t-first", "First running", { running: true, createdAt: localIso(2, 9), updatedAt: localIso(0, 10), lastTurnAt: localIso(0, 10) }),
      mkTask("t-second", "Second running", { running: true, createdAt: localIso(2, 8), updatedAt: localIso(0, 9), lastTurnAt: localIso(0, 9) }),
      // Its last turn was yesterday; a rename today moved `updatedAt` only.
      mkTask("t-renamed", "Renamed today", { createdAt: localIso(3, 9), updatedAt: localIso(0, 11), lastTurnAt: localIso(1, 13) }),
      // Saved before the turn stamp existed: ordered and bucketed by `updatedAt`.
      mkTask("t-legacy", "Legacy session", { createdAt: localIso(5, 9), updatedAt: localIso(1, 12) }),
    ],
  };
  const chat = await mountMainWorkspace({
    projects: [{ key: "alpha", name: "Alpha", folder: "C:/Projects/Alpha", pinned: true }],
    sessionsByProject,
  });
  const titlesIn = (label: string) => {
    const section = chat.find((n) => n.nodeName === "SECTION" && n.attributes.get("aria-label") === label);
    const out: string[] = [];
    const walk = (n: TestNode) => {
      if (n.attributes.get("class") === "project-chat-session-title") out.push(n.textContent);
      for (const c of n.children) walk(c);
    };
    if (section) walk(section);
    return out;
  };
  const patch = (id: string, change: Record<string, unknown>) => {
    sessionsByProject.alpha = sessionsByProject.alpha!.map((row) => (row.id === id ? { ...row, ...change } : row));
  };

  await pickSidebarView(chat, "Grouping", "None");
  const settled = ["First running", "Second running", "Renamed today", "Legacy session"];
  expect(titlesIn("Tasks")).toEqual(settled);

  // Many interleaved mid-turn saves: each poll one of the two working tasks has the newer `updatedAt` and a
  // longer transcript. Neither row moves.
  for (let round = 0; round < 8; round++) {
    const id = round % 2 === 0 ? "t-second" : "t-first";
    patch(id, { updatedAt: localIso(0, 12, round + 1), messageCount: 2 + round, lastAssistantMessageId: `reply-${round}` });
    await chat.tickPoll();
    expect(titlesIn("Tasks")).toEqual(settled);
  }
  // The tiebreak inside another ordering holds still as well (both are Working).
  await pickSidebarView(chat, "Ordering", "Status");
  expect(titlesIn("Tasks").slice(0, 2)).toEqual(["First running", "Second running"]);
  patch("t-second", { updatedAt: localIso(0, 13) });
  await chat.tickPoll();
  expect(titlesIn("Tasks").slice(0, 2)).toEqual(["First running", "Second running"]);
  await pickSidebarView(chat, "Ordering", "Recent");

  // A new turn starting on the lower task moves it above.
  patch("t-second", { lastTurnAt: localIso(0, 14), updatedAt: localIso(0, 14) });
  await chat.tickPoll();
  expect(titlesIn("Tasks")).toEqual(["Second running", "First running", "Renamed today", "Legacy session"]);

  // Date buckets follow the turn stamp, not `updatedAt`.
  await pickSidebarView(chat, "Grouping", "Date");
  expect(titlesIn("Today")).toEqual(["Second running", "First running"]);
  expect(titlesIn("Yesterday")).toEqual(["Renamed today", "Legacy session"]);
});

it("lists Done and Merged tasks newest-finished first, whatever ordering is selected", async () => {
  const mkTask = (id: string, title: string, opts: Record<string, unknown>): Record<string, unknown> => ({
    id, title, model: "codex:gpt", provider: "codex", kind: "task",
    branch: `task/${id}`, folder: `C:/Tasks/${id}`, running: false,
    commits: 1, pr: null, landed: false, done: false, messageCount: 1,
    createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
    ...opts,
  });
  const main = {
    id: "main", title: "Project chat", model: "claude:claude-opus-5-5", provider: "claude", kind: "project-chat",
    branch: null, folder: null, running: false, commits: 0, pr: null, landed: false, createdAt: null, updatedAt: null,
  };
  const merged = (number: number, mergedAt?: string) =>
    ({ number, url: `https://example.test/a/pull/${number}`, state: "merged", ...(mergedAt ? { mergedAt } : {}) });
  const sessionsByProject: Record<string, Array<Record<string, unknown>>> = {
    alpha: [
      main,
      // Done: merged yesterday but opened and talked to today; alphabetically first.
      mkTask("d-yesterday", "Alpha merged yesterday", {
        done: true, landed: true, pr: merged(1, "2026-12-10T09:00:00.000Z"), completedAt: "2026-12-10T09:00:00.000Z",
        lastTurnAt: "2026-12-11T15:00:00.000Z", updatedAt: "2026-12-11T16:00:00.000Z",
      }),
      // Done: merged today, last turn days ago; alphabetically last.
      mkTask("d-today", "Zulu merged today", {
        done: true, landed: true, pr: merged(2, "2026-12-11T08:00:00.000Z"), completedAt: "2026-12-11T08:00:00.000Z",
        lastTurnAt: "2026-12-08T12:00:00.000Z", updatedAt: "2026-12-08T12:00:00.000Z",
      }),
      // Done: never merged, checked off by hand between the two.
      mkTask("d-marked", "Mike marked done", {
        done: true, completedAt: "2026-12-10T20:00:00.000Z", lastTurnAt: "2026-12-02T12:00:00.000Z",
      }),
      // Done before the time was recorded (a legacy landed row has no `done` flag): goes by its last turn.
      mkTask("d-legacy", "Bravo legacy", { done: undefined, landed: true, pr: merged(3), lastTurnAt: "2026-12-05T12:00:00.000Z", updatedAt: "2026-12-11T17:00:00.000Z" }),
      // Merged, not yet checked off.
      mkTask("m-old", "Charlie merged first", {
        landed: true, pr: merged(4, "2026-12-09T09:00:00.000Z"), completedAt: "2026-12-09T09:00:00.000Z",
        lastTurnAt: "2026-12-11T18:00:00.000Z",
      }),
      mkTask("m-new", "Yankee merged last", {
        landed: true, pr: merged(5, "2026-12-11T10:00:00.000Z"), completedAt: "2026-12-11T10:00:00.000Z",
        lastTurnAt: "2026-12-09T08:00:00.000Z",
      }),
    ],
    beta: [
      main,
      mkTask("b-done", "Beta done in between", { done: true, completedAt: "2026-12-10T12:00:00.000Z", lastTurnAt: "2026-12-11T19:00:00.000Z" }),
    ],
  };
  const chat = await mountMainWorkspace({
    projects: [
      { key: "alpha", name: "Alpha", folder: "C:/Projects/Alpha", pinned: true },
      { key: "beta", name: "Beta", folder: "C:/Projects/Beta", pinned: true },
    ],
    sessionsByProject,
    initialStorage: { "meridian.taskSidebarSortBy": "title" },
  });
  const titlesUnder = (node: TestNode | undefined) => {
    const out: string[] = [];
    const walk = (n: TestNode) => {
      if (n.attributes.get("class") === "project-chat-session-title") out.push(n.textContent);
      for (const c of n.children) walk(c);
    };
    if (node) walk(node);
    return out;
  };
  const section = (label: string) => chat.find((n) => n.nodeName === "SECTION" && n.attributes.get("aria-label") === label);
  const hasClass = (name: string) => (n: TestNode) => (n.attributes.get("class") ?? "").split(" ").includes(name);
  const doneToggle = (count: number) => chat.find((n) => n.nodeName === "BUTTON" && n.textContent.includes(`Done (${count})`))!;
  const alphaDone = ["Zulu merged today", "Mike marked done", "Alpha merged yesterday", "Bravo legacy"];

  // Project grouping, Title ordering: the active rows are alphabetical, the project's Done list is not.
  await chat.click(doneToggle(4));
  expect(titlesUnder(section("Alpha")?.find(hasClass("project-chat-session-list-completed")))).toEqual(alphaDone);

  // Every other ordering leaves the Done list exactly where it is.
  for (const ordering of ["Recent", "Status", "Project", "Created", "Title"]) {
    await pickSidebarView(chat, "Ordering", ordering);
    expect(titlesUnder(section("Alpha")?.find(hasClass("project-chat-session-list-completed")))).toEqual(alphaDone);
  }

  // Status grouping: the Merged group and the all-projects Done list go by finish time as well.
  await pickSidebarView(chat, "Grouping", "Status");
  expect(titlesUnder(section("Merged"))).toEqual(["Yankee merged last", "Charlie merged first"]);
  await chat.click(doneToggle(5));
  const allDone = ["Zulu merged today", "Mike marked done", "Beta done in between", "Alpha merged yesterday", "Bravo legacy"];
  expect(titlesUnder(chat.find(hasClass("project-chat-completed-flat")))).toEqual(allDone);

  // Nothing after completion moves a finished row: a later change, a reopened conversation, a PR refresh.
  sessionsByProject.alpha = sessionsByProject.alpha!.map((row) => (
    row.id === "d-yesterday" ? { ...row, updatedAt: "2026-12-11T23:00:00.000Z", lastTurnAt: "2026-12-11T23:00:00.000Z", messageCount: 9 }
      : row.id === "m-old" ? { ...row, updatedAt: "2026-12-11T23:30:00.000Z", pr: { ...(row.pr as object), base: "main" } }
        : row
  ));
  await chat.tickPoll();
  expect(titlesUnder(section("Merged"))).toEqual(["Yankee merged last", "Charlie merged first"]);
  expect(titlesUnder(chat.find(hasClass("project-chat-completed-flat")))).toEqual(allDone);
});

it("applies filter pills, search, unified project pinning, and More projects toggle in non-Project groupings", async () => {
  const mkMain = (running = false) => ({
    id: "main", title: "Project chat", model: "claude:claude-opus-5-5", provider: "claude", kind: "project-chat",
    branch: null, folder: null, running, commits: 0, pr: null, landed: false, createdAt: null, updatedAt: null,
  });
  const mkTask = (id: string, title: string, opts: { running?: boolean } = {}) => ({
    id, title, model: "codex:gpt", provider: "codex", kind: "task",
    branch: `task/${id}`, folder: `C:/Tasks/${id}`, running: Boolean(opts.running),
    commits: 1, pr: null, landed: false, done: false,
    createdAt: "2026-12-06T00:00:00.000Z", updatedAt: "2026-12-06T00:00:00.000Z",
  });

  const projects = [
    { key: "p1", name: "One", folder: "C:/Projects/One", pinned: true },
    { key: "p2", name: "Two", folder: "C:/Projects/Two", pinned: false },
    { key: "p3", name: "Three", folder: "C:/Projects/Three", pinned: false },
    { key: "p4", name: "Four", folder: "C:/Projects/Four", pinned: false },
    { key: "p5", name: "Five", folder: "C:/Projects/Five", pinned: false },
    { key: "p6", name: "Six", folder: "C:/Projects/Six", pinned: false },
    { key: "p7", name: "Seven", folder: "C:/Projects/Seven", pinned: false },
  ];
  const sessionsByProject: Record<string, Array<Record<string, unknown>>> = {
    p1: [mkMain(true), mkTask("t-run", "Active job", { running: true })],
    p2: [mkMain(false), mkTask("t-wait", "Waiting job")],
    p3: [mkMain(false)],
    p4: [mkMain(false)],
    p5: [mkMain(false)],
    p6: [mkMain(false)],
    p7: [mkMain(false)],
  };

  const chat = await mountMainWorkspace({ projects, sessionsByProject });
  await pickSidebarView(chat, "Grouping", "Status");

  const projectChatsSection = () =>
    chat.find((n) => n.nodeName === "SECTION" && n.attributes.get("aria-label") === "Project Chats");
  const filterPill = (label: string) =>
    chat.find((n) => n.nodeName === "BUTTON" && (n.attributes.get("class") ?? "").includes("project-chat-filter-pill") && n.textContent.startsWith(label))!;

  // With 7 projects in All mode and no search, pinned project shows directly and 6 unpinned sit under "More projects (6)".
  expect(projectChatsSection()?.textContent).toContain("One");
  expect(projectChatsSection()?.textContent).not.toContain("Two");
  const moreBtn = () => chat.find((n) => n.nodeName === "BUTTON" && n.textContent.includes("More projects (6)"))!;
  expect(moreBtn().attributes.get("aria-expanded")).toBe("false");
  await chat.click(moreBtn());
  expect(projectChatsSection()?.textContent).toContain("Two");

  // 1-click star on a Project Chat row calls canonical projects_set_pinned and pins Two to the top.
  await chat.click(chat.find(byLabel("Pin Two"))!);
  expect(chat.transportCalls.some((c) => c.command === "projects_set_pinned" && (c.args as { folder?: string; pinned?: boolean }).folder === "C:/Projects/Two" && (c.args as { pinned?: boolean }).pinned === true)).toBe(true);
  expect(chat.find(byLabel("Unpin Two"))?.attributes.get("aria-pressed")).toBe("true");

  // A working Project Chat stays exclusive to All.
  await chat.click(filterPill("Active"));
  expect(projectChatsSection()).toBeUndefined();
  const workingSection = chat.find((n) => n.nodeName === "SECTION" && n.attributes.get("aria-label") === "Working")!;
  const workingTitles: string[] = [];
  const collectTitles = (n: TestNode) => {
    if (n.attributes.get("class") === "project-chat-session-title") workingTitles.push(n.textContent);
    for (const c of n.children) collectTitles(c);
  };
  collectTitles(workingSection);
  expect(workingTitles).toEqual(["Active job"]);

  // Needs you pill shows only Waiting job (no Project Chats have unread/attention).
  await chat.click(filterPill("Needs you"));
  expect(projectChatsSection()).toBeUndefined();
  expect(chat.find((n) => n.nodeName === "SECTION" && n.attributes.get("aria-label") === "Needs you")?.textContent).toContain("Waiting job");

  // Search box filters across Project Chats and tasks, and shows empty state when nothing matches.
  await chat.click(filterPill("All"));
  const searchInput = chat.find(byLabel("Filter projects or tasks"))!;
  await chat.changeInput(searchInput, "Seven");
  expect(projectChatsSection()?.textContent).toContain("Seven");
  expect(projectChatsSection()?.textContent).not.toContain("One");

  await chat.changeInput(searchInput, "nonexistent-xyz");
  expect(chat.find(byClass("project-chat-filter-empty"))?.textContent).toContain("No matching projects or tasks.");
});

it("expands and restores the right Details rail width with localStorage persistence", async () => {
  const chat = await mountMainWorkspace();
  await chat.click(chat.find(byLabel("Show task details"))!);
  await act(async () => {});

  const aside = () => chat.find(byClass("project-chat-details"))!;
  const asideWidth = () => (aside().style as Record<string, string>).width;

  expect(asideWidth()).toBe("292px");
  const expandBtn = () => chat.find(byLabel("Expand details panel"))!;
  expect(expandBtn().attributes.get("aria-pressed")).toBe("false");

  // 1-click Expand widens the rail and persists to localStorage.
  await chat.click(expandBtn());
  expect(asideWidth()).toBe("480px");
  expect(chat.storage.get("meridian.projectChat.detailsWidth")).toBe("480");
  const restoreBtn = () => chat.find(byLabel("Restore details panel width"))!;
  expect(restoreBtn().attributes.get("aria-pressed")).toBe("true");

  // 1-click Restore returns to the compact default width and persists it.
  await chat.click(restoreBtn());
  expect(asideWidth()).toBe("292px");
  expect(chat.storage.get("meridian.projectChat.detailsWidth")).toBe("292");
  expect(expandBtn().attributes.get("aria-pressed")).toBe("false");
});

it("resizes the Details rail via pointer drag and keyboard, clamps bounds, and resets on double-click", async () => {
  const chat = await mountMainWorkspace();
  await chat.click(chat.find(byLabel("Show task details"))!);
  await act(async () => {});

  const aside = () => chat.find(byClass("project-chat-details"))!;
  const asideWidth = () => (aside().style as Record<string, string>).width;
  const separator = () => chat.find(byLabel("Resize details panel"))!;

  expect(separator().attributes.get("role")).toBe("separator");
  expect(separator().attributes.get("aria-orientation")).toBe("vertical");
  expect(separator().attributes.get("tabindex")).toBe("0");
  expect(separator().attributes.get("aria-valuenow")).toBe("292");

  // Drag left widens the right rail, sets resizing state, and disables body text selection.
  await chat.fire(separator(), "onPointerDown", { pointerId: 1, button: 0, clientX: 900 });
  expect(separator().attributes.get("data-resizing")).toBe("true");
  expect((document.body.style as unknown as Record<string, string>).userSelect).toBe("none");

  await chat.fire(separator(), "onPointerMove", { pointerId: 1, clientX: 780 });
  expect(asideWidth()).toBe("412px");

  // Dragging past max clamps at 680px; dragging past min clamps at 240px.
  await chat.fire(separator(), "onPointerMove", { pointerId: 1, clientX: 100 });
  expect(asideWidth()).toBe("680px");
  await chat.fire(separator(), "onPointerMove", { pointerId: 1, clientX: 1500 });
  expect(asideWidth()).toBe("240px");

  // Release persists the chosen width and restores body text selection.
  await chat.fire(separator(), "onPointerMove", { pointerId: 1, clientX: 800 });
  await chat.fire(separator(), "onPointerUp", { pointerId: 1 });
  expect(asideWidth()).toBe("392px");
  expect(separator().attributes.get("data-resizing")).toBeUndefined();
  expect((document.body.style as unknown as Record<string, string>).userSelect).toBeUndefined();
  expect(chat.storage.get("meridian.projectChat.detailsWidth")).toBe("392");

  // Keyboard ArrowLeft widens by 24px and ArrowRight narrows by 24px.
  await chat.fire(separator(), "onKeyDown", { key: "ArrowLeft" });
  expect(asideWidth()).toBe("416px");
  expect(chat.storage.get("meridian.projectChat.detailsWidth")).toBe("416");

  await chat.fire(separator(), "onKeyDown", { key: "ArrowRight" });
  expect(asideWidth()).toBe("392px");
  expect(chat.storage.get("meridian.projectChat.detailsWidth")).toBe("392");

  // Keyboard Enter toggles expanded width.
  await chat.fire(separator(), "onKeyDown", { key: "Enter" });
  expect(asideWidth()).toBe("480px");
  expect(chat.storage.get("meridian.projectChat.detailsWidth")).toBe("480");

  // Double-click resets to default width (292px).
  await chat.fire(separator(), "onDoubleClick");
  expect(asideWidth()).toBe("292px");
  expect(chat.storage.get("meridian.projectChat.detailsWidth")).toBe("292");
});

it("renders an interrupted-by-restart callout with a 1-click Resume button and stopped tool status", async () => {
  const chat = await mountChat();
  const fetchMock = vi.mocked(globalThis.fetch);
  fetchMock.mockResolvedValueOnce(Response.json({ ok: true }));

  await chat.emit({
    ...snapshot,
    turnId: null,
    messages: [
      { id: "u1", role: "user", text: "Fix the failing test" },
      { id: "t1", role: "tool", title: "Bash: pnpm test", text: "$ pnpm test", status: "interrupted" },
      {
        id: "n1",
        role: "notice",
        status: "interrupted",
        text: "Interrupted by Bridge restart. Send a message or click Resume to continue where this left off.",
      },
    ],
  });

  const toolGroup = chat.find((n) => (n.attributes.get("class") ?? "").includes("project-chat-activity-item"))!;
  expect(toolGroup.attributes.get("data-status")).toBe("interrupted");
  expect(toolGroup.textContent).toContain("Interrupted");
  expect(toolGroup.textContent).not.toContain("Running");

  const callout = chat.find((n) => (n.attributes.get("class") ?? "").includes("project-chat-interrupted"))!;
  expect(callout.attributes.get("data-status")).toBe("interrupted");
  expect(callout.textContent).toContain("Interrupted by Bridge restart.");

  const resumeBtn = chat.find((n) => n.nodeName === "BUTTON" && n.textContent === "Resume")!;
  expect(resumeBtn).toBeDefined();
  await chat.click(resumeBtn);

  const sendCall = fetchMock.mock.calls.find(([url]) => String(url).includes("/project-chat/send"));
  expect(sendCall).toBeDefined();
  expect(JSON.parse(String(sendCall![1]?.body))).toEqual(expect.objectContaining({
    project: "project-a",
    text: "Continue from where you were interrupted.",
    attachments: [],
  }));

  // While a turn is running, the Resume button is hidden.
  await chat.emit({
    ...snapshot,
    turnId: "turn-2",
    messages: [
      { id: "u1", role: "user", text: "Fix the failing test" },
      {
        id: "n1",
        role: "notice",
        status: "interrupted",
        text: "Interrupted by Bridge restart. Send a message or click Resume to continue where this left off.",
      },
    ],
  });
  expect(chat.find((n) => (n.attributes.get("class") ?? "").includes("project-chat-interrupted"))).toBeDefined();
  expect(chat.find((n) => n.nodeName === "BUTTON" && n.textContent === "Resume")).toBeUndefined();

  // Once a follow-up message arrives after the notice, the Resume button stays hidden even when idle.
  await chat.emit({
    ...snapshot,
    turnId: null,
    messages: [
      { id: "u1", role: "user", text: "Fix the failing test" },
      {
        id: "n1",
        role: "notice",
        status: "interrupted",
        text: "Interrupted by Bridge restart. Send a message or click Resume to continue where this left off.",
      },
      { id: "u2", role: "user", text: "Continue from where you were interrupted." },
    ],
  });
  expect(chat.find((n) => n.nodeName === "BUTTON" && n.textContent === "Resume")).toBeUndefined();
});

it("hides the Resume button on a landed (read-only) task", async () => {
  fixture.mounted = true;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  const document = Object.assign(new EventTarget(), {
    nodeType: 9,
    body: undefined as unknown as TestNode,
    createElement: (tag: string) => new TestNode(document, tag.toUpperCase()),
    createElementNS: (_ns: string, tag: string) => new TestNode(document, tag.toUpperCase()),
    createTextNode: (text: string) => Object.assign(new TestNode(document, "#text", 3), { nodeValue: text }),
  });
  document.body = new TestNode(document, "BODY");
  const motion = Object.assign(new EventTarget(), { matches: false });
  const window = Object.assign(new EventTarget(), { document, HTMLIFrameElement: class {}, matchMedia: () => motion });
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("HTMLElement", TestNode);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => key === "meridian.selectedTask"
      ? JSON.stringify({ projectKey: "project-a", sessionId: "t-landed" })
      : null,
    setItem: () => {},
  });
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => {});

  let writer!: ReadableStreamDefaultController<Uint8Array>;
  const streamBody = new ReadableStream<Uint8Array>({ start: (controller) => { writer = controller; } });
  const sessions = [
    {
      id: "main", title: "Project chat", model: "codex:gpt", provider: "codex", kind: "project-chat",
      branch: null, folder: null, running: false, commits: 0, pr: null, landed: false, createdAt: null, updatedAt: null,
    },
    {
      id: "t-landed", title: "Merged task", model: "codex:gpt", provider: "codex", kind: "task",
      branch: "task/t-landed", folder: "C:/Tasks/t-landed", running: false, commits: 1,
      pr: { number: 12, url: "https://example.test/pr/12", state: "merged" as const }, landed: true,
      createdAt: "2026-12-06T00:00:00.000Z", updatedAt: "2026-12-06T00:00:00.000Z",
    },
  ];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/projects")) {
      return Response.json([{ key: "project-a", name: "Project A", folder: "C:/Projects/A" }]);
    }
    if (url.includes("/project-chat/sessions")) {
      return Response.json({ sessions });
    }
    if (url.includes("/project-chat/stream")) {
      return new Response(streamBody);
    }
    return Response.json({ ok: true });
  }));

  let renders = 0;
  const container = document.createElement("div");
  root = createRoot(container as unknown as HTMLElement);
  await act(async () => root?.render(
    <Profiler id="workspace" onRender={() => { renders++; }}>
      <ProjectChat mode="main" onClose={() => {}} />
    </Profiler>,
  ));
  await act(async () => {
    writer.enqueue(new TextEncoder().encode(JSON.stringify({
      ...snapshot,
      turnId: null,
      messages: [{
        id: "n1",
        role: "notice",
        status: "interrupted",
        text: "Interrupted by Bridge restart. Send a message or click Resume to continue where this left off.",
      }],
    }) + "\n"));
  });

  expect(container.find((n) => (n.attributes.get("class") ?? "").includes("project-chat-interrupted"))).toBeDefined();
  expect(container.find((n) => n.nodeName === "BUTTON" && n.textContent === "Resume")).toBeUndefined();
});

it("hides the composer and renders the read-only footer on landed tasks, and omits it on active tasks", async () => {
  async function mountWithSelected(
    selectedSessionId: string,
    sessions: Array<Record<string, unknown>>,
  ): Promise<TestNode> {
    if (root) {
      act(() => root?.unmount());
      root = undefined;
    }
    fixture.mounted = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const document = Object.assign(new EventTarget(), {
      nodeType: 9,
      body: undefined as unknown as TestNode,
      createElement: (tag: string) => new TestNode(document, tag.toUpperCase()),
      createElementNS: (_ns: string, tag: string) => new TestNode(document, tag.toUpperCase()),
      createTextNode: (text: string) => Object.assign(new TestNode(document, "#text", 3), { nodeValue: text }),
    });
    document.body = new TestNode(document, "BODY");
    const motion = Object.assign(new EventTarget(), { matches: false });
    const window = Object.assign(new EventTarget(), { document, HTMLIFrameElement: class {}, matchMedia: () => motion });
    vi.stubGlobal("window", window);
    vi.stubGlobal("document", document);
    vi.stubGlobal("HTMLElement", TestNode);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => key === "meridian.selectedTask"
        ? JSON.stringify({ projectKey: "project-a", sessionId: selectedSessionId })
        : null,
      setItem: () => {},
    });
    vi.stubGlobal("requestAnimationFrame", () => 1);
    vi.stubGlobal("cancelAnimationFrame", () => {});

    let writer!: ReadableStreamDefaultController<Uint8Array>;
    const streamBody = new ReadableStream<Uint8Array>({ start: (controller) => { writer = controller; } });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/projects")) {
        return Response.json([{ key: "project-a", name: "Project A", folder: "C:/Projects/A" }]);
      }
      if (url.includes("/project-chat/sessions")) {
        return Response.json({ sessions });
      }
      if (url.includes("/project-chat/stream")) {
        return new Response(streamBody);
      }
      return Response.json({ ok: true });
    }));

    const container = document.createElement("div");
    root = createRoot(container as unknown as HTMLElement);
    await act(async () => root?.render(<ProjectChat mode="main" onClose={() => {}} />));
    await act(async () => {
      writer.enqueue(new TextEncoder().encode(JSON.stringify({ ...snapshot, turnId: null, messages: [] }) + "\n"));
    });
    return container;
  }

  const baseSessions = [
    {
      id: "main", title: "Project chat", model: "codex:gpt", provider: "codex", kind: "project-chat",
      branch: null, folder: null, running: false, commits: 0, pr: null, landed: false, createdAt: null, updatedAt: null,
    },
    {
      id: "t-landed-pr", title: "Merged PR task", model: "codex:gpt", provider: "codex", kind: "task",
      branch: "task/t-landed-pr", folder: "C:/Tasks/t-landed-pr", running: false, commits: 2,
      pr: { number: 42, url: "https://example.test/pr/42", state: "merged" as const }, landed: true,
      createdAt: "2026-12-06T00:00:00.000Z", updatedAt: "2026-12-06T00:00:00.000Z",
    },
    {
      id: "t-landed-no-pr", title: "Merged without PR", model: "codex:gpt", provider: "codex", kind: "task",
      branch: "task/t-landed-no-pr", folder: "C:/Tasks/t-landed-no-pr", running: false, commits: 1,
      pr: null, landed: true,
      createdAt: "2026-12-06T00:00:00.000Z", updatedAt: "2026-12-06T00:00:00.000Z",
    },
    {
      id: "t-active", title: "Active task", model: "codex:gpt", provider: "codex", kind: "task",
      branch: "task/t-active", folder: "C:/Tasks/t-active", running: false, commits: 1,
      pr: { number: 43, url: "https://example.test/pr/43", state: "open" as const }, landed: false,
      createdAt: "2026-12-06T00:00:00.000Z", updatedAt: "2026-12-06T00:00:00.000Z",
    },
  ];

  // 1. Landed task with PR URL: hides composer and shows read-only footer with external PR link.
  const landedPr = await mountWithSelected("t-landed-pr", baseSessions);
  const landedPrComposer = landedPr.find(byClass("project-chat-composer"))!;
  expect(landedPrComposer.attributes.has("hidden")).toBe(true);
  const landedPrFooter = landedPr.find((n) => (n.attributes.get("class") ?? "").includes("project-chat-landed-footer"))!;
  expect(landedPrFooter).toBeDefined();
  expect(landedPrFooter.attributes.get("role")).toBe("status");
  expect(landedPrFooter.textContent).toBe("PR #42 merged · Branch finished · Read-only");
  const prLink = landedPrFooter.find((n) => n.nodeName === "A")!;
  expect(prLink).toBeDefined();
  expect(prLink.textContent).toBe("PR #42");
  expect(prLink.attributes.get("href")).toBe("https://example.test/pr/42");
  expect(prLink.attributes.get("target")).toBe("_blank");
  expect(prLink.attributes.get("rel")).toBe("noreferrer");

  // 2. Landed task without PR: shows generic Branch finished · Read-only footer without a link.
  const landedNoPr = await mountWithSelected("t-landed-no-pr", baseSessions);
  const landedNoPrFooter = landedNoPr.find((n) => (n.attributes.get("class") ?? "").includes("project-chat-landed-footer"))!;
  expect(landedNoPrFooter).toBeDefined();
  expect(landedNoPrFooter.textContent).toBe("Branch finished · Read-only");
  expect(landedNoPrFooter.find((n) => n.nodeName === "A")).toBeUndefined();

  // 3. Non-landed active task: keeps composer visible and omits the read-only footer.
  const active = await mountWithSelected("t-active", baseSessions);
  const activeComposer = active.find(byClass("project-chat-composer"))!;
  expect(activeComposer.attributes.has("hidden")).toBe(false);
  expect(active.find((n) => (n.attributes.get("class") ?? "").includes("project-chat-landed-footer"))).toBeUndefined();
});

it("splits unread Replied tasks (clearing to Idle on view) from actionable Needs you tasks", async () => {
  fixture.mounted = true;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  const document = Object.assign(new EventTarget(), {
    nodeType: 9,
    body: undefined as unknown as TestNode,
    createElement: (tag: string) => new TestNode(document, tag.toUpperCase()),
    createElementNS: (_ns: string, tag: string) => new TestNode(document, tag.toUpperCase()),
    createTextNode: (text: string) => Object.assign(new TestNode(document, "#text", 3), { nodeValue: text }),
  });
  document.body = new TestNode(document, "BODY");
  const motion = Object.assign(new EventTarget(), { matches: false });
  const window = Object.assign(new EventTarget(), { document, HTMLIFrameElement: class {}, matchMedia: () => motion });
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("HTMLElement", TestNode);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  const storage = new Map<string, string>([
    ["meridian.selectedTask", JSON.stringify({ projectKey: "project-a", sessionId: "main" })],
  ]);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
    removeItem: (key: string) => { storage.delete(key); },
  });
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => {});

  let sessions: Array<Record<string, unknown>> = [
    {
      id: "main", title: "Project chat", model: "codex:gpt", provider: "codex", kind: "project-chat",
      branch: null, folder: null, running: false, commits: 0, pr: null, landed: false,
      createdAt: null, updatedAt: null,
    },
    {
      id: "t-fyi", title: "Plain FYI reply", model: "codex:gpt", provider: "codex", kind: "task",
      branch: "task/t-fyi", folder: "C:/Tasks/t-fyi", running: false, commits: 0, pr: null, landed: false,
      messageCount: 2, lastAssistantMessageId: "a1",
      createdAt: "2026-12-08T09:50:00.000Z", updatedAt: "2026-12-08T10:00:00.000Z",
    },
    {
      id: "t-ready", title: "Ready task", model: "codex:gpt", provider: "codex", kind: "task",
      branch: "task/t-ready", folder: "C:/Tasks/t-ready", running: false, commits: 2, pr: null, landed: false,
      messageCount: 2, lastAssistantMessageId: "r1",
      createdAt: "2026-12-08T09:50:00.000Z", updatedAt: "2026-12-08T10:01:00.000Z",
    },
    {
      id: "t-pr-open", title: "Open PR task", model: "codex:gpt", provider: "codex", kind: "task",
      branch: "task/t-pr-open", folder: "C:/Tasks/t-pr-open", running: false, commits: 1,
      pr: { number: 10, url: "https://example.test/pr/10", state: "open" as const }, landed: false,
      createdAt: "2026-12-08T09:50:00.000Z", updatedAt: "2026-12-08T10:02:00.000Z",
    },
    {
      id: "t-pr-conflict", title: "Conflicted PR task", model: "codex:gpt", provider: "codex", kind: "task",
      branch: "task/t-pr-conflict", folder: "C:/Tasks/t-pr-conflict", running: false, commits: 1,
      pr: { number: 11, url: "https://example.test/pr/11", state: "open" as const, conflicted: true }, landed: false,
      createdAt: "2026-12-08T09:50:00.000Z", updatedAt: "2026-12-08T10:03:00.000Z",
    },
    {
      id: "t-approval", title: "Approval task", model: "codex:gpt", provider: "codex", kind: "task",
      branch: "task/t-approval", folder: "C:/Tasks/t-approval", running: true, needsAttention: true, commits: 0, pr: null, landed: false,
      createdAt: "2026-12-08T09:50:00.000Z", updatedAt: "2026-12-08T10:04:00.000Z",
    },
  ];

  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/projects")) {
      return Response.json([{ key: "project-a", name: "Project A", folder: "C:/Projects/A" }]);
    }
    if (url.includes("/project-chat/sessions")) {
      return Response.json({ sessions });
    }
    if (url.includes("/project-chat/stream")) {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(JSON.stringify({ ...snapshot, turnId: null, messages: [] }) + "\n"));
        },
      });
      return new Response(body);
    }
    return Response.json({ ok: true });
  }));

  let renders = 0;
  const container = document.createElement("div");
  root = createRoot(container as unknown as HTMLElement);
  await act(async () => root?.render(
    <Profiler id="workspace" onRender={() => { renders++; }}>
      <ProjectChat mode="main" onClose={() => {}} />
    </Profiler>,
  ));

  const findButton = (predicate: (node: TestNode) => boolean) =>
    container.find((n) => n.nodeName === "BUTTON" && predicate(n));
  const needsYouPill = () => findButton((n) => n.textContent.startsWith("Needs you"))!;
  const allPill = () => findButton((n) => n.textContent === "All")!;
  const taskButton = (title: string) =>
    findButton((n) => (n.attributes.get("class") ?? "").includes("project-chat-session") && n.textContent.includes(title));

  const clickNode = (node: TestNode) => act(async () => {
    const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"))!;
    (node as unknown as Record<string, Record<string, (event: object) => void>>)[key]!.onClick!(
      { target: node, currentTarget: node, preventDefault() {}, stopPropagation() {} },
    );
  });

  // Initially all 5 tasks (1 unread Replied + 4 actionable) are counted in Needs you.
  expect(needsYouPill().textContent).toBe("Needs you5");

  await clickNode(needsYouPill());
  expect(taskButton("Plain FYI reply")?.textContent).toContain("Replied");
  expect(taskButton("Ready task")?.textContent).toContain("Not reviewed");
  expect(taskButton("Open PR task")?.textContent).toContain("PR #10 · not reviewed");
  expect(taskButton("Conflicted PR task")?.textContent).toContain("PR #11 · conflict");
  expect(taskButton("Approval task")?.textContent).toContain("Needs approval");

  // Viewing the plain FYI task marks it read: it drops out of Needs you and calms to Idle.
  await clickNode(taskButton("Plain FYI reply")!);
  expect(needsYouPill().textContent).toBe("Needs you4");
  expect(taskButton("Plain FYI reply")).toBeUndefined();

  await clickNode(allPill());
  expect(taskButton("Plain FYI reply")?.textContent).toContain("Idle");

  // Viewing actionable tasks does NOT remove them from Needs you.
  await clickNode(taskButton("Ready task")!);
  await clickNode(taskButton("Open PR task")!);
  await clickNode(taskButton("Conflicted PR task")!);
  expect(needsYouPill().textContent).toBe("Needs you4");

  // Switching back to Project chat keeps the read FYI task calm (Idle).
  await clickNode(taskButton("Project chat")!);
  expect(needsYouPill().textContent).toBe("Needs you4");
  expect(taskButton("Plain FYI reply")?.textContent).toContain("Idle");

  // When a new reply arrives on the FYI task on the next poll, it becomes unread (Replied) again.
  sessions = sessions.map((s) =>
    s.id === "t-fyi"
      ? { ...s, messageCount: 4, lastAssistantMessageId: "a2", updatedAt: "2026-12-08T10:10:00.000Z" }
      : s,
  );
  await act(async () => { await vi.advanceTimersByTimeAsync(4100); });
  expect(needsYouPill().textContent).toBe("Needs you5");
  expect(taskButton("Plain FYI reply")?.textContent).toContain("Replied");
});

it("renders live Subagents in the right Details rail and hides the section when none exist", async () => {
  async function mountDetailsWithMessages(messages: Array<Record<string, unknown>>, turnId: string | null): Promise<TestNode> {
    if (root) {
      act(() => root?.unmount());
      root = undefined;
    }
    fixture.mounted = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const document = Object.assign(new EventTarget(), {
      nodeType: 9,
      body: undefined as unknown as TestNode,
      createElement: (tag: string) => new TestNode(document, tag.toUpperCase()),
      createElementNS: (_ns: string, tag: string) => new TestNode(document, tag.toUpperCase()),
      createTextNode: (text: string) => Object.assign(new TestNode(document, "#text", 3), { nodeValue: text }),
    });
    document.body = new TestNode(document, "BODY");
    const motion = Object.assign(new EventTarget(), { matches: false });
    const window = Object.assign(new EventTarget(), { document, HTMLIFrameElement: class {}, matchMedia: () => motion });
    vi.stubGlobal("window", window);
    vi.stubGlobal("document", document);
    vi.stubGlobal("HTMLElement", TestNode);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => {
        if (key === "meridian.selectedTask") return JSON.stringify({ projectKey: "project-a", sessionId: "main" });
        if (key === "meridian.taskDetailsOpen") return "1";
        return null;
      },
      setItem: () => {},
    });
    vi.stubGlobal("requestAnimationFrame", () => 1);
    vi.stubGlobal("cancelAnimationFrame", () => {});

    let writer!: ReadableStreamDefaultController<Uint8Array>;
    const streamBody = new ReadableStream<Uint8Array>({ start: (controller) => { writer = controller; } });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/projects")) {
        return Response.json([{ key: "project-a", name: "Project A", folder: "C:/Projects/A" }]);
      }
      if (url.includes("/project-chat/sessions")) {
        return Response.json({
          sessions: [{
            id: "main", title: "Project chat", model: "claude:opus", provider: "claude", kind: "project-chat",
            branch: null, folder: null, running: turnId !== null, commits: 0, pr: null, landed: false,
            createdAt: null, updatedAt: null,
          }],
        });
      }
      if (url.includes("/project-chat/status")) {
        return Response.json({
          project: { key: "project-a", folder: "C:/Projects/A", branch: "main", uncommitted: [], uncommittedCount: 0, leftBehind: [] },
          task: null,
        });
      }
      if (url.includes("/project-chat/stream")) {
        return new Response(streamBody);
      }
      return Response.json({ ok: true });
    }));

    const container = document.createElement("div");
    root = createRoot(container as unknown as HTMLElement);
    await act(async () => root?.render(<ProjectChat mode="main" onClose={() => {}} />));
    await act(async () => {
      writer.enqueue(new TextEncoder().encode(JSON.stringify({ ...snapshot, turnId, messages }) + "\n"));
    });
    return container;
  }

  // 1. With running & completed subagents, Details rail shows the Subagents section with live count and expandable detail.
  const withSubagents = await mountDetailsWithMessages([
    { id: "u1", role: "user", text: "Investigate chat states" },
    { id: "t-bash", role: "tool", title: "Bash: git status", status: "completed", text: "clean" },
    { id: "sub-done", role: "tool", title: "Agent: Explore — Inspect CSS", status: "completed", text: "Verified glass.css tokens." },
    { id: "sub-run", role: "tool", title: "invoke_subagent: Codebase Researcher — Trace attention state", status: "running", text: "Reading projectChatAttention.ts" },
  ], "turn-1");

  const details = withSubagents.find((n) => (n.attributes.get("class") ?? "").includes("project-chat-details"))!;
  expect(details).toBeDefined();
  const section = details.find((n) => n.attributes.get("aria-label") === "Subagents")!;
  expect(section).toBeDefined();
  expect(section.textContent).toContain("Subagents");
  expect(section.textContent).toContain("1 running");
  expect(section.textContent).toContain("Codebase Researcher");
  expect(section.textContent).toContain("Explore");
  expect(section.textContent).not.toContain("Bash");

  // Clicking a subagent card expands its full details.
  const trigger = section.find((n) => n.nodeName === "BUTTON" && n.textContent.includes("Explore"))!;
  expect(section.find((n) => (n.attributes.get("class") ?? "").includes("project-chat-subagent-detail"))).toBeUndefined();
  await act(async () => {
    const key = Object.keys(trigger).find((name) => name.startsWith("__reactProps$"))!;
    (trigger as unknown as Record<string, Record<string, (event: object) => void>>)[key]!.onClick!(
      { target: trigger, currentTarget: trigger, preventDefault() {}, stopPropagation() {} },
    );
  });
  const detailPre = section.find((n) => (n.attributes.get("class") ?? "").includes("project-chat-subagent-detail"))!;
  expect(detailPre).toBeDefined();
  expect(detailPre.textContent).toBe("Verified glass.css tokens.");

  // 2. Without subagent tool calls, the Subagents section is hidden.
  const withoutSubagents = await mountDetailsWithMessages([
    { id: "u1", role: "user", text: "Check status" },
    { id: "t1", role: "tool", title: "Bash: git status", status: "completed", text: "clean" },
  ], null);
  const emptyDetails = withoutSubagents.find((n) => (n.attributes.get("class") ?? "").includes("project-chat-details"))!;
  expect(emptyDetails).toBeDefined();
  expect(emptyDetails.find((n) => n.attributes.get("aria-label") === "Subagents")).toBeUndefined();
});

it("keeps newly merged tasks in the active list until manually checked off, while legacy merged tasks stay in Done and can be unchecked", async () => {
  const chat = await mountMainWorkspace({
    projects: [{ key: "project-a", name: "Alpha", folder: "C:/Projects/Alpha" }],
    tasks: [
      {
        id: "t-new-merged", title: "Newly merged fix", model: "codex:gpt", provider: "codex", kind: "task",
        branch: "task/new-merged", folder: "C:/Tasks/new-merged", running: false, commits: 1,
        pr: { number: 88, url: "https://example.test/pr/88", state: "merged" as const }, landed: true, done: false,
        createdAt: "2026-12-08T10:00:00.000Z", updatedAt: "2026-12-08T10:00:00.000Z",
      },
      {
        id: "t-legacy-merged", title: "Legacy merged fix", model: "codex:gpt", provider: "codex", kind: "task",
        branch: "task/legacy-merged", folder: "C:/Tasks/legacy-merged", running: false, commits: 1,
        pr: { number: 12, url: "https://example.test/pr/12", state: "merged" as const }, landed: true,
        createdAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z",
      },
    ],
  });

  const doneToggle = () => chat.find((n) => n.nodeName === "BUTTON" && n.textContent.includes("Done ("));
  const checkbox = (label: string) => chat.find((n) => n.nodeName === "INPUT" && n.attributes.get("aria-label") === label);
  const doneRequests = () => chat.requests.filter((r) => r.url.endsWith("/project-chat/session/done")).map((r) => r.body);

  // 1. Newly merged task (landed: true, done: false) renders in the active list with an enabled unchecked checkbox;
  //    legacy merged task (landed: true, done: undefined) stays collapsed inside Done (1).
  const newCheck = checkbox("Mark Newly merged fix done")!;
  expect(newCheck).toBeDefined();
  expect(newCheck.attributes.has("disabled")).toBe(false);
  expect(newCheck.checked).toBe(false);
  expect(doneToggle()?.textContent).toContain("Done (1)");
  expect(checkbox("Mark Legacy merged fix not done")).toBeUndefined();

  // 2. Group by Status shows the unchecked merged task cleanly under a Merged section.
  await pickSidebarView(chat, "Grouping", "Status");
  const mergedSection = chat.find((n) => n.nodeName === "SECTION" && n.attributes.get("aria-label") === "Merged");
  expect(mergedSection?.textContent).toContain("Newly merged fix");
  await pickSidebarView(chat, "Grouping", "Project");

  // 3. Clicking the checkbox on the newly merged task marks it done and moves it into Done (2).
  await chat.fire(checkbox("Mark Newly merged fix done")!, "onChange", { target: { checked: true } });
  expect(doneRequests()).toContainEqual({ project: "project-a", session: "t-new-merged", done: true });
  expect(doneToggle()?.textContent).toContain("Done (2)");
  expect(checkbox("Mark Newly merged fix done")).toBeUndefined();

  // 4. Expanding Done shows both merged tasks with enabled checked checkboxes; unchecking the legacy task pulls it back up.
  await chat.click(doneToggle()!);
  const legacyCheck = checkbox("Mark Legacy merged fix not done")!;
  expect(legacyCheck).toBeDefined();
  expect(legacyCheck.attributes.has("disabled")).toBe(false);
  expect(legacyCheck.checked).toBe(true);
  await chat.fire(legacyCheck, "onChange", { target: { checked: false } });
  expect(doneRequests()).toContainEqual({ project: "project-a", session: "t-legacy-merged", done: false });
  expect(doneToggle()?.textContent).toContain("Done (1)");
  expect(checkbox("Mark Legacy merged fix done")).toBeDefined();
});

it("renders draft tasks in the sidebar, opens the Draft editor without starting a CLI, supports Start task and Save as draft", async () => {
  const chat = await mountMainWorkspace({
    projects: [{ key: "project-a", name: "Alpha", folder: "C:/Projects/Alpha" }],
    tasks: [
      {
        id: "draft-1", title: "Queued follow-up", model: "codex:gpt", provider: "codex", kind: "task",
        branch: null, folder: null, running: false, commits: 0, pr: null, landed: false,
        draft: true, draftPrompt: "Implement lightweight drafts.",
        draftFiles: [{ slot: 0, name: "notes.txt", mediaType: "text/plain" }],
        createdAt: "2026-12-08T10:00:00.000Z", updatedAt: "2026-12-08T10:00:00.000Z",
      },
      {
        id: "draft-2", title: "Disposable draft", model: "codex:gpt", provider: "codex", kind: "task",
        branch: null, folder: null, running: false, commits: 0, pr: null, landed: false,
        draft: true, draftPrompt: "Delete me.",
        createdAt: "2026-12-08T09:00:00.000Z", updatedAt: "2026-12-08T09:00:00.000Z",
      },
    ],
  });

  const draftPill = () => chat.find((node) => byClass("project-chat-filter-pill")(node) && node.textContent.startsWith("Draft"))!;
  expect(draftPill().textContent).toBe("Draft2");
  await chat.click(draftPill());

  // 1. Sidebar renders Draft status label and omits Done checkbox for drafts.
  const draftRowBtn = chat.find((n) => n.nodeName === "BUTTON" && n.textContent.includes("Queued follow-up"))!;
  expect(draftRowBtn).toBeDefined();
  expect(draftRowBtn.textContent).toContain("Draft");
  expect(chat.find((n) => n.nodeName === "INPUT" && n.attributes.get("aria-label") === "Mark Queued follow-up done")).toBeUndefined();

  // 2. Clicking × on a draft deletes it immediately without any git confirmation modal.
  const deleteRowBtn = chat.find(byLabel("Delete draft Disposable draft"))!;
  expect(deleteRowBtn).toBeDefined();
  await chat.click(deleteRowBtn);
  expect(chat.requests.some((r) => r.url.endsWith("/project-chat/session/close") && (r.body as { session?: string })?.session === "draft-2")).toBe(true);
  expect(chat.find((n) => n.attributes.get("role") === "alertdialog")).toBeUndefined();

  expect(draftPill().textContent).toBe("Draft1");

  // 3. Selecting a draft opens DraftTaskEditor without opening a CLI stream for draft-1.
  const streamCountBefore = chat.requests.filter((r) => r.url.includes("session=draft-1")).length;
  await chat.click(draftRowBtn);
  expect(chat.find(byLabel("Draft task editor"))).toBeDefined();
  expect(chat.requests.filter((r) => r.url.includes("session=draft-1")).length).toBe(streamCountBefore);

  expect(chat.find(byLabel("Remove notes.txt"))).toBeDefined();

  // 4. Editing title and prompt in DraftTaskEditor and clicking Start task posts to /project-chat/session/start
  //    and transitions into the live conversation.
  const titleInput = chat.find(byLabel("Task title"))!;
  const promptInput = chat.find(byLabel("Task prompt"))!;
  await chat.changeInput(titleInput, "Queued follow-up v2");
  await chat.changeInput(promptInput, "Build drafts cleanly.");
  const startBtn = chat.find((n) => n.nodeName === "BUTTON" && n.textContent === "Start task")!;
  await chat.click(startBtn);

  const startReq = chat.requests.find((r) => r.url.endsWith("/project-chat/session/start"));
  expect(startReq?.body).toEqual({
    project: "project-a",
    session: "draft-1",
    title: "Queued follow-up v2",
    prompt: "Build drafts cleanly.",
    model: "codex:gpt",
  });
  expect(chat.find(byLabel("Draft task editor"))).toBeUndefined();
  expect(chat.requests.some((r) => r.url.includes("/project-chat/stream") && r.url.includes("session=draft-1"))).toBe(true);

  expect(draftPill().textContent).toBe("Draft0");
  expect(chat.find(byClass("project-chat-filter-empty"))?.textContent).toContain("No draft tasks.");

  // 5. New task composer's "Save as draft" button creates a draft task without calling /project-chat/send.
  await chat.click(chat.find(byLabel("New task"))!);
  const composerInput = chat.find(byLabel("Task prompt"))!;
  await chat.changeInput(composerInput, "Park this for later\nMore details here.");
  await chat.paste(new File(["pngbytes"], "shot.png", { type: "image/png" }));
  const saveDraftBtn = chat.find((n) => n.nodeName === "BUTTON" && n.textContent === "Save as draft")!;
  expect(saveDraftBtn).toBeDefined();
  await chat.click(saveDraftBtn);

  const createDraftReq = chat.requests.find((r) => r.url.endsWith("/project-chat/session/create"));
  expect(draftPill().textContent).toBe("Draft1");
  expect(chat.findAll(byClass("project-chat-session-title")).map((node) => node.textContent)).toEqual(["Park this for later"]);
  expect(createDraftReq?.body).toEqual({
    project: "project-a",
    title: "Park this for later",
    attachments: [{ name: "shot.png", mediaType: "image/png", base64: btoa("pngbytes") }],
    model: "codex:gpt",
    draft: true,
    prompt: "Park this for later\nMore details here.",
  });
  expect(chat.requests.some((r) => r.url.endsWith("/project-chat/send"))).toBe(false);
  expect(chat.find(byLabel("Draft task editor"))).toBeDefined();
});

it("shows a live Reviewing indicator on task rows, includes reviewing tasks in Active filter, Working status bucket, and collapsed project summary", async () => {
  const runningReview = {
    id: "rev-live-1",
    commitSha: "abc1234",
    model: "claude:claude-opus-4-6",
    status: "running" as const,
    verdict: null,
    findingCount: 0,
    stale: false,
    finishedAt: null,
  };
  const chat = await mountMainWorkspace({
    projects: [{ key: "project-a", name: "Alpha", folder: "C:/Projects/Alpha" }],
    tasks: [
      {
        id: "t-reviewing", title: "Audit sidebar state", model: "codex:gpt", provider: "codex", kind: "task",
        branch: "task/audit-sidebar", folder: "C:/Tasks/audit-sidebar", running: false, commits: 2,
        pr: null, landed: false, latestReview: runningReview,
        createdAt: "2026-12-08T10:00:00.000Z", updatedAt: "2026-12-08T10:05:00.000Z",
      },
      {
        id: "t-idle", title: "Calm idle task", model: "codex:gpt", provider: "codex", kind: "task",
        branch: "task/calm-idle", folder: "C:/Tasks/calm-idle", running: false, commits: 0,
        pr: null, landed: false, messageCount: 0, latestReview: null,
        createdAt: "2026-12-08T09:00:00.000Z", updatedAt: "2026-12-08T09:00:00.000Z",
      },
    ],
  });

  // 1. Task row shows data-status="reviewing", TaskStatusIcon with data-kind="reviewing" and "Reviewing…", and styled status text.
  const reviewRow = chat.find((n) => n.attributes.get("data-status") === "reviewing" && n.textContent.includes("Audit sidebar state"));
  expect(reviewRow).toBeDefined();
  const statusIcon = reviewRow!.find((n) => n.attributes.get("class") === "project-chat-task-status");
  expect(statusIcon?.attributes.get("data-kind")).toBe("reviewing");
  expect(statusIcon?.attributes.get("aria-label")).toBe("Reviewing…");
  const stand = reviewRow!.find((n) => n.attributes.get("class") === "project-chat-task-stand");
  expect(stand?.attributes.get("data-kind")).toBe("reviewing");
  expect(stand?.textContent).toBe("Reviewing…");

  // 2. Active filter pill includes the reviewing task in its count and filtered results; Needs you excludes it while reviewing.
  const activePill = chat.find((n) => n.attributes.get("class") === "project-chat-filter-pill" && n.textContent.includes("Active"))!;
  expect(activePill.textContent).toContain("1");
  const needsYouPill = chat.find((n) => n.attributes.get("class") === "project-chat-filter-pill" && n.textContent.includes("Needs you"))!;
  expect(needsYouPill.textContent).toBe("Needs you0");

  await chat.click(activePill);
  expect(chat.find((n) => n.attributes.get("data-status") === "reviewing" && n.textContent.includes("Audit sidebar state"))).toBeDefined();
  expect(chat.find((n) => n.textContent.includes("Calm idle task"))).toBeUndefined();

  const allPill = chat.find((n) => n.attributes.get("class") === "project-chat-filter-pill" && n.textContent.trim() === "All")!;
  await chat.click(allPill);

  // 3. Collapsed project header shows inline reviewing summary count.
  const groupToggle = chat.find((n) => n.attributes.get("class") === "project-chat-group-toggle" && n.textContent.includes("Alpha"))!;
  await chat.click(groupToggle);
  const reviewingSummary = chat.find((n) => n.attributes.get("data-kind") === "reviewing" && n.attributes.get("aria-label") === "1 reviewing");
  expect(reviewingSummary?.textContent).toBe("1");
  await chat.click(groupToggle);

  // 4. Group by Status places the reviewing task in the Working bucket.
  await pickSidebarView(chat, "Grouping", "Status");
  const workingSection = chat.find((n) => n.nodeName === "SECTION" && n.attributes.get("aria-label") === "Working");
  expect(workingSection?.textContent).toContain("Audit sidebar state");
  const idleSection = chat.find((n) => n.nodeName === "SECTION" && n.attributes.get("aria-label") === "Idle");
  expect(idleSection?.textContent).toContain("Calm idle task");
  expect(idleSection?.textContent).not.toContain("Audit sidebar state");
});

it.each(["reviewer-answer", "reviewer-error"])("keeps Ask reviewer in the selected Needs you chat through live updates, polls and %s", async (status) => {
  const summary = {
    id: "review-1", revision: 1, commitSha: "abc1234", model: "claude:review", status: "completed",
    verdict: "changes_requested", findingCount: 1, blockerCount: 1, stale: false, finishedAt: "2026-01-02T00:00:00Z",
  };
  const run = {
    ...summary, summary: "Check the guard", findings: [{ severity: "blocker", title: "Guard", detail: "Missing" }],
    authorModel: "codex:gpt", startedAt: summary.finishedAt, messages: [], screenshots: [],
  };
  const task = {
    id: "ask", title: "Guard input", model: run.authorModel, provider: "codex", kind: "task",
    branch: "task/ask", folder: "task-copy", running: false, commits: 1, landed: false,
    pr: null, createdAt: null, updatedAt: null, latestReview: summary,
  };
  const chat = await mountMainWorkspace({
    projects: [{ key: "project-a", name: "Alpha", folder: "project" }],
    tasks: [task],
    initialStorage: {
      "meridian.selectedTask": JSON.stringify({ projectKey: "project-a", sessionId: task.id }),
      "meridian.taskDetailsOpen": "1",
    },
    reviewSnapshot: { latest: run, history: [run], suggestedModel: run.model, authorModel: run.authorModel,
      headSha: run.commitSha, uiFilesTouched: false, stale: false },
  });
  await chat.emitTask({ ...snapshot, turnId: null });
  await pickSidebarView(chat, "Grouping", "Status");
  const section = (label: string) => chat.find((n) => n.nodeName === "SECTION" && n.attributes.get("aria-label") === label);
  const transcript = chat.find(byClass("project-chat-transcript"))!;
  function checkSelection() {
    expect(section("Needs you")?.textContent).toContain(task.title);
    expect(section("Working")?.textContent ?? "").not.toContain(task.title);
    expect(chat.find(byClass("project-chat-transcript"))).toBe(transcript);
    expect(JSON.parse(chat.storage.get("meridian.selectedTask")!)).toMatchObject({ sessionId: task.id });
  }
  checkSelection();
  const question = "Why is this blocked?";
  await chat.fire(chat.find(byClass("task-review-followup-input"))!, "onChange", { currentTarget: { value: question } });
  await chat.submit(chat.find(byClass("task-review-followup"))!);
  expect(chat.requests.find((r) => r.url.endsWith("/review/reply"))?.body).toEqual({
    project: "project-a", session: task.id, reviewId: run.id, text: question,
  });
  expect(chat.requests.some((r) => /\/(send|review\/start)$/.test(r.url))).toBe(false);
  checkSelection();
  const updateReview = (followUpRunning: boolean) => chat.emitReview({
    type: "status", status: run.status, reviewId: run.id, run: { ...run, followUpRunning, revision: followUpRunning ? 2 : 3 },
  });
  await updateReview(true);
  checkSelection();
  expect(chat.find((n) => n.attributes.get("data-testid") === "review-stop-btn")).toBeDefined();
  const q = { id: "q", role: "notice", status: "reviewer-question", text: question };
  const pending = { id: "a", role: "notice", status: "reviewer-pending", text: "Answering…" };
  await chat.emitTask({ type: "message", mode: "replace", message: q });
  await chat.emitTask({ type: "message", mode: "replace", message: pending });
  expect(transcript.textContent).toContain("To reviewer" + question);
  expect(transcript.textContent).toContain("Answering…");
  chat.setSessions([{ ...task, latestReview: { ...summary, revision: 2, followUpRunning: true } }]);
  await chat.tickPoll();
  checkSelection();
  expect(chat.find((n) => n.attributes.get("data-testid") === "review-stop-btn")).toBeDefined();
  const answer = { ...pending, status, text: status === "reviewer-answer" ? "A guard is missing." : "Reviewer unavailable." };
  await chat.emitTask({ type: "message", mode: "replace", message: answer });
  await updateReview(false);
  checkSelection();
  chat.setSessions([{ ...task, latestReview: { ...summary, revision: 3 } }]);
  await chat.tickPoll();
  checkSelection();
  expect(transcript.textContent).toContain("Reviewer");
  expect(transcript.textContent).toContain(answer.text);
  expect(transcript.textContent).not.toContain("Answering…");
  await chat.emitTask({ ...snapshot, turnId: null, messages: [q, answer] });
  expect(transcript.textContent.split(answer.text)).toHaveLength(2);
  checkSelection();

  // The reviewer flag cannot cover up a real task turn.
  chat.setSessions([{ ...task, running: true, latestReview: { ...summary, revision: 4, followUpRunning: true } }]);
  await chat.tickPoll();
  expect(section("Working")?.textContent).toContain(task.title);
});

it("syncs Review tab running state to the sidebar immediately without overriding a newer session poll", async () => {
  const baseTask = {
    id: "t-sync", title: "Sync review task", model: "codex:gpt", provider: "codex", kind: "task",
    branch: "task/sync-review", folder: "C:/Tasks/sync-review", running: false, commits: 2,
    pr: null, landed: false, messageCount: 1, latestReview: null,
    createdAt: "2026-12-08T10:00:00.000Z", updatedAt: "2026-12-08T10:05:00.000Z",
  };
  const runningRun = {
    id: "rev-sync-1",
    commitSha: "abc1234",
    model: "claude:claude-opus-4-6",
    authorModel: "codex:gpt",
    status: "running" as const,
    verdict: null,
    summary: "",
    findings: [],
    screenshots: [],
    messages: [],
    startedAt: "2026-12-08T10:05:00.000Z",
    finishedAt: null,
  };
  const completedSummary = {
    id: "rev-sync-1",
    commitSha: "abc1234",
    model: "claude:claude-opus-4-6",
    status: "completed" as const,
    verdict: "approve" as const,
    findingCount: 0,
    stale: false,
    finishedAt: "2026-12-08T10:06:00.000Z",
  };

  const chat = await mountMainWorkspace({
    projects: [{ key: "project-a", name: "Alpha", folder: "C:/Projects/Alpha" }],
    tasks: [baseTask],
    initialStorage: {
      "meridian.selectedTask": JSON.stringify({ projectKey: "project-a", sessionId: "t-sync" }),
      "meridian.taskDetailsOpen": "0",
    },
    reviewSnapshot: {
      latest: runningRun,
      history: [runningRun],
      suggestedModel: "claude:claude-opus-4-6",
      authorModel: "codex:gpt",
      headSha: "abc1234",
      uiFilesTouched: false,
      stale: false,
    },
  });

  // Initially the task has commits and no running review in the session list.
  const findTaskRow = () => chat.find((n) => Boolean(n.attributes.get("class")?.includes("project-chat-task")) && n.textContent.includes("Sync review task"));
  expect(findTaskRow()?.attributes.get("data-status")).toBe("waiting");

  // Open the Details drawer (which mounts the Review section): the running review snapshot syncs immediately into the sidebar row.
  const detailsBtn = chat.find(byLabel("Show task details"))!;
  expect(detailsBtn).toBeDefined();
  await chat.click(detailsBtn);
  expect(findTaskRow()?.attributes.get("data-status")).toBe("reviewing");
  expect(findTaskRow()?.find(byClass("project-chat-task-stand"))?.textContent).toBe("Reviewing…");

  // Even while the Review tab stays open with its stream's 'running' snapshot, a subsequent
  // 4 s session poll reporting the review completed clears 'Reviewing…' and stays authoritative.
  chat.setSessions([
    {
      id: "main", title: "Project chat", model: "codex:gpt", provider: "codex", kind: "project-chat",
      branch: null, folder: null, running: false, commits: 0, pr: null, landed: false, createdAt: null, updatedAt: null,
    },
    { ...baseTask, latestReview: completedSummary },
  ]);
  await chat.tickPoll();
  expect(findTaskRow()?.attributes.get("data-status")).toBe("waiting");
  // The finished review approved the current commits: the row says so, in the approved look.
  expect(findTaskRow()?.find(byClass("project-chat-task-stand"))?.textContent).toBe("Approved · ready to merge");
  expect(findTaskRow()?.find(byClass("project-chat-task-stand"))?.attributes.get("data-review")).toBe("approved");
  expect(findTaskRow()?.find(byClass("project-chat-task-status"))?.attributes.get("data-review")).toBe("approved");
});

it("updates the sidebar and Details together when a completed parallel plan's commits are recovered", async () => {
  const task = {
    id: "combined", title: "Parallel plan", model: "codex:gpt", provider: "codex", kind: "task",
    branch: "task/combined", folder: "task-copy", running: false, commits: 0, landed: false,
    pr: null, createdAt: null, updatedAt: null, latestReview: null, lastCommitModel: null,
    plan: { state: "completed", currentStepIndex: 3, steps: ["a", "b", "c"].map(id => ({
      id, title: id, prompt: id, dependsOn: [], status: "done", commitSha: id.repeat(40),
    })) },
  };
  const reviewer = "claude:claude-opus-4-6";
  const chat = await mountMainWorkspace({
    tasks: [task],
    status: {
      project: { key: "project-a", folder: "project", branch: "main", uncommitted: [], uncommittedCount: 0, leftBehind: [] },
      task: { ...task, headSha: "c".repeat(40), changedFiles: [], uncommitted: [], behindCount: 0,
        commits: Array.from({ length: 6 }, (_, i) => ({ sha: String(i).repeat(7), subject: `Change ${i}` })) },
    },
    initialStorage: {
      "meridian.selectedTask": JSON.stringify({ projectKey: "project-a", sessionId: task.id }),
      "meridian.taskDetailsOpen": "1",
    },
    reviewSnapshot: { latest: null, history: [], suggestedModel: reviewer, authorModel: task.model,
      lane: "standard", headSha: "c".repeat(40), uiFilesTouched: false, stale: false },
  });
  await chat.emitTask({ ...snapshot, turnId: null });
  await pickSidebarView(chat, "Grouping", "Status");
  const run = () => chat.find(n => n.attributes.get("data-testid") === "review-run-btn")!;
  const starts = () => chat.requests.filter(r => r.url.endsWith("/project-chat/review/start"));
  expect(run().disabled).toBe(true);
  expect(run().attributes.get("title")).toBe("No commits to review yet.");
  expect(starts()).toHaveLength(0);

  chat.setSessions([{ ...task, commits: 6, lastCommitModel: task.model }]);
  await chat.tickPoll();
  const section = chat.find(n => n.nodeName === "SECTION" && n.attributes.get("aria-label") === "Needs you");
  expect(section?.textContent).toContain(task.title);
  expect(section?.textContent).toContain("Not reviewed · 6 commits");
  expect(run().textContent).toBe("Run Review");
  expect(run().disabled).toBe(false);
  expect(run().attributes.get("data-recommended")).toBe("true");
  await chat.click(run());
  expect(starts().map(r => r.body)).toMatchObject([{
    project: "project-a", session: task.id, model: reviewer, lane: "standard",
  }]);
});

it("shows a current Standard approval in the sidebar and recommends Ship & Merge in Details without starting work", async () => {
  const approved = {
    id: "second", round: 2, commitSha: "aabbccd", verdict: "approve", status: "completed",
    model: "claude:review", finishedAt: "2026-01-02T10:00:00Z", findingCount: 0, warningCount: 0, blockerCount: 0,
    recommendation: { action: "ship_merge", reason: "All checks passed." },
  };
  const run = { ...approved, findings: [], summary: "Clean.", authorModel: null,
    messages: [], screenshots: [], startedAt: approved.finishedAt, lane: "standard" };
  const task = { id: "reviewed", title: "Reviewed change", model: "codex:task", provider: "codex", kind: "task",
    branch: "task/reviewed", folder: "copy", running: false, commits: 1, pr: null, landed: false,
    createdAt: null, updatedAt: null, latestReview: { ...approved, stale: false, headSha: run.commitSha } };
  const chat = await mountMainWorkspace({
    tasks: [task],
    reviewSnapshot: { latest: run, history: [run], stale: false, headSha: run.commitSha, lane: "standard",
      suggestedModel: run.model, authorModel: null, uiFilesTouched: false },
    status: {
      project: { key: "project-a", folder: "project", branch: "main", uncommitted: [], uncommittedCount: 0, leftBehind: [] },
      task: { ...task, headSha: run.commitSha, behindCount: 0, commits: [{ sha: run.commitSha, subject: "Change" }],
        changedFiles: [], uncommitted: [] },
    },
    initialStorage: {
      "meridian.selectedTask": JSON.stringify({ projectKey: "project-a", sessionId: task.id }),
      "meridian.taskDetailsOpen": "1",
    },
  });
  const row = chat.find(n => n.nodeName === "LI" && n.textContent.includes(task.title));
  expect(row?.find(byClass("project-chat-task-stand"))?.textContent).toBe("Approved · ready to merge");
  expect(chat.find(n => n.attributes.get("data-testid") === "task-answer-primary")?.textContent).toBe("Ship & Merge");
  expect(chat.requests.filter(r => /review\/start|ship|merge/.test(r.url))).toHaveLength(0);
});

it("keeps Round 2 on the row through an old poll, then follows a conflict merge without a change in count", async () => {
  const approved = {
    id: "second", round: 2, commitSha: "aabbccd", verdict: "approve", status: "completed",
    model: "codex:review", finishedAt: "2026-01-02T10:00:00Z", findingCount: 0,
  };
  const run = { ...approved, findings: [], summary: "Approved", authorModel: null,
    messages: [], screenshots: [], startedAt: approved.finishedAt };
  const snapshot = { latest: run, history: [run], stale: false, headSha: run.commitSha,
    suggestedModel: run.model, authorModel: null, uiFilesTouched: false };
  const pr = { state: "open", number: 15, url: "https://example.invalid/pull/15", mergeableHead: run.commitSha };
  const row = { id: "reviewed", title: "Review test", model: "codex:task", provider: "codex", kind: "task",
    branch: "task/reviewed", folder: "copy", running: false, commits: 4, pr, landed: false,
    createdAt: null, updatedAt: null, latestReview: { ...approved, stale: false, headSha: run.commitSha } };
  const chat = await mountMainWorkspace({
    projects: [{ key: "project-a", name: "Project", folder: "project" }],
    tasks: [row], reviewSnapshot: snapshot,
    status: () => ({
      project: { key: "project-a", folder: "project", branch: "main", uncommitted: [], uncommittedCount: 0, leftBehind: [] },
      task: { ...row, headSha: snapshot.headSha, commits: [], changedFiles: [], uncommitted: [] },
    }),
    initialStorage: {
      "meridian.selectedTask": JSON.stringify({ projectKey: "project-a", sessionId: row.id }),
      "meridian.taskDetailsOpen": "1",
    },
  });
  const result = () => {
    const item = chat.find((n) => n.nodeName === "LI" && n.textContent.includes(row.title))!;
    return [item.attributes.get("data-tone"), item.find(byClass("project-chat-task-stand"))?.textContent,
      chat.find((n) => n.attributes.get("data-testid") === "pr-review-pill")?.attributes.get("data-state")];
  };
  const ready = ["ready", "PR #15 · approved", "approved"];
  expect(result()).toEqual(ready);
  chat.setSessions([{ ...row, latestReview: { ...row.latestReview, id: "first", round: 1,
    verdict: "changes_requested", sentBackAt: approved.finishedAt, stale: true } }]);
  await chat.tickPoll();
  expect(result()).toEqual(ready);
  snapshot.headSha = "ffeeaa2";
  snapshot.stale = true;
  chat.setSessions([{ ...row, latestReview: { ...row.latestReview, headSha: snapshot.headSha, stale: true } }]);
  await chat.tickPoll();
  expect(result()).toEqual(["attention", "PR #15 · review out of date · re-review", "stale"]);
  expect(chat.find((n) => n.attributes.get("data-testid") === "task-answer-primary")?.textContent).toBe("Review updates");
});

it("shows each review outcome on a task's sidebar row, and never shows a stale approval as approved", async () => {
  const review = {
    id: "rev-row-1", commitSha: "abc1234", model: "claude:claude-opus-4-6", status: "completed" as const,
    verdict: "approve" as const, findingCount: 0, blockerCount: 0, warningCount: 0, round: 1, stale: false,
    finishedAt: "2026-12-08T10:06:00.000Z",
  };
  const row = (id: string, title: string, extra: Record<string, unknown>) => ({
    id, title, model: "codex:gpt", provider: "codex", kind: "task", branch: `task/${id}`, folder: `C:/Tasks/${id}`,
    running: false, commits: 1, pr: null, landed: false, messageCount: 1, latestReview: null,
    createdAt: "2026-12-08T10:00:00.000Z", updatedAt: "2026-12-08T10:05:00.000Z", ...extra,
  });
  const pr = { number: 101, mergeableHead: "abc1234", url: "https://example.test/o/r/pull/101", state: "open" };
  const chat = await mountMainWorkspace({
    projects: [{ key: "project-a", name: "Alpha", folder: "C:/Projects/Alpha" }],
    tasks: [
      row("t-none", "Unreviewed work", {}),
      row("t-approved", "Approved work", { latestReview: review }),
      row("t-changes", "Sent back work", { latestReview: { ...review, verdict: "changes_requested", findingCount: 1, blockerCount: 1 } }),
      row("t-stale", "Moved on work", { commits: 2, latestReview: { ...review, stale: true } }),
      row("t-pr", "Approved pull request", { pr, latestReview: review }),
      row("t-pr-stale", "Moved on pull request", { pr: { ...pr, number: 102 }, latestReview: { ...review, stale: true } }),
    ],
    initialStorage: { "meridian.taskDetailsOpen": "0" },
  });
  const stand = (title: string) => chat
    .find((n) => n.nodeName === "LI" && Boolean(n.attributes.get("class")?.includes("project-chat-task")) && n.textContent.includes(title))
    ?.find(byClass("project-chat-task-stand"));
  const shown = (title: string) => [stand(title)?.textContent, stand(title)?.attributes.get("data-review")];

  expect(shown("Unreviewed work")).toEqual(["Not reviewed · 1 commit", "none"]);
  expect(shown("Approved work")).toEqual(["Approved · ready to merge", "approved"]);
  expect(shown("Sent back work")).toEqual(["Changes requested", "changes"]);
  expect(shown("Moved on work")).toEqual(["Review out of date · re-review", "stale"]);
  const stale = chat.find((n) => n.nodeName === "LI" && n.textContent.includes("Moved on pull request"))!;
  expect(stale.attributes.get("data-tone")).toBe("attention");
  expect(stale.find(byClass("project-chat-pr-pill"))?.textContent).toBe("#102");
  expect(shown("Approved pull request")).toEqual(["PR #101 · approved", "approved"]);
  expect(shown("Moved on pull request")).toEqual(["PR #102 · review out of date · re-review", "stale"]);
});

it("project actions menu closes after clicking Pin to top and other items", async () => {
  const chat = await mountMainWorkspace({
    projects: [
      { key: "project-a", name: "Alpha", folder: "C:/Projects/Alpha" },
      { key: "project-b", name: "Beta", folder: "C:/Projects/Beta" },
    ],
  });

  const openMenu = async () => {
    const trigger = chat.find(byLabel("Alpha actions"))!;
    expect(trigger).toBeDefined();
    await chat.click(trigger);
    expect(chat.find(byRole("menu"))?.attributes.get("aria-label")).toBe("Alpha actions");
  };

  // Pin to top closes the menu.
  await openMenu();
  const pinItem = chat.find((n) => n.attributes.get("role") === "menuitem" && n.textContent === "Pin to top")!;
  expect(pinItem).toBeDefined();
  await chat.click(pinItem);
  expect(chat.find(byRole("menu"))).toBeUndefined();

  // Copy folder path closes the menu.
  await openMenu();
  const copyItem = chat.find((n) => n.attributes.get("role") === "menuitem" && n.textContent === "Copy folder path")!;
  expect(copyItem).toBeDefined();
  await chat.click(copyItem);
  expect(chat.find(byRole("menu"))).toBeUndefined();

  // New task closes the menu.
  await openMenu();
  const newTaskItem = chat.find((n) => n.attributes.get("role") === "menuitem" && n.textContent === "New task")!;
  expect(newTaskItem).toBeDefined();
  await chat.click(newTaskItem);
  expect(chat.find(byRole("menu"))).toBeUndefined();
});

it("renders merged-but-unlanded tasks as read-only with local-copy note in LandedFooter and in the Merged sidebar group", async () => {
  const mergedUnlanded = {
    id: "t-merged-unlanded",
    title: "Keep env file safe",
    model: "claude:claude-opus-4-6",
    provider: "claude",
    kind: "task" as const,
    branch: "task/keep-env-file-safe",
    folder: "C:/Tasks/keep-env-file-safe",
    running: false,
    commits: 2,
    pr: { number: 42, url: "https://github.com/example/alpha/pull/42", state: "merged" as const },
    landed: false,
    done: false,
    messageCount: 2,
    createdAt: "2026-12-08T10:00:00.000Z",
    updatedAt: "2026-12-08T10:05:00.000Z",
  };
  const fullyLanded = {
    id: "t-landed",
    title: "Fully cleaned task",
    model: "claude:claude-opus-4-6",
    provider: "claude",
    kind: "task" as const,
    branch: "task/fully-cleaned",
    folder: "C:/Tasks/fully-cleaned",
    running: false,
    commits: 1,
    pr: { number: 41, url: "https://github.com/example/alpha/pull/41", state: "merged" as const },
    landed: true,
    done: false,
    messageCount: 2,
    createdAt: "2026-12-08T09:00:00.000Z",
    updatedAt: "2026-12-08T09:05:00.000Z",
  };
  const mergingCleanup = {
    id: "t-merging-cleanup",
    title: "Cleanup in flight",
    model: "claude:claude-opus-4-6",
    provider: "claude",
    kind: "task" as const,
    branch: "task/cleanup-in-flight",
    folder: "C:/Tasks/cleanup-in-flight",
    running: false,
    merging: true,
    commits: 1,
    pr: { number: 43, url: "https://github.com/example/alpha/pull/43", state: "merged" as const },
    landed: false,
    done: false,
    messageCount: 2,
    createdAt: "2026-12-08T10:10:00.000Z",
    updatedAt: "2026-12-08T10:15:00.000Z",
  };

  const chat = await mountMainWorkspace({
    projects: [{ key: "project-a", name: "Alpha", folder: "C:/Projects/Alpha" }],
    tasks: [mergedUnlanded, fullyLanded, mergingCleanup],
    initialStorage: {
      "meridian.selectedTask": JSON.stringify({ projectKey: "project-a", sessionId: "t-merged-unlanded" }),
      "meridian.taskSidebarGroupBy": "status",
      "meridian.taskDetailsOpen": "0",
    },
  });

  // Composer is hidden and New button is hidden for merged-but-unlanded task.
  const composerForm = chat.find(byClass("project-chat-composer"));
  expect(composerForm?.attributes.has("hidden")).toBe(true);
  expect(chat.find(hasClass("project-chat-clear-btn"))).toBeUndefined();

  // LandedFooter shows merged PR link, read-only status, and local-copy removal note.
  const footer = chat.find(byClass("project-chat-landed-footer"));
  expect(footer).toBeDefined();
  expect(footer?.textContent).toContain("PR #42 merged · Branch finished · Read-only");
  expect(footer?.textContent).toContain("Local copy still exists on disk. Cleanup retries automatically. See Details for the reason.");

  // In Group by: Status, the merged-but-unlanded task appears in the Merged bucket alongside landed tasks.
  const mergedSection = chat.find((n) => n.attributes.get("aria-label") === "Merged");
  expect(mergedSection).toBeDefined();
  expect(mergedSection?.textContent).toContain("Keep env file safe");
  expect(mergedSection?.textContent).toContain("Fully cleaned task");

  // Switch to the fully landed task: LandedFooter omits the local-copy note.
  const landedBtn = chat.find((n) => n.nodeName === "BUTTON" && n.textContent.includes("Fully cleaned task"))!;
  await chat.click(landedBtn);
  const landedFooter = chat.find(byClass("project-chat-landed-footer"));
  expect(landedFooter?.textContent).toContain("PR #41 merged · Branch finished · Read-only");
  expect(landedFooter?.textContent).not.toContain("Local copy still exists on disk");

  // Switch to a task whose PR merged while worktree cleanup is still running (merging: true):
  // LandedFooter does not prematurely claim the local copy must be closed by hand.
  const cleanupBtn = chat.find((n) => n.nodeName === "BUTTON" && n.textContent.includes("Cleanup in flight"))!;
  await chat.click(cleanupBtn);
  const cleanupFooter = chat.find(byClass("project-chat-landed-footer"));
  expect(cleanupFooter?.textContent).toContain("PR #43 merged · Branch finished · Read-only");
  expect(cleanupFooter?.textContent).not.toContain("Local copy still exists on disk");
});

it("drags and reorders pinned projects above and below each other in Group by Project while keeping unpinned order and controls intact", async () => {
  const mkMain = () => ({
    id: "main", title: "Project chat", model: "claude:claude-opus-5-5", provider: "claude", kind: "project-chat",
    branch: null, folder: null, running: false, commits: 0, pr: null, landed: false, createdAt: null, updatedAt: null,
  });
  const initialProjects = [
    { key: "alpha", name: "Alpha", folder: "C:/Projects/Alpha", pinned: true, order: 0 },
    { key: "beta", name: "Beta", folder: "C:/Projects/Beta", pinned: true, order: 1 },
    { key: "gamma", name: "Gamma", folder: "C:/Projects/Gamma", pinned: true, order: 2 },
    { key: "delta", name: "Delta", folder: "C:/Projects/Delta", pinned: false, order: 3 },
    { key: "epsilon", name: "Epsilon", folder: "C:/Projects/Epsilon", pinned: false, order: 4 },
  ];
  const chat = await mountMainWorkspace({
    projects: initialProjects,
    sessionsByProject: {
      alpha: [mkMain()],
      beta: [mkMain()],
      gamma: [mkMain()],
      delta: [mkMain()],
      epsilon: [mkMain()],
    },
  });

  const projectOrder = () =>
    chat.findAll((node) => node.nodeName === "SECTION" && (node.attributes.get("class") ?? "").includes("project-chat-group"))
      .map((node) => node.attributes.get("aria-label"));
  const sectionOf = (name: string) =>
    chat.find((node) => node.nodeName === "SECTION" && node.attributes.get("aria-label") === name)!;
  const headerOf = (name: string) => sectionOf(name).find(byClass("project-chat-group-head"))!;
  const makeDataTransfer = () => ({ effectAllowed: "", dropEffect: "", setData: vi.fn() });
  const withRect = (node: TestNode, top = 100, height = 40) => Object.assign(node, {
    getBoundingClientRect: () => ({ top, height, bottom: top + height, left: 0, right: 240, width: 240 }),
  });

  expect(projectOrder()).toEqual(["Alpha", "Beta", "Gamma", "Delta", "Epsilon"]);

  // Pinned headers are draggable; unpinned headers are not.
  expect(headerOf("Alpha").attributes.get("draggable")).toBe("true");
  expect(headerOf("Gamma").attributes.get("draggable")).toBe("true");
  expect(headerOf("Delta").attributes.get("draggable")).toBeUndefined();
  expect(headerOf("Epsilon").attributes.get("draggable")).toBeUndefined();

  // 1. Drag Gamma ABOVE Alpha (upper half of Alpha's group section -> data-drop-position="before").
  const dt1 = makeDataTransfer();
  const alphaSection = withRect(sectionOf("Alpha"), 100, 120);
  await chat.fire(headerOf("Gamma"), "onDragStart", { dataTransfer: dt1 });
  expect(dt1.setData).toHaveBeenCalledExactlyOnceWith("application/x-meridian-pinned-project", "gamma");
  expect(headerOf("Gamma").attributes.get("data-dragging")).toBe("true");
  await chat.fire(alphaSection, "onDragOver", { dataTransfer: dt1, clientY: 120 });
  expect(sectionOf("Alpha").attributes.get("data-drop-position")).toBe("before");
  await chat.fire(alphaSection, "onDrop", { dataTransfer: dt1, clientY: 120 });

  expect(projectOrder()).toEqual(["Gamma", "Alpha", "Beta", "Delta", "Epsilon"]);
  expect(chat.transportCalls.filter((c) => c.command === "projects_set_order").at(-1)?.args).toEqual({
    order: [
      "C:/Projects/Gamma",
      "C:/Projects/Alpha",
      "C:/Projects/Beta",
      "C:/Projects/Delta",
      "C:/Projects/Epsilon",
    ],
  });
  expect(sectionOf("Alpha").attributes.get("data-drop-position")).toBeUndefined();

  // 2. Drag Gamma BELOW Beta (lower half of Beta's group section, e.g. over its task rows -> data-drop-position="after").
  const dt2 = makeDataTransfer();
  const betaSection = withRect(sectionOf("Beta"), 200, 120);
  await chat.fire(headerOf("Gamma"), "onDragStart", { dataTransfer: dt2 });
  await chat.fire(betaSection, "onDragOver", { dataTransfer: dt2, clientY: 290 });
  expect(sectionOf("Beta").attributes.get("data-drop-position")).toBe("after");
  await chat.fire(betaSection, "onDrop", { dataTransfer: dt2, clientY: 290 });

  expect(projectOrder()).toEqual(["Alpha", "Beta", "Gamma", "Delta", "Epsilon"]);
  expect(chat.transportCalls.filter((c) => c.command === "projects_set_order").at(-1)?.args).toEqual({
    order: [
      "C:/Projects/Alpha",
      "C:/Projects/Beta",
      "C:/Projects/Gamma",
      "C:/Projects/Delta",
      "C:/Projects/Epsilon",
    ],
  });

  // 3. Dragging from action buttons (pin/add/menu) is prevented even when dragstart's target is the
  //    draggable header itself (matching Chromium behavior), and collapse/menu/pin/add clicks keep working.
  const preventDrag = vi.fn();
  await chat.fire(headerOf("Alpha"), "onPointerDown", {
    target: { closest: (sel: string) => sel.includes(".project-chat-group-actions") ? {} : null },
  });
  await chat.fire(headerOf("Alpha"), "onDragStart", {
    target: { closest: () => null },
    preventDefault: preventDrag,
    dataTransfer: makeDataTransfer(),
  });
  expect(preventDrag).toHaveBeenCalled();
  expect(headerOf("Alpha").attributes.get("data-dragging")).toBeUndefined();

  // Advance past the 50ms post-drag click suppression window, then verify collapse, menu, add, and pin clicks.
  await act(async () => { vi.advanceTimersByTime(100); });
  const alphaToggle = headerOf("Alpha").find(byClass("project-chat-group-toggle"))!;
  expect(alphaToggle.attributes.get("aria-expanded")).toBe("true");
  await chat.click(alphaToggle);
  expect(headerOf("Alpha").find(byClass("project-chat-group-toggle"))?.attributes.get("aria-expanded")).toBe("false");
  await chat.click(headerOf("Alpha").find(byClass("project-chat-group-toggle"))!);
  expect(headerOf("Alpha").find(byClass("project-chat-group-toggle"))?.attributes.get("aria-expanded")).toBe("true");

  await chat.click(chat.find(byLabel("Alpha actions"))!);
  expect(chat.find(byRole("menu"))).toBeDefined();
  // A second click on the button closes its menu.
  await chat.click(chat.find(byLabel("Alpha actions"))!);
  expect(chat.find(byRole("menu"))).toBeUndefined();
  await chat.click(chat.find(byLabel("New task in Alpha"))!);
  expect(chat.find(byLabel("Task prompt"))).toBeDefined();
  await chat.click(chat.find((n) => n.nodeName === "BUTTON" && n.textContent === "Cancel")!);

  await chat.click(chat.find(byLabel("Unpin Beta"))!);
  expect(projectOrder()).toEqual(["Alpha", "Gamma", "Beta", "Delta", "Epsilon"]);
});

it("reorders pinned projects in Project Chats under non-Project groupings, honors pinned order in Sort by Project, and survives reload", async () => {
  const mkMain = () => ({
    id: "main", title: "Project chat", model: "claude:claude-opus-5-5", provider: "claude", kind: "project-chat",
    branch: null, folder: null, running: false, commits: 0, pr: null, landed: false, createdAt: null, updatedAt: null,
  });
  const mkTask = (id: string, title: string, updatedAt: string) => ({
    id, title, model: "codex:gpt", provider: "codex", kind: "task",
    branch: `task/${id}`, folder: `C:/Tasks/${id}`, running: false, commits: 0, pr: null, landed: false,
    createdAt: updatedAt, updatedAt,
  });
  const persistedProjects = [
    { key: "alpha", name: "Alpha", folder: "C:/Projects/Alpha", pinned: true, order: 0 },
    { key: "beta", name: "Beta", folder: "C:/Projects/Beta", pinned: true, order: 1 },
    { key: "gamma", name: "Gamma", folder: "C:/Projects/Gamma", pinned: true, order: 2 },
    { key: "delta", name: "Delta", folder: "C:/Projects/Delta", pinned: false, order: 3 },
  ];
  const sessionsByProject = {
    alpha: [mkMain(), mkTask("t-alpha", "Alpha task", "2026-12-08T10:00:00.000Z")],
    beta: [mkMain(), mkTask("t-beta", "Beta task", "2026-12-08T10:00:00.000Z")],
    gamma: [mkMain(), mkTask("t-gamma", "Gamma task", "2026-12-08T10:00:00.000Z")],
    delta: [mkMain(), mkTask("t-delta", "Delta task", "2026-12-08T10:00:00.000Z")],
  };

  const chat = await mountMainWorkspace({
    initialStorage: {
      "meridian.taskSidebarGroupBy": "none",
      "meridian.taskSidebarSortBy": "project",
    },
    projects: persistedProjects,
    sessionsByProject,
  });

  const projectChatRows = () => {
    const section = chat.find((n) => n.nodeName === "SECTION" && n.attributes.get("aria-label") === "Project Chats")!;
    return section.find((n) => n.nodeName === "UL")!.children;
  };
  const projectChatNames = () => projectChatRows().map((li) => li.find(byClass("project-chat-session-title"))?.textContent);
  const flatTaskTitles = () => {
    const section = chat.find((n) => n.nodeName === "SECTION" && n.attributes.get("aria-label") === "Tasks")!;
    return section.find((n) => n.nodeName === "UL")!.children.map((li) => li.find(byClass("project-chat-session-title"))?.textContent);
  };
  const rowOf = (name: string) => projectChatRows().find((li) => li.find(byClass("project-chat-session-title"))?.textContent === name)!;

  expect(projectChatNames()).toEqual(["Alpha", "Beta", "Gamma", "Delta"]);
  expect(flatTaskTitles()).toEqual(["Alpha task", "Beta task", "Gamma task", "Delta task"]);

  // Pinned Project Chats rows are draggable; unpinned Delta row is not.
  expect(rowOf("Gamma").attributes.get("draggable")).toBe("true");
  expect(rowOf("Delta").attributes.get("draggable")).toBeUndefined();

  // Pressing on the star pin button inside a Project Chats row cancels dragstart even when dragstart's
  // target is the draggable <li> itself. The star sits in the row's end slot, which is what the row asks for.
  const preventRowDrag = vi.fn();
  await chat.fire(rowOf("Gamma"), "onPointerDown", {
    target: { closest: (sel: string) => sel.includes(".project-chat-row-end") ? {} : null },
  });
  await chat.fire(rowOf("Gamma"), "onDragStart", {
    target: { closest: () => null },
    preventDefault: preventRowDrag,
    dataTransfer: { effectAllowed: "", dropEffect: "", setData: vi.fn() },
  });
  expect(preventRowDrag).toHaveBeenCalled();
  expect(rowOf("Gamma").attributes.get("data-dragging")).toBeUndefined();

  // Drag Gamma above Alpha in Project Chats.
  const dt = { effectAllowed: "", dropEffect: "", setData: vi.fn() };
  const alphaRow = Object.assign(rowOf("Alpha"), {
    getBoundingClientRect: () => ({ top: 80, height: 44, bottom: 124, left: 0, right: 240, width: 240 }),
  });
  await chat.fire(rowOf("Gamma"), "onDragStart", { dataTransfer: dt });
  await chat.fire(alphaRow, "onDragOver", { dataTransfer: dt, clientY: 90 });
  expect(rowOf("Alpha").attributes.get("data-drop-position")).toBe("before");
  await chat.fire(alphaRow, "onDrop", { dataTransfer: dt, clientY: 90 });

  expect(projectChatNames()).toEqual(["Gamma", "Alpha", "Beta", "Delta"]);
  // Sort by: Project honors persisted pinned order (Gamma before Alpha, not alphabetical).
  expect(flatTaskTitles()).toEqual(["Gamma task", "Alpha task", "Beta task", "Delta task"]);
  expect(chat.transportCalls.filter((c) => c.command === "projects_set_order").at(-1)?.args).toEqual({
    order: [
      "C:/Projects/Gamma",
      "C:/Projects/Alpha",
      "C:/Projects/Beta",
      "C:/Projects/Delta",
    ],
  });

  // Simulate full page reload: unmount and remount with the persisted project rows.
  const savedAfterDrag = chat.projectsList.map((p) => ({ ...p }));
  act(() => root?.unmount());
  root = undefined;

  const reloaded = await mountMainWorkspace({
    initialStorage: {
      "meridian.taskSidebarGroupBy": "project",
      "meridian.taskSidebarSortBy": "project",
    },
    projects: savedAfterDrag,
    sessionsByProject,
  });
  const reloadedOrder = reloaded.findAll((node) => node.nodeName === "SECTION" && (node.attributes.get("class") ?? "").includes("project-chat-group"))
    .map((node) => node.attributes.get("aria-label"));
  expect(reloadedOrder).toEqual(["Gamma", "Alpha", "Beta", "Delta"]);

  // Switch back to Group by: None + Sort by: Project after reload: custom pinned order still holds.
  await pickSidebarView(reloaded, "Grouping", "None");
  const reloadedFlatTasks = reloaded.find((n) => n.nodeName === "SECTION" && n.attributes.get("aria-label") === "Tasks")!
    .find((n) => n.nodeName === "UL")!.children
    .map((li) => li.find(byClass("project-chat-session-title"))?.textContent);
  expect(reloadedFlatTasks).toEqual(["Gamma task", "Alpha task", "Beta task", "Delta task"]);
});

it("persists Notes's position when dragging a pinned Notes below another pinned project", async () => {
  const mkMain = () => ({
    id: "main", title: "Project chat", model: "claude:claude-opus-5-5", provider: "claude", kind: "project-chat",
    branch: null, folder: null, running: false, commits: 0, pr: null, landed: false, createdAt: null, updatedAt: null,
  });
  const chat = await mountMainWorkspace({
    projects: [
      { key: "notes", name: "Notes", folder: NOTES_FOLDER, pinned: true, order: 0 },
      { key: "alpha", name: "Alpha", folder: "C:/Projects/Alpha", pinned: true, order: 1 },
      { key: "beta", name: "Beta", folder: "C:/Projects/Beta", pinned: true, order: 2 },
    ],
    sessionsByProject: {
      "notes": [mkMain()],
      alpha: [mkMain()],
      beta: [mkMain()],
    },
  });

  const sectionOf = (name: string) =>
    chat.find((node) => node.nodeName === "SECTION" && node.attributes.get("aria-label") === name)!;
  const headerOf = (name: string) => sectionOf(name).find(byClass("project-chat-group-head"))!;
  const projectOrder = () =>
    chat.findAll((node) => node.nodeName === "SECTION" && (node.attributes.get("class") ?? "").includes("project-chat-group"))
      .map((node) => node.attributes.get("aria-label"));

  expect(projectOrder()).toEqual(["Notes", "Alpha", "Beta"]);

  const dt = { effectAllowed: "", dropEffect: "", setData: vi.fn() };
  const betaSection = Object.assign(sectionOf("Beta"), {
    getBoundingClientRect: () => ({ top: 200, height: 100, bottom: 300, left: 0, right: 240, width: 240 }),
  });
  await chat.fire(headerOf("Notes"), "onDragStart", { dataTransfer: dt });
  await chat.fire(betaSection, "onDragOver", { dataTransfer: dt, clientY: 280 });
  await chat.fire(betaSection, "onDrop", { dataTransfer: dt, clientY: 280 });

  expect(chat.transportCalls.filter((c) => c.command === "projects_set_order").at(-1)?.args).toEqual({
    order: ["C:/Projects/Alpha", "C:/Projects/Beta", NOTES_FOLDER],
  });
  // After notifyProjectsChanged refetches /projects, Notes stays below Beta (no order tie at 0).
  expect(projectOrder()).toEqual(["Alpha", "Beta", "Notes"]);
});

it("renders a one-click check-mark button on the Merged section header that marks all merged tasks done without collapsing the section", async () => {
  const mkMain = () => ({
    id: "main", title: "Project chat", model: "claude:claude-opus-5-5", provider: "claude", kind: "project-chat",
    branch: null, folder: null, running: false, commits: 0, pr: null, landed: false, createdAt: null, updatedAt: null,
  });
  const mkMerged = (id: string, title: string, prNumber: number) => ({
    id, title, model: "codex:gpt", provider: "codex", kind: "task",
    branch: `task/${id}`, folder: null, running: false, commits: 0,
    pr: { number: prNumber, url: `https://example.test/o/r/pull/${prNumber}`, state: "merged" },
    landed: true, done: false,
    createdAt: "2026-12-08T10:00:00.000Z", updatedAt: "2026-12-08T10:05:00.000Z",
  });
  const mkReady = (id: string, title: string) => ({
    id, title, model: "codex:gpt", provider: "codex", kind: "task",
    branch: `task/${id}`, folder: `C:/Tasks/${id}`, running: false, commits: 1, pr: null,
    landed: false, done: false,
    createdAt: "2026-12-08T09:00:00.000Z", updatedAt: "2026-12-08T09:05:00.000Z",
  });

  const chat = await mountMainWorkspace({
    initialStorage: { "meridian.taskSidebarGroupBy": "status" },
    projects: [
      { key: "alpha", name: "Alpha", folder: "C:/Projects/Alpha" },
      { key: "beta", name: "Beta", folder: "C:/Projects/Beta" },
    ],
    sessionsByProject: {
      alpha: [mkMain(), mkMerged("m1", "Merged one", 101), mkReady("r1", "Ready task")],
      beta: [mkMain(), mkMerged("m2", "Merged two", 102)],
    },
  });

  const sectionOf = (label: string) =>
    chat.find((node) => node.nodeName === "SECTION" && node.attributes.get("aria-label") === label);

  // Check-mark button appears on Merged header, not on Needs you header.
  const mergedSection = sectionOf("Merged")!;
  expect(mergedSection).toBeDefined();
  const needsYouSection = sectionOf("Needs you")!;
  expect(needsYouSection).toBeDefined();
  const clearBtn = mergedSection.find(byLabel("Mark all merged tasks done"))!;
  expect(clearBtn).toBeDefined();
  expect(clearBtn.attributes.get("title")).toBe("Clear all merged");
  expect(needsYouSection.find(byLabel("Mark all merged tasks done"))).toBeUndefined();

  // Clicking the check mark stops propagation (does not toggle section collapse) and marks every merged task done.
  const stopPropagation = vi.fn();
  await chat.fire(clearBtn, "onClick", { stopPropagation });
  expect(stopPropagation).toHaveBeenCalledTimes(1);
  expect(chat.storage.get("meridian.taskCollapsed")).toBeUndefined();

  const doneCalls = chat.requests
    .filter((r) => r.url.endsWith("/project-chat/session/done"))
    .map((r) => r.body);
  expect(doneCalls).toEqual([
    { project: "alpha", session: "m1", done: true },
    { project: "beta", session: "m2", done: true },
  ]);

  // All merged tasks moved into Done (2) and the Merged section is gone; Needs you task stays active.
  expect(sectionOf("Merged")).toBeUndefined();
  expect(sectionOf("Needs you")).toBeDefined();
  expect(chat.find(byClass("project-chat-completed-toggle"))?.textContent).toContain("Done (2)");
});

it("disables the Merged check-mark button while in flight, ignores rapid double-clicks, and surfaces partial failures", async () => {
  const mkMain = () => ({
    id: "main", title: "Project chat", model: "claude:claude-opus-5-5", provider: "claude", kind: "project-chat",
    branch: null, folder: null, running: false, commits: 0, pr: null, landed: false, createdAt: null, updatedAt: null,
  });
  const mkMerged = (id: string, title: string, prNumber: number) => ({
    id, title, model: "codex:gpt", provider: "codex", kind: "task",
    branch: `task/${id}`, folder: null, running: false, commits: 0,
    pr: { number: prNumber, url: `https://example.test/o/r/pull/${prNumber}`, state: "merged" },
    landed: true, done: false,
    createdAt: "2026-12-08T10:00:00.000Z", updatedAt: "2026-12-08T10:05:00.000Z",
  });

  const sessionsByProject: Record<string, object[]> = {
    alpha: [mkMain(), mkMerged("m1", "Merged ok", 201), mkMerged("m2", "Merged fail", 202)],
  };
  const resolvers: Array<() => void> = [];

  const chat = await mountMainWorkspace({
    initialStorage: { "meridian.taskSidebarGroupBy": "status" },
    projects: [{ key: "alpha", name: "Alpha", folder: "C:/Projects/Alpha" }],
    sessionsByProject,
    onDoneRequest: (body) => new Promise<Response>((resolve) => {
      const req = body as { session?: string; done?: boolean };
      resolvers.push(() => {
        if (req.session === "m2") {
          resolve(new Response(JSON.stringify({ error: "Disk write failed" }), { status: 500 }));
        } else {
          sessionsByProject.alpha = sessionsByProject.alpha!.map((s) =>
            (s as { id?: string }).id === req.session ? { ...s, done: req.done } : s,
          );
          resolve(Response.json({ ok: true }));
        }
      });
    }),
  });

  const clearBtn = chat.find(byLabel("Mark all merged tasks done"))!;
  // Fire two rapid clicks before the first request settles: only one batch of requests should be sent.
  await act(async () => {
    const key = Object.keys(clearBtn).find((name) => name.startsWith("__reactProps$"))!;
    const onClick = (clearBtn as unknown as Record<string, Record<string, (e: object) => void>>)[key]!.onClick!;
    onClick({ target: clearBtn, currentTarget: clearBtn, preventDefault() {}, stopPropagation() {} });
    onClick({ target: clearBtn, currentTarget: clearBtn, preventDefault() {}, stopPropagation() {} });
  });

  const doneCalls = () => chat.requests.filter((r) => r.url.endsWith("/project-chat/session/done"));
  expect(doneCalls()).toHaveLength(2);

  // Settle both requests: m1 succeeds (moves to Done (1)), m2 fails (reverts back to Merged and shows alert).
  await act(async () => {
    for (const finish of resolvers) finish();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(chat.find(byClass("project-chat-completed-toggle"))?.textContent).toContain("Done (1)");
  const mergedSection = chat.find((node) => node.nodeName === "SECTION" && node.attributes.get("aria-label") === "Merged");
  expect(mergedSection?.textContent).toContain("Merged fail");
  expect(mergedSection?.textContent).not.toContain("Merged ok");
  expect(chat.find(byClass("project-chat-sessions-error"))?.textContent).toContain("Disk write failed");
  // Button is re-enabled after the bulk request finishes.
  expect(mergedSection?.find(byLabel("Mark all merged tasks done"))?.attributes.get("disabled")).toBeUndefined();
});

it("reconnects quietly: the transcript and the message being typed stay, and the bar waits about 15 seconds", async () => {
  const chat = await mountChat();
  await chat.emit({ ...snapshot, turnId: null, messages: [{ id: "earlier", role: "assistant", text: "An earlier answer" }] });
  const textarea = () => chat.find(mainTextarea) as unknown as { value?: string };
  await chat.fire(textarea() as unknown as TestNode, "onChange", { target: { value: "half-written reply" } });
  const bar = () => chat.find((node) => Boolean(node.attributes.get("class")?.includes("project-chat-status-error")));
  const label = () => chat.find(byClass("project-chat-conn-label"));
  expect(label()).toBeUndefined();

  // The phone was switched to another app and the connection is gone.
  await chat.drop();
  expect(label()?.textContent).toBe("Reconnecting…");
  expect(bar()).toBeUndefined();
  expect(chat.text()).toContain("An earlier answer");
  expect(chat.text()).not.toContain("Loading conversation");
  expect(textarea().value).toBe("half-written reply");

  // Still down after several tries: nothing louder yet.
  await chat.wait(14_000);
  expect(bar()).toBeUndefined();
  expect(label()?.textContent).toBe("Reconnecting…");

  // About 15 seconds in, the bar and its button appear. Nothing typed or read is lost.
  await chat.wait(1_500);
  expect(bar()?.textContent).toContain("Chat disconnected. Reconnect to check the conversation.");
  expect(bar()?.find((node) => node.nodeName === "BUTTON")?.textContent).toBe("Reconnect");
  expect(label()).toBeUndefined();
  expect(chat.text()).toContain("An earlier answer");
  expect(textarea().value).toBe("half-written reply");
  drafts.clear();
});

it("reopens on the project, the task and the unsent message that a discarded page left behind", async () => {
  const projects = [
    { key: "project-a", name: "Alpha", folder: "C:/Projects/Alpha" },
    { key: "project-b", name: "Beta", folder: "C:/Projects/Beta" },
  ];
  const task = {
    id: "t-keep", title: "Keep chat connected", model: "codex:gpt", provider: "codex", kind: "task",
    branch: "task/keep-1", folder: "C:/Tasks/project-b/keep-1", running: false, commits: 0, pr: null, landed: false,
    createdAt: "2026-12-06T00:00:00.000Z", updatedAt: "2026-12-06T00:01:00.000Z",
  };
  const tasksByProject = { "project-b": [task] };
  drafts.clear();

  const before = await mountMainWorkspace({ projects, tasksByProject });
  const row = (page: typeof before) => page.find((node) =>
    node.attributes.get("class") === "project-chat-session" && node.textContent.includes("Keep chat connected"));
  await before.click(row(before)!);
  await before.changeTextarea("half-written reply");
  // Typing pauses; the draft is written. Then the phone discards the page: nothing in memory survives.
  await before.tickPoll();
  const left = Object.fromEntries(before.storage);
  expect(JSON.parse(left["meridian.selectedTask"]!)).toEqual({ projectKey: "project-b", sessionId: "t-keep" });
  act(() => root?.unmount());
  root = undefined;
  drafts.reload();

  const after = await mountMainWorkspace({ projects, tasksByProject, initialStorage: left });
  // Not the first project's chat, and not an empty composer.
  expect(after.find((node) => node.nodeName === "H2" && node.textContent === "Keep chat connected")).toBeDefined();
  expect(row(after)?.attributes.get("aria-current")).toBe("true");
  expect((after.find(mainTextarea) as unknown as { value?: string }).value).toBe("half-written reply");
  expect(after.storage.get("meridian.activeWorkspace")).toBe("C:/Projects/Beta");
  drafts.clear();
});

it("brings back a new task that was being written when the page was discarded", async () => {
  const projects = [
    { key: "project-a", name: "Alpha", folder: "C:/Projects/Alpha" },
    { key: "project-b", name: "Beta", folder: "C:/Projects/Beta" },
  ];
  drafts.clear();
  const before = await mountMainWorkspace({ projects });
  await before.click(before.find(byLabel("New task in Beta"))!);
  await before.changeTextarea("Add a dark mode toggle");
  await before.tickPoll();
  const left = Object.fromEntries(before.storage);
  act(() => root?.unmount());
  root = undefined;
  drafts.reload();

  const after = await mountMainWorkspace({ projects, initialStorage: left });
  const prompt = after.find(byLabel("Task prompt")) as unknown as { value?: string } | undefined;
  expect(prompt?.value).toBe("Add a dark mode toggle");
  // On the project it was being written for, not the first one.
  expect(after.find(byLabel("Task prompt"))?.attributes.get("placeholder")).toBe("What should this task do in Beta?");
  // No conversation has been opened in this page, and the task can still be started or saved: the models loaded.
  const button = (text: string) => after.find((node) => node.nodeName === "BUTTON" && node.textContent === text);
  expect(button("Save as draft")?.attributes.has("disabled")).toBe(false);
  expect(after.find(byLabel("Start task"))?.attributes.has("disabled")).toBe(false);
  const dock = after.find(byClass("quick-task-dock"))!;
  expect(dock.find(byLabel("Model"))).toBeDefined();
  await after.changeInput(dock.find(byClass("quick-task-input"))!, "Review spacing");
  expect(dock.find((node) => node.attributes.get("aria-keyshortcuts") === "Enter")?.attributes.has("disabled")).toBe(false);
  expect(prompt?.value).toBe("Add a dark mode toggle");
  await after.changeInput(dock.find(byClass("quick-task-input"))!, "");

  // Cancel throws the text away, as it always did: the next New task starts empty.
  await after.click(after.find((node) => node.nodeName === "BUTTON" && node.textContent === "Cancel")!);
  expect(after.find(byLabel("Task prompt"))).toBeUndefined();
  await after.click(after.find(byLabel("New task in Beta"))!);
  expect((after.find(byLabel("Task prompt")) as unknown as { value?: string }).value).toBe("");
  drafts.clear();
});

describe("the Tasks list shows projects as the server describes them", () => {
  const mkMain = () => ({
    id: "main", title: "Project chat", model: "claude:claude-opus-4-8", provider: "claude", kind: "project-chat",
    branch: "main", folder: "C:/Projects/X", running: false, commits: 0, pr: null, landed: false,
    createdAt: "2026-12-06T00:00:00.000Z", updatedAt: "2026-12-06T00:00:00.000Z",
  });
  const groupsOf = (chat: { findAll: (match: (node: TestNode) => boolean) => TestNode[] }) =>
    chat.findAll((node) => node.nodeName === "SECTION" && (node.attributes.get("class") ?? "").includes("project-chat-group"))
      .map((node) => node.attributes.get("aria-label")).sort();

  it("a permanent project is protected: it cannot be pinned or unpinned there", async () => {
    const chat = await mountMainWorkspace({
      // The registry's own name is `permanent`.
      projects: [
        { key: "alpha", name: "Alpha", folder: "C:/Projects/Alpha" },
        { key: "kept", name: "Kept", folder: "C:/Projects/Kept", permanent: true },
      ],
      sessionsByProject: { alpha: [mkMain()], kept: [mkMain()] },
    });
    expect(groupsOf(chat)).toEqual(["Alpha", "Kept"]);
    const pins = chat.findAll((node) => /^(?:Pin|Unpin) /.test(node.attributes.get("aria-label") ?? "")).map((node) => node.attributes.get("aria-label"));
    expect(pins).toContain("Pin Alpha");
    expect(pins).not.toContain("Pin Kept");
  });

  it("a hidden or retired project is left out, as the terminal and Settings lists leave it out", async () => {
    const chat = await mountMainWorkspace({
      projects: [
        { key: "alpha", name: "Alpha", folder: "C:/Projects/Alpha" },
        { key: "gone", name: "Gone", folder: "C:/Projects/Gone", hidden: true },
        { key: "old", name: "Old", folder: "C:/Projects/Old", retired: true },
        { key: "kept", name: "Kept", folder: "C:/Projects/Kept", permanent: true, hidden: false },
      ],
      sessionsByProject: { alpha: [mkMain()], kept: [mkMain()], gone: [mkMain()], old: [mkMain()] },
    });
    expect(groupsOf(chat)).toEqual(["Alpha", "Kept"]);
  });
});

describe("a phone opens the pane the next step is in", () => {
  const HEAD = "aabbccd";
  const approved = {
    id: "review-1", round: 1, commitSha: HEAD, verdict: "approve", status: "completed",
    model: "claude:review", finishedAt: "2026-01-02T10:00:00Z", findingCount: 0, warningCount: 0, blockerCount: 0,
  };
  const running = { ...approved, verdict: null, status: "running", finishedAt: null };
  const asRun = (summary: typeof approved | typeof running) => ({
    ...summary, findings: [], summary: summary.status === "completed" ? "Clean." : "", authorModel: null,
    messages: [], screenshots: [], startedAt: "2026-01-02T09:58:00Z", lane: "standard",
  });
  const snapshotOf = (summary: typeof approved | typeof running) => ({
    latest: asRun(summary), history: [asRun(summary)], stale: false, headSha: HEAD, lane: "standard",
    suggestedModel: summary.model, authorModel: null, uiFilesTouched: false,
  });
  const row = (id: string, title: string, fields: object = {}) => ({
    id, title, model: "codex:task", provider: "codex", kind: "task", branch: `task/${id}`, folder: `copy/${id}`,
    running: false, commits: 1, pr: null, landed: false, createdAt: null, updatedAt: null, ...fields,
  });
  const statusFor = (task: object) => ({
    project: { key: "project-a", folder: "project", branch: "main", uncommitted: [], uncommittedCount: 0, leftBehind: [] },
    task: { ...task, headSha: HEAD, behindCount: 0, commits: [{ sha: HEAD, subject: "Change" }], changedFiles: [], uncommitted: [] },
  });
  const NO_REVIEW = { ...snapshotOf(running), latest: null, history: [] };
  const reviewing = row("reviewing", "Being reviewed", { latestReview: { ...running, stale: false, headSha: HEAD } });
  const idle = row("idle", "Nothing to do", { commits: 0 });
  const asked = row("asked", "Asked a question", { commits: 0, waitingFor: "Which carrier?" });
  const unreviewed = row("unreviewed", "Needs a review");

  async function workspace(opts: { phone: boolean; tasks?: object[]; selected?: string; snapshot?: Record<string, unknown> }) {
    const tasks = opts.tasks ?? [reviewing, idle, asked, unreviewed];
    const chat = await mountMainWorkspace({
      phone: opts.phone,
      tasks,
      reviewSnapshot: opts.snapshot ?? NO_REVIEW,
      status: (_project, session) => statusFor(tasks.find((task) => (task as { id: string }).id === session) ?? {}),
      initialStorage: {
        "meridian.selectedTask": JSON.stringify({ projectKey: "project-a", sessionId: opts.selected ?? "idle" }),
        "meridian.taskDetailsOpen": "0",
      },
    });
    const root = () => chat.find(byClass("project-chat-workspace"))!;
    return {
      ...chat,
      pane: () => root().attributes.get("data-phone-pane"),
      bar: () => chat.find((node) => node.attributes.get("data-testid") === "phone-next-step"),
      barWords: () => chat.find((node) => node.attributes.get("data-testid") === "phone-next-step-words")?.textContent,
      barButton: () => chat.find((node) => node.attributes.get("data-testid") === "phone-next-step-action"),
      detailsMounted: () => Boolean(chat.find(byClass("project-chat-details"))),
      open: (title: string) => chat.click(chat.find((node) => node.attributes.get("class") === "project-chat-session" && node.textContent.includes(title))!),
      tab: (label: string) => chat.click(chat.findAll(byClass("phone-pane-tab")).find((node) => node.textContent.includes(label))!),
      announced: () => chat.find((node) => node.attributes.get("data-testid") === "phone-announcement")?.textContent,
    };
  }

  it("goes to Details for a task whose next step is there, and to the conversation otherwise", async () => {
    const chat = await workspace({ phone: true });
    expect(chat.pane()).toBe("chat");
    await chat.open("Needs a review");
    expect(chat.pane()).toBe("details");
    await chat.open("Nothing to do");
    expect(chat.pane()).toBe("chat");
    expect(chat.bar()).toBeUndefined();
    // A task waiting for an answer is answered in its conversation, and the bar says so.
    await chat.open("Asked a question");
    expect(chat.pane()).toBe("chat");
    expect(chat.barWords()).toBe("Waiting for your answerWhich carrier?");
    expect(chat.barButton()?.textContent).toBe("Reply");
    // A review that is running has nothing to press: the conversation, with a quiet bar.
    await chat.open("Being reviewed");
    expect(chat.pane()).toBe("chat");
    expect(chat.barWords()).toBe("Reviewing…");
    expect(chat.barButton()).toBeUndefined();
  });

  it("counts Needs you on the Tasks tab and marks Details when the open task's step is there", async () => {
    const chat = await workspace({ phone: true, selected: "unreviewed" });
    const badge = (id: string) => chat.find((node) => node.attributes.get("data-testid") === `phone-badge-${id}`);
    // The unreviewed task and the one that asked a question need the person; the reviewing and idle ones do not.
    expect(badge("tasks")?.textContent).toBe("2");
    expect(badge("details")).toBeDefined();
    await chat.open("Nothing to do");
    expect(badge("details")).toBeUndefined();
    expect(badge("tasks")?.textContent).toBe("2");
  });

  it("switches to Details when a review finishes on the conversation in view, once", async () => {
    const chat = await workspace({ phone: true, selected: "reviewing", snapshot: snapshotOf(running) });
    expect(chat.pane()).toBe("chat");
    expect(chat.barWords()).toBe("Reviewing…");
    const done = { ...reviewing, latestReview: { ...approved, stale: false, headSha: HEAD } };
    chat.setSessions([{ id: "main", title: "Project chat", model: "codex:gpt", provider: "codex", kind: "project-chat",
      branch: null, folder: null, running: false, commits: 0, pr: null, landed: false, messageCount: 0, createdAt: null, updatedAt: null },
      done, idle, asked, unreviewed]);
    // The review's own stream says it finished, before the next read of the list.
    await chat.emitReview({ type: "snapshot", snapshot: snapshotOf(approved) });
    expect(chat.pane()).toBe("details");
    expect(chat.announced()).toBe("Review finished. Showing Details.");
    await chat.tickPoll();
    expect(chat.pane()).toBe("details");
    // The words are cleared once said, so a later switch with the same words is read out again.
    expect(chat.announced()).toBe("");
    // Gone back to the conversation, the person stays there: later polls of the same review do not switch.
    await chat.tab("Chat");
    expect(chat.pane()).toBe("chat");
    await chat.tickPoll();
    await chat.tickPoll();
    expect(chat.pane()).toBe("chat");
    expect(chat.bar()).toBeDefined();
  });

  for (const [name, hold] of [
    ["typing in the message box", (chat: Awaited<ReturnType<typeof workspace>>) => { chat.find(mainTextarea)!.focus(); }],
    ["on the task list", async (chat: Awaited<ReturnType<typeof workspace>>) => { await chat.tab("Tasks"); }],
  ] as const) {
    it(`does not switch while the person is ${name}`, async () => {
      const chat = await workspace({ phone: true, selected: "reviewing", snapshot: snapshotOf(running) });
      await hold(chat);
      const before = chat.pane();
      chat.setSessions([{ id: "main", title: "Project chat", model: "codex:gpt", provider: "codex", kind: "project-chat",
        branch: null, folder: null, running: false, commits: 0, pr: null, landed: false, messageCount: 0, createdAt: null, updatedAt: null },
        { ...reviewing, latestReview: { ...approved, stale: false, headSha: HEAD } }, idle, asked, unreviewed]);
      await chat.emitReview({ type: "snapshot", snapshot: snapshotOf(approved) });
      await chat.tickPoll();
      expect(chat.pane()).toBe(before);
      // Nor afterwards: the event was shown by the bar and the badge, and is not kept for later.
      (document as unknown as { activeElement: unknown }).activeElement = null;
      await chat.tickPoll();
      expect(chat.pane()).toBe(before);
      expect(chat.find((node) => node.attributes.get("data-testid") === "phone-badge-details")).toBeDefined();
    });
  }

  it("does not switch for a review that had finished before the task was opened, or when a reply ends", async () => {
    const done = { ...reviewing, latestReview: { ...approved, stale: false, headSha: HEAD } };
    const working = row("working", "Still working", { running: true, commits: 0 });
    const chat = await workspace({ phone: true, selected: "working", tasks: [done, working], snapshot: snapshotOf(approved) });
    expect(chat.pane()).toBe("chat");
    chat.setSessions([{ id: "main", title: "Project chat", model: "codex:gpt", provider: "codex", kind: "project-chat",
      branch: null, folder: null, running: false, commits: 0, pr: null, landed: false, messageCount: 0, createdAt: null, updatedAt: null },
      done, { ...working, running: false, commits: 2 }]);
    await chat.tickPoll();
    // The reply is what the person is waiting to read: the conversation stays, and the bar appears under it.
    expect(chat.pane()).toBe("chat");
    expect(chat.bar()).toBeDefined();
  });

  it("changes nothing above phone width", async () => {
    const chat = await workspace({ phone: false, selected: "reviewing", snapshot: snapshotOf(running) });
    expect(chat.detailsMounted()).toBe(false);
    expect(chat.bar()).toBeUndefined();
    await chat.open("Needs a review");
    expect(chat.pane()).toBe("chat");
    expect(chat.detailsMounted()).toBe(false);
    expect(chat.bar()).toBeUndefined();
    expect(chat.find((node) => node.attributes.get("data-testid") === "phone-badge-tasks")).toBeUndefined();
    // Nothing is read for a closed Details panel, as before.
    expect(chat.requests.filter((request) => request.url.includes("/project-chat/status"))).toHaveLength(0);
    await chat.open("Being reviewed");
    chat.setSessions([{ id: "main", title: "Project chat", model: "codex:gpt", provider: "codex", kind: "project-chat",
      branch: null, folder: null, running: false, commits: 0, pr: null, landed: false, messageCount: 0, createdAt: null, updatedAt: null },
      { ...reviewing, latestReview: { ...approved, stale: false, headSha: HEAD } }, idle, asked, unreviewed]);
    await chat.tickPoll();
    expect(chat.pane()).toBe("chat");
    expect(chat.detailsMounted()).toBe(false);
  });
});

describe("mounted task-list polling across projects", () => {
  const mkMain = () => ({
    id: "main", title: "Project chat", model: "codex:gpt", provider: "codex", kind: "project-chat",
    branch: null, folder: null, running: false, commits: 0, pr: null, landed: false, messageCount: 0, createdAt: null, updatedAt: null,
  });
  const mkTask = (id: string, title: string, over: Record<string, unknown> = {}) => ({
    id, title, model: "codex:gpt", provider: "codex", kind: "task",
    branch: `task/${id}`, folder: `C:/Tasks/${id}`, running: false, commits: 0, pr: null, landed: false,
    createdAt: "2026-12-06T00:00:00.000Z", updatedAt: "2026-12-06T00:00:00.000Z", ...over,
  });

  it("does not re-render the multi-project workspace on unchanged 304 or 200 polls, and re-renders when a row changes", async () => {
    const state: Record<string, { etag: string; rows: Array<Record<string, unknown>> }> = {
      "poll-alpha": { etag: 'W/"alpha-1"', rows: [mkMain(), mkTask("a1", "Alpha steady", { commits: 1 })] },
      "poll-beta": { etag: 'W/"beta-1"', rows: [mkMain(), mkTask("b1", "Beta steady")] },
    };
    let force200 = false;
    const seenIfNoneMatch: Record<string, string | null> = {};

    const chat = await mountMainWorkspace({
      initialStorage: { "meridian.taskSidebarGroupBy": "project" },
      projects: [
        { key: "poll-alpha", name: "Poll Alpha", folder: "C:/Projects/PollAlpha" },
        { key: "poll-beta", name: "Poll Beta", folder: "C:/Projects/PollBeta" },
      ],
      onSessionsRequest: (projKey, headers) => {
        const entry = state[projKey]!;
        const inm = headers.get("if-none-match");
        seenIfNoneMatch[projKey] = inm;
        if (!force200 && inm === entry.etag) {
          return new Response(null, { status: 304, headers: { ETag: entry.etag } });
        }
        // Clone rows on 200 so fresh object allocations still prove structural preservation.
        return Response.json(
          { sessions: entry.rows.map((row) => ({ ...row })) },
          { headers: { ETag: entry.etag } },
        );
      },
    });

    // Settle mount timers and the first 304 revalidation round, then measure steady-state idle polls.
    await act(async () => { await vi.advanceTimersByTimeAsync(4100); });
    expect(seenIfNoneMatch).toEqual({ "poll-alpha": 'W/"alpha-1"', "poll-beta": 'W/"beta-1"' });
    expect(chat.text()).toContain("Alpha steady");
    expect(chat.text()).toContain("Beta steady");
    const baselineRenders = chat.renders();

    // Subsequent idle 304 rounds across both projects: zero React commits in the workspace.
    await chat.tickPoll();
    await chat.tickPoll();
    expect(chat.renders()).toBe(baselineRenders);

    // An unchanged 200 round with fresh JSON objects also causes zero React commits.
    force200 = true;
    await chat.tickPoll();
    expect(chat.renders()).toBe(baselineRenders);

    // A real row change on one project updates the DOM within the next poll period.
    force200 = false;
    state["poll-beta"] = {
      etag: 'W/"beta-2"',
      rows: [mkMain(), mkTask("b1", "Beta updated", { commits: 2 })],
    };
    await chat.tickPoll();
    expect(chat.renders()).toBeGreaterThan(baselineRenders);
    expect(chat.text()).toContain("Beta updated");
  });

  it("checks a hidden idle tab once a minute while the ding is on so work started elsewhere still dings, and stops when the ding is off", async () => {
    dingForTests.reset();
    let now = 100_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const rows: Record<string, Array<Record<string, unknown>>> = {
      "ding-alpha": [mkMain(), mkTask("da", "Alpha idle")],
      "ding-beta": [mkMain(), mkTask("db", "Beta idle")],
    };
    let visibility: DocumentVisibilityState = "visible";

    try {
      const chat = await mountMainWorkspace({
        projects: [
          { key: "ding-alpha", name: "Ding Alpha", folder: "C:/Projects/DingAlpha" },
          { key: "ding-beta", name: "Ding Beta", folder: "C:/Projects/DingBeta" },
        ],
        onSessionsRequest: (projKey) => Response.json({ sessions: rows[projKey]!.map((r) => ({ ...r })) }),
      });

      let tonesPlayed = 0;
      (chat.window as unknown as { AudioContext: unknown }).AudioContext = class {
        state = "running";
        currentTime = 0;
        destination = {};
        resume = async () => {};
        createGain() {
          return {
            gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
            connect() {},
            disconnect() {},
          };
        }
        createOscillator() {
          return {
            type: "",
            frequency: { setValueAtTime() {} },
            connect() {},
            start() { tonesPlayed++; },
            stop() {},
          };
        }
      };
      // Unlock Web Audio with one gesture, then reset the counter.
      playDing({ fromGesture: true });
      expect(tonesPlayed).toBe(2);
      tonesPlayed = 0;

      Object.defineProperty(chat.document, "visibilityState", { configurable: true, get: () => visibility });
      const polledProjects = () => chat.requests
        .filter((r) => r.url.includes("/project-chat/sessions"))
        .map((r) => new URL(r.url, "http://localhost").searchParams.get("project"));

      chat.requests.length = 0;
      visibility = "hidden";
      chat.document.dispatchEvent(new Event("visibilitychange"));

      // Quiet for 56 s while hidden and idle (< HIDDEN_DING_HEARTBEAT_MS).
      for (let elapsed = 4_000; elapsed < HIDDEN_DING_HEARTBEAT_MS; elapsed += 4_000) {
        now += 4_000;
        await chat.tickPoll();
      }
      expect(polledProjects()).toEqual([]);

      // Work starts elsewhere on ding-beta while the tab is still hidden.
      rows["ding-beta"] = [mkMain(), mkTask("db", "Beta running", { running: true })];
      now += 4_000;
      await chat.tickPoll();
      // The 60 s heartbeat checks every project and spots ding-beta working.
      expect(polledProjects()).toEqual(["ding-alpha", "ding-beta"]);
      expect(tonesPlayed).toBe(0);

      // Next 4 s tick watches only ding-beta at the normal 4 s cadence, and dings when it lands in Needs you.
      chat.requests.length = 0;
      rows["ding-beta"] = [mkMain(), mkTask("db", "Beta finished", { running: false, commits: 2 })];
      now += 4_000;
      await chat.tickPoll();
      expect(polledProjects()).toEqual(["ding-beta"]);
      expect(tonesPlayed).toBe(2);

      // With the sound switched off, an idle hidden tab makes zero requests even past two full heartbeat intervals.
      setDingEnabled(false);
      chat.requests.length = 0;
      for (let i = 0; i < 30; i++) {
        now += 4_000;
        await chat.tickPoll();
      }
      expect(polledProjects()).toEqual([]);
    } finally {
      dingForTests.reset();
    }
  });

  it("dings at once in a hidden idle tab when list-changed arrives on the stream, and falls back to 4 s polling when no stream is open", async () => {
    dingForTests.reset();
    let now = 300_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const rows: Record<string, Array<Record<string, unknown>>> = {
      "stream-alpha": [mkMain(), mkTask("sa", "Alpha idle", { messageCount: 0, lastAssistantMessageId: null })],
      "stream-beta": [mkMain(), mkTask("sb", "Beta idle", { messageCount: 0, lastAssistantMessageId: null })],
    };
    let visibility: DocumentVisibilityState = "visible";

    try {
      const chat = await mountMainWorkspace({
        projects: [
          { key: "stream-alpha", name: "Stream Alpha", folder: "C:/Projects/StreamAlpha" },
          { key: "stream-beta", name: "Stream Beta", folder: "C:/Projects/StreamBeta" },
        ],
        onSessionsRequest: (projKey) => Response.json({ sessions: rows[projKey]!.map((r) => ({ ...r })) }),
      });

      let tonesPlayed = 0;
      (chat.window as unknown as { AudioContext: unknown }).AudioContext = class {
        state = "running";
        currentTime = 0;
        destination = {};
        resume = async () => {};
        createGain() {
          return {
            gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
            connect() {},
            disconnect() {},
          };
        }
        createOscillator() {
          return {
            type: "",
            frequency: { setValueAtTime() {} },
            connect() {},
            start() { tonesPlayed++; },
            stop() {},
          };
        }
      };
      playDing({ fromGesture: true });
      expect(tonesPlayed).toBe(2);
      tonesPlayed = 0;

      const flushReads = () => act(async () => {
        for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve));
        await vi.advanceTimersByTimeAsync(10);
      });
      const needsYouPill = () => chat.findAll(byClass("project-chat-filter-pill")).find((n) => n.textContent.startsWith("Needs you"))!;
      await flushReads();
      expect(needsYouPill().textContent).toBe("Needs you0");
      expect(chat.text()).toContain("Alpha idle");

      // Main workspace stream opted into list=1.
      const streamReq = chat.requests.find((r) => r.url.includes("/project-chat/stream"));
      expect(streamReq?.url).toContain("list=1");

      Object.defineProperty(chat.document, "visibilityState", { configurable: true, get: () => visibility });
      const polledProjects = () => chat.requests
        .filter((r) => r.url.includes("/project-chat/sessions"))
        .map((r) => new URL(r.url, "http://localhost").searchParams.get("project"));

      visibility = "hidden";
      chat.document.dispatchEvent(new Event("visibilitychange"));
      chat.requests.length = 0;

      // 2 s into hiding (long before the 4 s tick or 60 s heartbeat), work starts AND finishes in stream-beta
      // and the Bridge emits `{ type: "list-changed", project: "stream-beta" }`.
      now += 2_000;
      rows["stream-beta"] = [mkMain(), mkTask("sb", "Beta ready now", { commits: 2 })];
      await chat.emitMain({ type: "list-changed", project: "stream-beta" });
      await flushReads();

      // Only the hinted project is polled, Needs you updates to 1, and the Needs you ding fires immediately with zero timer delay.
      expect(polledProjects()).toEqual(["stream-beta"]);
      expect(needsYouPill().textContent).toBe("Needs you1");
      expect(tonesPlayed).toBe(2);

      // With the sound switched off, list-changed hints on a hidden tab are ignored (zero polls).
      setDingEnabled(false);
      chat.requests.length = 0;
      rows["stream-alpha"] = [mkMain(), mkTask("sa", "Alpha silent while off", { commits: 1 })];
      await chat.emitMain({ type: "list-changed", project: "stream-alpha" });
      await flushReads();
      expect(polledProjects()).toEqual([]);

      // When no Conversation stream is mounted (e.g. user opened New task and then hid the tab with sound on),
      // hidden polling falls back to the 4 s cadence so arrivals still ding within one 4 s period.
      setDingEnabled(true);
      visibility = "visible";
      await act(async () => { chat.document.dispatchEvent(new Event("visibilitychange")); });
      await flushReads();
      tonesPlayed = 0;
      await chat.click(chat.find(byLabel("New task"))!);

      visibility = "hidden";
      chat.document.dispatchEvent(new Event("visibilitychange"));
      chat.requests.length = 0;
      rows["stream-alpha"] = [mkMain(), mkTask("sa", "Alpha back to idle", { commits: 0, messageCount: 0, lastAssistantMessageId: null })];
      now += 4_000;
      await chat.tickPoll();
      await flushReads();
      expect(polledProjects()).toEqual(["stream-alpha", "stream-beta"]);

      chat.requests.length = 0;
      rows["stream-alpha"] = [mkMain(), mkTask("sa", "Alpha needs you on fallback", { commits: 3, messageCount: 2, lastAssistantMessageId: "m-fb" })];
      now += 4_000;
      await chat.tickPoll();
      await flushReads();
      expect(polledProjects()).toEqual(["stream-alpha", "stream-beta"]);
      expect(tonesPlayed).toBe(2);
    } finally {
      dingForTests.reset();
    }
  });

  it("retries a failed hidden heartbeat on the next tick or immediately when the network comes back online", async () => {
    dingForTests.reset();
    let now = 200_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const rows: Record<string, Array<Record<string, unknown>>> = {
      "retry-alpha": [mkMain(), mkTask("ra", "Alpha draft", { draft: true })],
      "retry-beta": [mkMain(), mkTask("rb", "Beta draft", { draft: true })],
    };
    let visibility: DocumentVisibilityState = "visible";
    let offline = false;

    try {
      const chat = await mountMainWorkspace({
        projects: [
          { key: "retry-alpha", name: "Retry Alpha", folder: "C:/Projects/RetryAlpha" },
          { key: "retry-beta", name: "Retry Beta", folder: "C:/Projects/RetryBeta" },
        ],
        onSessionsRequest: (projKey) => {
          if (offline) throw new TypeError("Failed to fetch");
          return Response.json({ sessions: rows[projKey]!.map((r) => ({ ...r })) });
        },
      });

      let tonesPlayed = 0;
      (chat.window as unknown as { AudioContext: unknown }).AudioContext = class {
        state = "running";
        currentTime = 0;
        destination = {};
        resume = async () => {};
        createGain() {
          return {
            gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
            connect() {},
            disconnect() {},
          };
        }
        createOscillator() {
          return {
            type: "",
            frequency: { setValueAtTime() {} },
            connect() {},
            start() { tonesPlayed++; },
            stop() {},
          };
        }
      };
      playDing({ fromGesture: true });
      expect(tonesPlayed).toBe(2);
      tonesPlayed = 0;

      Object.defineProperty(chat.document, "visibilityState", { configurable: true, get: () => visibility });
      const polledProjects = () => chat.requests
        .filter((r) => r.url.includes("/project-chat/sessions"))
        .map((r) => new URL(r.url, "http://localhost").searchParams.get("project"));

      const flushReads = () => act(async () => {
        for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve));
        await vi.advanceTimersByTimeAsync(10);
      });
      // Let the opening visible full poll finish so baselines and lastFullPollAtRef are recorded.
      await flushReads();

      visibility = "hidden";
      chat.document.dispatchEvent(new Event("visibilitychange"));
      chat.requests.length = 0;

      // Advance to the 60 s heartbeat while the Bridge/network is unreachable: both requests fail.
      offline = true;
      for (let elapsed = 4_000; elapsed <= HIDDEN_DING_HEARTBEAT_MS; elapsed += 4_000) {
        now += 4_000;
        await chat.tickPoll();
      }
      expect(polledProjects()).toEqual(["retry-alpha", "retry-beta"]);

      // Because no project answered, the heartbeat stays due and retries on the very next 4 s tick (not 60 s later).
      chat.requests.length = 0;
      offline = false;
      now += 4_000;
      await chat.tickPoll();
      await flushReads();
      expect(polledProjects()).toEqual(["retry-alpha", "retry-beta"]);

      // Once that full round succeeds, the hidden tab goes back to sleep for the next 56 s.
      chat.requests.length = 0;
      for (let elapsed = 4_000; elapsed < HIDDEN_DING_HEARTBEAT_MS; elapsed += 4_000) {
        now += 4_000;
        await chat.tickPoll();
      }
      expect(polledProjects()).toEqual([]);

      // Next 60 s heartbeat also hits an outage; meanwhile work started elsewhere reaches Needs you.
      offline = true;
      rows["retry-alpha"] = [mkMain(), mkTask("ra", "Alpha needs you", { commits: 2 })];
      now += 4_000;
      await chat.tickPoll();
      expect(polledProjects()).toEqual(["retry-alpha", "retry-beta"]);
      expect(tonesPlayed).toBe(0);

      // Network returns 1 s later: online immediately retries the due heartbeat and plays the ding without waiting.
      chat.requests.length = 0;
      offline = false;
      now += 1_000;
      await act(async () => {
        chat.window.dispatchEvent(new Event("online"));
      });
      await flushReads();
      expect(polledProjects()).toEqual(["retry-alpha", "retry-beta"]);
      expect(chat.text()).toContain("Alpha needs you");
      expect(tonesPlayed).toBe(2);

      // Stamped after the online recovery succeeded, so subsequent hidden ticks are quiet again.
      chat.requests.length = 0;
      now += 4_000;
      await chat.tickPoll();
      expect(polledProjects()).toEqual([]);
    } finally {
      dingForTests.reset();
    }
  });

  it("updates a visible tab within one poll period, and catches up rows, Needs you counts, and Project Chat attention immediately on return from hidden", async () => {
    dingForTests.reset();
    setDingEnabled(false);
    let visibility: DocumentVisibilityState = "visible";
    const state: Record<string, { etag: string; rows: Array<Record<string, unknown>> }> = {
      "vis-alpha": {
        etag: 'W/"va-1"',
        rows: [
          mkMain(),
          { ...mkMain(), id: "chat-bg", title: "Chat 2", messageCount: 1, lastAssistantMessageId: "m1" },
          mkTask("va-t1", "Alpha draft", { draft: true }),
        ],
      },
      "vis-beta": {
        etag: 'W/"vb-1"',
        rows: [mkMain(), mkTask("vb-t1", "Beta draft", { draft: true })],
      },
    };

    try {
      const chat = await mountMainWorkspace({
        initialStorage: { "meridian.taskSidebarGroupBy": "status" },
        projects: [
          { key: "vis-alpha", name: "Vis Alpha", folder: "C:/Projects/VisAlpha" },
          { key: "vis-beta", name: "Vis Beta", folder: "C:/Projects/VisBeta" },
        ],
        onSessionsRequest: (projKey, headers) => {
          const entry = state[projKey]!;
          if (headers.get("if-none-match") === entry.etag) {
            return new Response(null, { status: 304, headers: { ETag: entry.etag } });
          }
          return Response.json({ sessions: entry.rows.map((r) => ({ ...r })) }, { headers: { ETag: entry.etag } });
        },
      });
      const flushReads = () => act(async () => {
        for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve));
        await vi.advanceTimersByTimeAsync(10);
      });
      await flushReads();
      Object.defineProperty(chat.document, "visibilityState", { configurable: true, get: () => visibility });
      const needsYouPill = () => chat.findAll(byClass("project-chat-filter-pill")).find((n) => n.textContent.startsWith("Needs you"))!;
      expect(needsYouPill().textContent).toBe("Needs you0");

      // (e.1) Visible tab: a change on the Bridge appears within one 4 s poll period.
      state["vis-beta"] = {
        etag: 'W/"vb-2"',
        rows: [mkMain(), mkTask("vb-t1", "Beta ready for review", { commits: 1 })],
      };
      await chat.tickPoll();
      await flushReads();
      expect(chat.text()).toContain("Beta ready for review");
      expect(needsYouPill().textContent).toBe("Needs you1");

      // (a) + (e.2) Hidden tab with sound off makes zero requests across 20 s, then catches up at once (0 ms timer wait)
      // on visibilitychange back to visible — updating task rows, Needs you counts, and Project Chat unread attention.
      visibility = "hidden";
      chat.document.dispatchEvent(new Event("visibilitychange"));
      chat.requests.length = 0;
      state["vis-alpha"] = {
        etag: 'W/"va-2"',
        rows: [
          mkMain(),
          { ...mkMain(), id: "chat-bg", title: "Chat 2", messageCount: 3, lastAssistantMessageId: "m3", needsAttention: true },
          mkTask("va-t1", "Alpha ready on return", { commits: 2 }),
        ],
      };
      for (let i = 0; i < 5; i++) await chat.tickPoll();
      expect(chat.requests.filter((r) => r.url.includes("/project-chat/sessions"))).toHaveLength(0);

      visibility = "visible";
      await act(async () => {
        chat.document.dispatchEvent(new Event("visibilitychange"));
      });
      await flushReads();
      expect(chat.text()).toContain("Alpha ready on return");
      expect(needsYouPill().textContent).toBe("Needs you2");
      expect(chat.find(byLabel("1 Project Chat tab needs your attention"))).toBeDefined();
    } finally {
      dingForTests.reset();
    }
  });

  it("recovers from a dropped connection mid-poll on the next tick with no retry storm and held 304 validators intact", async () => {
    let dropConnection = false;
    const seenIfNoneMatch: Array<string | null> = [];
    const state: Record<string, { etag: string; rows: Array<Record<string, unknown>> }> = {
      "drop-alpha": { etag: 'W/"da-1"', rows: [mkMain(), mkTask("da1", "Alpha kept", { commits: 1 })] },
      "drop-beta": { etag: 'W/"db-1"', rows: [mkMain(), mkTask("db1", "Beta kept", { commits: 1 })] },
    };

    const chat = await mountMainWorkspace({
      projects: [
        { key: "drop-alpha", name: "Drop Alpha", folder: "C:/Projects/DropAlpha" },
        { key: "drop-beta", name: "Drop Beta", folder: "C:/Projects/DropBeta" },
      ],
      onSessionsRequest: (projKey, headers) => {
        if (dropConnection) throw new TypeError("Failed to fetch");
        const inm = headers.get("if-none-match");
        seenIfNoneMatch.push(inm);
        const entry = state[projKey]!;
        if (inm === entry.etag) return new Response(null, { status: 304, headers: { ETag: entry.etag } });
        return Response.json({ sessions: entry.rows.map((r) => ({ ...r })) }, { headers: { ETag: entry.etag } });
      },
    });
    const flushReads = () => act(async () => {
      await new Promise((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(10);
    });
    await flushReads();
    expect(chat.text()).toContain("Alpha kept");
    expect(chat.text()).toContain("Beta kept");

    // Drop the connection on the next poll round.
    chat.requests.length = 0;
    dropConnection = true;
    await chat.tickPoll();
    const sessionCalls = () => chat.requests.filter((r) => r.url.includes("/project-chat/sessions"));
    expect(sessionCalls()).toHaveLength(2);
    // Existing rows stay intact and zero retry storm occurs across the remaining 3.9 s before the next period.
    await act(async () => { await vi.advanceTimersByTimeAsync(3900); });
    expect(sessionCalls()).toHaveLength(2);
    expect(chat.text()).toContain("Alpha kept");
    expect(chat.text()).toContain("Beta kept");

    // Connection returns: the very next scheduled tick (100 ms later) sends If-None-Match and recovers cleanly via 304.
    chat.requests.length = 0;
    seenIfNoneMatch.length = 0;
    dropConnection = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    await flushReads();
    expect(sessionCalls()).toHaveLength(2);
    expect(seenIfNoneMatch).toEqual(['W/"da-1"', 'W/"db-1"']);
    expect(chat.text()).toContain("Alpha kept");
  });
});

it("wires Mark done and Close task on the Details card to the same sidebar handlers for a 0-commit replied task", async () => {
  const releaseTask = {
    id: "t-release", title: "Publish v0.5.0 release", model: "codex:gpt", provider: "codex", kind: "task",
    branch: "task/publish-v0-5-0", folder: "C:/Tasks/project-a/t-release",
    running: false, commits: 0, pr: null, landed: false, done: false,
    messageCount: 2, lastAssistantMessageId: "a-2",
    createdAt: "2026-12-08T10:00:00.000Z", updatedAt: "2026-12-08T10:05:00.000Z", lastTurnAt: "2026-12-08T10:05:00.000Z",
  };
  const chat = await mountMainWorkspace({
    initialStorage: {
      "meridian.selectedTask": JSON.stringify({ projectKey: "project-a", sessionId: "t-release" }),
      "meridian.taskDetailsOpen": "1",
    },
    projects: [{ key: "project-a", name: "Alpha", folder: "C:/Projects/Alpha" }],
    tasks: [releaseTask],
    status: {
      project: { key: "project-a", folder: "C:/Projects/Alpha", branch: "main", uncommitted: [], uncommittedCount: 0, leftBehind: [] },
      task: {
        id: "t-release", title: "Publish v0.5.0 release", branch: "task/publish-v0-5-0",
        folder: "C:/Tasks/project-a/t-release", landed: false, pr: null, headSha: "abcdef1234567890",
        commits: [], changedFiles: [], uncommitted: [], behindCount: 0,
      },
    },
    reviewSnapshot: {
      latest: null, history: [], suggestedModel: "codex:gpt", authorModel: "codex:gpt",
      headSha: "abcdef1234567890", uiFilesTouched: false, stale: false,
    },
  });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });

  const card = () => chat.find((node) => node.attributes.get("data-testid") === "task-answer");
  const choice = (step: string) => chat.find((node) => node.attributes.get("data-testid") === "task-answer-alt" && node.attributes.get("data-step") === step);

  expect(card()?.attributes.get("data-needs-you")).toBe("false");
  expect(card()?.textContent).toContain("Finished without committing code changes.");
  expect(card()?.textContent).toContain("Mark it done or close it if the task is complete, or reply to continue.");
  expect(choice("mark_done")?.textContent).toBe("Mark done");
  expect(choice("close_task")?.textContent).toBe("Close task");

  // Click Mark done: calls the same /project-chat/session/done endpoint and hides Mark done once marked done.
  await chat.click(choice("mark_done")!);
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(chat.requests.filter((r) => r.url.endsWith("/project-chat/session/done")).map((r) => r.body))
    .toEqual([{ project: "project-a", session: "t-release", done: true }]);
  expect(choice("mark_done")).toBeUndefined();
  expect(choice("close_task")?.textContent).toBe("Close task");

  // Click Close task: opens the standard confirmation dialog, and confirming calls /project-chat/session/close.
  await chat.click(choice("close_task")!);
  await act(async () => { await Promise.resolve(); });
  const confirmDialog = chat.find((node) => node.attributes.get("role") === "alertdialog");
  expect(confirmDialog?.textContent).toContain("Close “Publish v0.5.0 release”?");
  expect(confirmDialog?.textContent).toContain("Its copy of the project and its branch are deleted.");
  const confirmBtn = confirmDialog!.find((node) => node.nodeName === "BUTTON" && node.textContent === "Close task")!;
  await chat.click(confirmBtn);
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(chat.requests.filter((r) => r.url.endsWith("/project-chat/session/close")).map((r) => r.body))
    .toEqual([{ project: "project-a", session: "t-release" }]);
});

describe("the answer card's button for a step in the conversation", () => {
  const looseTask = (extra: object = {}) => ({
    id: "task-loose", title: "Loose edits", model: "codex:gpt", provider: "codex", kind: "task",
    branch: "task/l", folder: "C:/Tasks/project-a/l", running: false, commits: 1, pr: null, landed: false, hasUncommitted: true,
    createdAt: "2026-12-06T00:00:00.000Z", updatedAt: "2026-12-06T00:01:00.000Z", ...extra,
  });
  const byTestId = (id: string) => (node: TestNode) => node.attributes.get("data-testid") === id;
  async function openTask(extra: object = {}, uncommitted: string[] = [" M app.ts"], onSendRequest?: (body: unknown) => Promise<Response> | Response) {
    const task = looseTask(extra);
    drafts.delete(`project-a\u0000${task.id}`);
    const chat = await mountMainWorkspace({
      tasks: [task],
      reviewSnapshot: { latest: null, history: [], suggestedModel: null, authorModel: "codex:gpt", headSha: "abc1234", uiFilesTouched: false, stale: false, lane: "standard", suggestedLane: "standard" },
      status: {
        project: { key: "project-a", folder: "C:/Projects/A", branch: "main", uncommitted: [], uncommittedCount: 0, leftBehind: [] },
        task: { id: task.id, title: task.title, branch: task.branch, folder: task.folder, landed: false, pr: null, headSha: "abc1234", behindCount: 0,
          commits: [{ sha: "abc1234", subject: "Start" }], changedFiles: [], uncommitted },
      },
      ...(onSendRequest ? { onSendRequest } : {}),
    });
    await chat.click(chat.find((node) => node.attributes.get("class") === "project-chat-session" && node.textContent.includes(task.title))!);
    await chat.click(chat.find(byLabel("Show task details"))!);
    const connect = () => chat.emitTask({ ...snapshot, turnId: null, permission: null, messages: [], models: [{ id: "codex:gpt", label: "Codex · GPT" }], model: "codex:gpt" });
    const sends = () => chat.requests.filter((request) => request.url.endsWith("/project-chat/send"));
    const card = () => chat.find(byTestId("task-answer"))!;
    const primary = () => chat.find(byTestId("task-answer-primary"));
    // The message box as it is drawn, whose text is what the person has typed.
    const box = () => chat.find((node) => node.nodeName === "TEXTAREA" && node.attributes.get("aria-label") === "Message")!;
    const typed = () => (box() as unknown as { value?: string }).value ?? "";
    return { chat, connect, sends, card, primary, box, typed };
  }

  it("sends the message once through the conversation's own send, and leaves the draft as it is typed", async () => {
    let answer!: (response: Response) => void;
    const { chat, connect, sends, card, primary, box, typed } = await openTask({}, undefined, () => new Promise<Response>((resolve) => { answer = resolve; }));
    await connect();
    await chat.fire(box(), "onChange", { target: { value: "Half a thought about the" } });
    expect(primary()!.textContent).toBe("Ask the task to finish");
    const button = primary()!;
    // Twice in a row, on the button as it was drawn before the first press.
    const click = Object.keys(button).find((name) => name.startsWith("__reactProps$"))!;
    const pressIt = (button as unknown as Record<string, { onClick: () => void }>)[click]!.onClick;
    await act(async () => { pressIt(); pressIt(); });
    expect(sends().map((request) => request.body)).toEqual([{ project: "project-a", session: "task-loose", text: ASK_TO_FINISH.message, attachments: [] }]);
    expect(card().textContent).toContain("Asking the task to finish…");
    await act(async () => { answer(Response.json({ ok: true })); });
    await chat.emitTask({ type: "message", mode: "replace", message: { id: "u1", role: "user", text: ASK_TO_FINISH.message } });
    await chat.emitTask({ type: "turn", state: "running", turnId: "turn-1" });
    expect(chat.find((node) => node.attributes.get("data-role") === "user")!.textContent).toContain(ASK_TO_FINISH.message);
    expect(typed()).toBe("Half a thought about the");
    expect(drafts.get("project-a\u0000task-loose")).toBe("Half a thought about the");
    expect(sends()).toHaveLength(1);
  });

  it("says why nothing was sent: not connected, a task already working, and the Bridge's own refusal", async () => {
    const { chat, connect, sends, card, primary, box, typed } = await openTask({}, undefined, () => Response.json({ error: "This task is closing." }, { status: 409 }));
    await chat.click(primary()!);
    expect(card().textContent).toContain("The conversation is not connected right now, so nothing was sent.");
    expect(sends()).toHaveLength(0);

    await connect();
    await chat.fire(box(), "onChange", { target: { value: "My own words" } });
    await chat.click(primary()!);
    expect(sends()).toHaveLength(1);
    expect(card().textContent).toContain("This task is closing.");
    expect(primary()!.textContent).toBe("Ask the task to finish");
    // The refused message is not put into the box, over what is there or otherwise.
    expect(typed()).toBe("My own words");

    // A turn the list has not shown yet: the message is not added to it.
    await chat.emitTask({ type: "turn", state: "running", turnId: "turn-9" });
    await chat.click(primary()!);
    expect(card().textContent).toContain("The task is already working. Nothing was sent.");
    expect(sends()).toHaveLength(1);
  });

  it("moves the focus into the message box for a real question, and marks the box", async () => {
    const { chat, connect, sends, primary, box, typed } = await openTask({ hasUncommitted: false, waitingFor: "Which carrier's rates?" }, []);
    await connect();
    const workspace = chat.find((node) => (node.attributes.get("class") ?? "").split(" ").includes("project-chat-workspace"))!;
    const cardNode = chat.find(byClass("project-chat-composer-card"))!;
    Object.assign(workspace, { querySelector: (selector: string) => selector.includes("composer-card") ? cardNode : null });
    Object.assign(cardNode, { querySelector: (selector: string) => selector === "textarea" ? box() : null });
    expect(primary()!.textContent).toBe("Reply");
    await chat.click(primary()!);
    expect((chat.document as { activeElement?: TestNode }).activeElement).toBe(box());
    expect(cardNode.attributes.get(CHAT_TARGET_MARK)).toBe("true");
    expect(typed()).toBe("");
    expect(sends()).toHaveLength(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(cardNode.attributes.get(CHAT_TARGET_MARK)).toBeUndefined();
  });

  it("shows Retry step only once when Details is closed on a desktop and the failed step inspector is open", async () => {
    const plan = {
      state: "failed" as const,
      currentStepIndex: 1,
      steps: [
        { id: "s1", title: "First step", prompt: "Do 1", status: "done" as const, commitSha: "abc1234" },
        { id: "s2", title: "Second step", prompt: "Do 2", status: "failed" as const, error: "Step failed" },
      ],
    };
    const task = looseTask({ id: "task-plan-closed", title: "Grouped plan", hasUncommitted: false, plan });
    const chat = await mountMainWorkspace({
      tasks: [task],
      reviewSnapshot: { latest: null, history: [], suggestedModel: null, authorModel: "codex:gpt", headSha: "abc1234", uiFilesTouched: false, stale: false, lane: "standard", suggestedLane: "standard" },
      status: {
        project: { key: "project-a", folder: "C:/Projects/A", branch: "main", uncommitted: [], uncommittedCount: 0, leftBehind: [] },
        task: { id: task.id, title: task.title, branch: task.branch, folder: task.folder, landed: false, pr: null, headSha: "abc1234", behindCount: 0,
          commits: [{ sha: "abc1234", subject: "Step 1" }], changedFiles: [], uncommitted: [] },
      },
    });
    await chat.click(chat.find((node) => node.attributes.get("class") === "project-chat-session" && node.textContent.includes(task.title))!);
    // Details stays closed on desktop; open the failed step in the inspector.
    expect(chat.find(byTestId("task-answer"))).toBeUndefined();
    const stepsList = chat.find(byTestId("plan-progress-steps"))!;
    const stepButton = stepsList.find((node) => node.nodeName === "BUTTON" && node.textContent.includes("Second step"))!;
    await chat.click(stepButton);
    await act(async () => { await Promise.resolve(); });
    expect(chat.find(byTestId("plan-step-inspector"))).toBeDefined();
    const visibleRetry = chat.findAll((node) =>
      node.nodeName === "BUTTON"
      && node.textContent.trim() === "Retry step"
      && !node.attributes.has("hidden"),
    );
    expect(visibleRetry.length).toBe(1);
  });
});
