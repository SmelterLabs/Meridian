import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectChatMessage } from "../../../../shared/contracts/project-chat";
import { AppContextMenu } from "../components/AppContextMenu";
import { isContextMenuDivider, type ContextMenuAction, type ContextMenuItem } from "../components/ContextMenu";
import { readContextTarget } from "../components/contextTarget";
import { TITLEBAR_CLASS, titlebarMenuActions } from "../Titlebar";
import { closeSettings, getSettingsState } from "../settings/settingsStore";
import { readSessionTarget, sessionMenuItems, useSessionContextMenu, type SessionMenuActions } from "./sessionMenus";
import { MessageRow } from "./TranscriptView";
import { TestDocument, TestNode, findAll, findOptional, installTestDom } from "./testDom";

/* The session window's right-click menu and the app-wide answer behind it: first the item lists for each kind
   of target, then mounted surfaces (a conversation with real message rows, a title bar, a bare panel), where a
   right-click either opens the themed menu, is left to the browser, or is suppressed. */

const actionsOf = (items: ContextMenuItem[]) => items.filter((item): item is ContextMenuAction => !isContextMenuDivider(item));
const labels = (items: ContextMenuItem[]) => actionsOf(items).map((item) => item.label);
/** The list with `|` where a divider is. */
const shape = (items: ContextMenuItem[]) => items.map((item) => (isContextMenuDivider(item) ? "|" : item.label));
const pick = (items: ContextMenuItem[], label: string) => {
  const found = actionsOf(items).find((item) => item.label === label);
  if (!found) throw new Error(`no item ${label}`);
  return found;
};

/* ---------- Item lists ---------- */

describe("session menu items", () => {
  const doc = new TestDocument();
  function el(tag: string, attrs: Record<string, string> = {}, ...children: Array<TestNode | string>): TestNode {
    const node = doc.createElement(tag);
    for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
    for (const child of children) node.appendChild(typeof child === "string" ? doc.createTextNode(child) : child);
    return node;
  }

  let copy: ReturnType<typeof vi.fn<(text: string) => void>>;
  let general: SessionMenuActions;
  const messages: Record<string, string> = { "m-1": "Run it:\n\n```sh\npnpm gate\n```\n", "m-2": "" };

  beforeEach(() => {
    copy = vi.fn();
    general = {
      copy,
      messageText: (id) => messages[id] ?? null,
      onQuickTask: vi.fn(),
      onToggleDetails: vi.fn(),
      detailsOpen: false,
    };
  });

  /** A conversation: a message holding prose, a link and a code block, beside a tool output and bare canvas. */
  function conversation() {
    const code = el("code", { class: "language-sh" }, "pnpm gate\n");
    const lang = el("span", { class: "project-chat-codeblock-lang" }, "sh");
    const block = el("div", { class: "project-chat-codeblock" },
      el("div", { class: "project-chat-codeblock-bar" }, lang, el("button", {}, "Copy")),
      el("pre", {}, code));
    const link = el("a", { href: "https://example.com/docs" }, "the docs");
    const prose = el("p", {}, "Run it, then read ", link);
    const message = el("article", { class: "project-chat-message", "data-message-id": "m-1" }, prose, block);
    const empty = el("article", { class: "project-chat-message", "data-message-id": "m-2" }, el("p", {}, ""));
    const unknown = el("article", { class: "project-chat-message", "data-message-id": "gone" }, el("p", {}, "x"));
    const outputLine = el("span", {}, "ok\n");
    const tool = el("div", { class: "project-chat-tool-output" },
      el("div", { class: "project-chat-tool-output-bar" }, el("span", {}, "Bash")),
      el("pre", {}, el("span", {}, "line one\n"), outputLine));
    const canvas = el("div", { class: "project-chat-transcript" }, message, empty, unknown, tool);
    return { canvas, message, prose, link, block, code, lang, tool, outputLine, empty, unknown };
  }

  const items = (node: TestNode, selection = "", over: Partial<SessionMenuActions> = {}) =>
    sessionMenuItems(readContextTarget(node, selection), { ...general, ...over });

  it("offers only the general items on the plain canvas", () => {
    const { canvas } = conversation();
    const list = items(canvas);
    expect(shape(list)).toEqual(["Quick Task", "Show Details panel"]);
    expect(pick(list, "Quick Task").shortcut).toBe("Ctrl+Q");
    pick(list, "Quick Task").onSelect();
    expect(general.onQuickTask).toHaveBeenCalledTimes(1);
    pick(list, "Show Details panel").onSelect();
    expect(general.onToggleDetails).toHaveBeenCalledTimes(1);
    expect(copy).not.toHaveBeenCalled();
  });

  it("names the Details item after what it will do", () => {
    const { canvas } = conversation();
    expect(labels(items(canvas, "", { detailsOpen: true }))).toEqual(["Quick Task", "Hide Details panel"]);
  });

  it("puts Copy selection first and copies exactly the highlighted text", () => {
    const { canvas } = conversation();
    const highlighted = "  two lines\n\tof highlighted text ";
    const list = items(canvas, highlighted);
    expect(shape(list)).toEqual(["Copy selection", "|", "Quick Task", "Show Details panel"]);
    pick(list, "Copy selection").onSelect();
    expect(copy.mock.calls).toEqual([[highlighted]]);
  });

  it("has no Copy selection when nothing, or only whitespace, is highlighted", () => {
    const { canvas } = conversation();
    expect(labels(items(canvas, ""))).not.toContain("Copy selection");
    expect(labels(items(canvas, " \n "))).not.toContain("Copy selection");
  });

  it("offers Copy message on a message, and copies the message's own text", () => {
    const { prose } = conversation();
    const list = items(prose);
    expect(shape(list)).toEqual(["Copy message", "|", "Quick Task", "Show Details panel"]);
    pick(list, "Copy message").onSelect();
    expect(copy.mock.calls).toEqual([[messages["m-1"]]]);
  });

  it("offers Copy code block on a code block and copies the code without fence or language label", () => {
    const { code, lang } = conversation();
    for (const node of [code, lang]) {
      copy.mockClear();
      const list = items(node);
      expect(shape(list)).toEqual(["Copy code block", "Copy message", "|", "Quick Task", "Show Details panel"]);
      pick(list, "Copy code block").onSelect();
      expect(copy.mock.calls).toEqual([["pnpm gate"]]);
    }
  });

  it("orders selection, then code block, then message, above the general items", () => {
    const { code } = conversation();
    expect(shape(items(code, "gate"))).toEqual([
      "Copy selection", "Copy code block", "Copy message", "|", "Quick Task", "Show Details panel",
    ]);
  });

  it("offers Copy link address on a link", () => {
    const { link } = conversation();
    const list = items(link);
    expect(shape(list)).toEqual(["Copy link address", "Copy message", "|", "Quick Task", "Show Details panel"]);
    pick(list, "Copy link address").onSelect();
    expect(copy.mock.calls).toEqual([["https://example.com/docs"]]);
  });

  it("offers Copy tool output on a tool call's output", () => {
    const { outputLine } = conversation();
    const list = items(outputLine);
    expect(shape(list)).toEqual(["Copy tool output", "|", "Quick Task", "Show Details panel"]);
    pick(list, "Copy tool output").onSelect();
    expect(copy.mock.calls).toEqual([["line one\nok"]]);
  });

  it("has no Copy message for a message with no text, one that is unknown, or with no lookup", () => {
    const { empty, unknown, prose } = conversation();
    expect(labels(items(empty))).toEqual(["Quick Task", "Show Details panel"]);
    expect(labels(items(unknown))).toEqual(["Quick Task", "Show Details panel"]);
    expect(labels(items(prose, "", { messageText: undefined }))).toEqual(["Quick Task", "Show Details panel"]);
  });

  it("leaves out a general item whose action is unavailable", () => {
    const { canvas, prose } = conversation();
    expect(labels(items(canvas, "", { onQuickTask: undefined }))).toEqual(["Show Details panel"]);
    expect(labels(items(canvas, "", { onToggleDetails: undefined }))).toEqual(["Quick Task"]);
    expect(items(canvas, "", { onQuickTask: undefined, onToggleDetails: undefined })).toEqual([]);
    // No divider is left behind when only one section has items.
    expect(shape(items(prose, "", { onQuickTask: undefined, onToggleDetails: undefined }))).toEqual(["Copy message"]);
  });

  it("puts a Project Chat's Clear chat last, after its own divider, disabled while a turn runs", () => {
    const { canvas, prose } = conversation();
    const onClearChat = vi.fn();
    const idle = items(canvas, "", { onClearChat });
    expect(shape(idle)).toEqual(["Quick Task", "Show Details panel", "|", "Clear chat…"]);
    expect(pick(idle, "Clear chat…").disabled).toBe(false);
    pick(idle, "Clear chat…").onSelect();
    expect(onClearChat).toHaveBeenCalledTimes(1);
    expect(pick(idle, "Clear chat…").shortcut).toBeUndefined();
    const busy = pick(items(canvas, "", { onClearChat, clearChatDisabled: true, clearChatWhen: "after this reply" }), "Clear chat…");
    expect(busy.disabled).toBe(true);
    // When it comes back is said on the item itself, in view.
    expect(busy.shortcut).toBe("after this reply");
    // On a message it still comes last; where there is no such button (a task) there is no item.
    expect(shape(items(prose, "", { onClearChat })).at(-1)).toBe("Clear chat…");
    expect(labels(items(canvas))).not.toContain("Clear chat…");
    // Under a dialog the page is inert, this item included.
    const text = el("p", {}, "Close this task?");
    el("div", { role: "dialog", "aria-modal": "true" }, text);
    expect(items(text, "", { onClearChat })).toEqual([]);
  });

  it("offers only the copy items inside a dialog", () => {
    const text = el("p", {}, "Close this task?");
    el("div", { role: "dialog", "aria-modal": "true" }, text);
    expect(items(text)).toEqual([]);
    expect(shape(items(text, "this task"))).toEqual(["Copy selection"]);
  });

  it("reads what the right-click landed on", () => {
    const { code, prose, canvas } = conversation();
    expect(readSessionTarget(readContextTarget(code))).toEqual({ codeBlock: "pnpm gate", toolOutput: null, messageId: "m-1" });
    expect(readSessionTarget(readContextTarget(prose))).toEqual({ codeBlock: null, toolOutput: null, messageId: "m-1" });
    expect(readSessionTarget(readContextTarget(canvas))).toEqual({ codeBlock: null, toolOutput: null, messageId: null });
    expect(readSessionTarget(readContextTarget(null))).toEqual({ codeBlock: null, toolOutput: null, messageId: null });
  });

  it("knows a text field from a control that holds no text", () => {
    const editable = (node: TestNode) => readContextTarget(node).editable;
    expect(editable(el("textarea"))).toBe(true);
    expect(editable(el("input"))).toBe(true);
    expect(editable(el("input", { type: "search" }))).toBe(true);
    expect(editable(el("input", { type: "checkbox" }))).toBe(false);
    expect(editable(el("input", { type: "range" }))).toBe(false);
    expect(editable(el("select"))).toBe(false);
    expect(editable(el("button"))).toBe(false);
    const inner = el("span", {}, "text");
    el("div", { contenteditable: "true" }, inner);
    expect(editable(inner)).toBe(true);
    const fixed = el("span", {}, "text");
    el("div", { contenteditable: "false" }, fixed);
    expect(editable(fixed)).toBe(false);
  });
});

/* ---------- Mounted ---------- */

describe("right-click in the app", () => {
  let root: Root | null = null;
  let doc: TestDocument;
  let win: { getSelection?: () => { toString(): string } };
  let written: string[];
  let onQuickTask: ReturnType<typeof vi.fn<() => void>>;
  let onToggleDetails: ReturnType<typeof vi.fn<() => void>>;
  let onToggleTerminals: ReturnType<typeof vi.fn<() => void>>;

  const assistant: ProjectChatMessage = {
    id: "a-1",
    role: "assistant",
    text: "Run the gate, then read [the docs](https://example.com/docs).\n\n```sh\npnpm gate\npnpm build\n```\n",
  } as ProjectChatMessage;
  const user: ProjectChatMessage = { id: "u-1", role: "user", text: "What do I run?" } as ProjectChatMessage;
  const transcript = [user, assistant];

  function Tasks({ quickTask = true }: { quickTask?: boolean }) {
    const menu = useSessionContextMenu({
      onQuickTask: quickTask ? onQuickTask : undefined,
      onToggleDetails,
      detailsOpen: true,
    });
    const messageText = (id: string) => transcript.find((message) => message.id === id)?.text ?? null;
    return (
      <div className="project-chat-workspace" onContextMenu={menu.onContextMenu}>
        <div className="project-chat-shell" onContextMenu={(event) => menu.onContextMenu(event, messageText)}>
          <div className="project-chat-transcript">
            {transcript.map((message) => (
              <MessageRow
                key={message.id}
                message={message}
                provider="Claude"
                showProvider
                streaming={null}
                reducedMotion
                scrollToTail={() => {}}
                openImage={() => {}}
              />
            ))}
          </div>
          <textarea className="composer" />
        </div>
        <aside className="project-chat-details">
          <input type="text" className="filter" />
          <input type="checkbox" className="toggle" />
          <div className="rename" contentEditable suppressContentEditableWarning>Name</div>
          <span className="rail-text">Pull request</span>
        </aside>
        {menu.element}
      </div>
    );
  }

  function App({ quickTask }: { quickTask?: boolean }) {
    return (
      <div>
        <div className={TITLEBAR_CLASS}><span className="brand">MERIDIAN</span></div>
        <AppContextMenu
          surfaces={[{
            className: TITLEBAR_CLASS,
            label: "Title bar actions",
            actions: () => titlebarMenuActions({ terminalsOpen: false, onToggleTerminals }),
          }]}
        />
        <Tasks quickTask={quickTask} />
        <section className="settings">
          <p className="settings-text">Appearance <a className="settings-link" href="https://example.com/help">Help</a></p>
          <input type="text" className="settings-field" />
        </section>
        <div className="xterm"><span className="xterm-cell">$</span></div>
        <div className="dv-tabs-and-actions-container"><div className="dv-tab">shell</div></div>
      </div>
    );
  }

  function mount(props: { quickTask?: boolean } = {}) {
    const mounted = installTestDom(new Map());
    doc = mounted.doc;
    win = window as unknown as typeof win;
    written = [];
    vi.stubGlobal("navigator", { clipboard: { writeText: (text: string) => { written.push(text); return Promise.resolve(); } } });
    root = createRoot(mounted.container as unknown as HTMLElement);
    act(() => root!.render(<App {...props} />));
    // What a browser reports for an editable element; the test DOM does not derive it from the attribute.
    (one("rename") as unknown as { isContentEditable: boolean }).isContentEditable = true;
    // The test DOM has no selector engine; a terminal is recognised through `closest`, as in a browser.
    const cell = one("xterm-cell");
    (cell as unknown as { closest: (selector: string) => unknown }).closest = (selector) =>
      (selector === ".xterm" ? cell.parentNode : null);
  }

  beforeEach(() => {
    onQuickTask = vi.fn();
    onToggleDetails = vi.fn();
    onToggleTerminals = vi.fn();
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    closeSettings();
    vi.unstubAllGlobals();
  });

  function fire(node: EventTarget, type: string, props: Record<string, unknown> = {}): Event {
    const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), props);
    act(() => { node.dispatchEvent(event); });
    return event;
  }
  const rightClick = (node: TestNode, props: Record<string, unknown> = {}) => {
    fire(node, "pointerdown", { button: 2 });
    return fire(node, "contextmenu", { clientX: 40, clientY: 60, button: 2, ...props });
  };
  const all = (predicate: (node: TestNode) => boolean) => findAll(doc.documentElement, predicate);
  const byClass = (name: string) => (node: TestNode) => (node.getAttribute("class") ?? "").split(" ").includes(name);
  const one = (name: string) => {
    const node = all(byClass(name))[0];
    if (!node) throw new Error(`no .${name}`);
    return node;
  };
  const tag = (name: string) => {
    const node = all((n) => n.tagName === name)[0];
    if (!node) throw new Error(`no <${name}>`);
    return node;
  };
  const menu = () => findOptional(doc.documentElement, (n) => n.getAttribute("role") === "menu");
  const menus = () => all((n) => n.getAttribute("role") === "menu");
  const menuLabels = () => all((n) => n.getAttribute("role") === "menuitem")
    .map((n) => findOptional(n, byClass("ctx-menu-label"))!.textContent);
  const menuItem = (label: string) => {
    const node = all((n) => n.getAttribute("role") === "menuitem")
      .find((n) => findOptional(n, byClass("ctx-menu-label"))!.textContent === label);
    if (!node) throw new Error(`no item ${label}`);
    return node;
  };
  const select = (text: string) => { win.getSelection = () => ({ toString: () => text }); };
  const closeMenu = () => { fire(doc, "pointerdown"); expect(menu()).toBeUndefined(); };

  it("opens the general items on the plain canvas, with the Ctrl+Q hint", () => {
    mount();
    const event = rightClick(one("project-chat-transcript"));
    expect(event.defaultPrevented).toBe(true);
    expect(menus()).toHaveLength(1);
    expect(menu()!.getAttribute("aria-label")).toBe("Session actions");
    expect(menuLabels()).toEqual(["Quick Task", "Hide Details panel"]);
    expect(findOptional(menuItem("Quick Task"), byClass("ctx-menu-shortcut"))!.textContent).toBe("Ctrl+Q");

    fire(menuItem("Quick Task"), "click");
    expect(onQuickTask).toHaveBeenCalledTimes(1);
    expect(menu()).toBeUndefined();

    rightClick(one("project-chat-transcript"));
    fire(menuItem("Hide Details panel"), "click");
    expect(onToggleDetails).toHaveBeenCalledTimes(1);
    expect(written).toEqual([]);
  });

  it("copies exactly the highlighted text", () => {
    mount();
    select("the gate, then\n read ");
    rightClick(one("project-chat-transcript"));
    expect(menuLabels()).toEqual(["Copy selection", "Quick Task", "Hide Details panel"]);
    fire(menuItem("Copy selection"), "click");
    expect(written).toEqual(["the gate, then\n read "]);
  });

  it("copies a message's own text from a right-click on the message", () => {
    mount();
    rightClick(one("project-chat-plain"));
    expect(menuLabels()).toEqual(["Copy message", "Quick Task", "Hide Details panel"]);
    fire(menuItem("Copy message"), "click");
    expect(written).toEqual(["What do I run?"]);

    rightClick(tag("P"));
    fire(menuItem("Copy message"), "click");
    expect(written).toEqual(["What do I run?", assistant.text]);
  });

  it("copies a code block without its fence or language label", () => {
    mount();
    rightClick(tag("CODE"));
    expect(menuLabels()).toEqual(["Copy code block", "Copy message", "Quick Task", "Hide Details panel"]);
    fire(menuItem("Copy code block"), "click");
    expect(written).toEqual(["pnpm gate\npnpm build"]);

    // The block's own bar, where the language label is, still copies only the code.
    rightClick(one("project-chat-codeblock-lang"));
    fire(menuItem("Copy code block"), "click");
    expect(written).toEqual(["pnpm gate\npnpm build", "pnpm gate\npnpm build"]);
  });

  it("copies a link's address", () => {
    mount();
    rightClick(tag("A"));
    expect(menuLabels()).toEqual(["Copy link address", "Copy message", "Quick Task", "Hide Details panel"]);
    fire(menuItem("Copy link address"), "click");
    expect(written).toEqual(["https://example.com/docs"]);
  });

  it("leaves text fields to the browser's own menu", () => {
    mount();
    select("some text");
    for (const name of ["composer", "filter", "rename", "settings-field"]) {
      const event = rightClick(one(name));
      expect([name, event.defaultPrevented]).toEqual([name, false]);
      expect(menu()).toBeUndefined();
    }
  });

  it("does not treat a checkbox as a text field", () => {
    mount();
    const event = rightClick(one("toggle"));
    expect(event.defaultPrevented).toBe(true);
    expect(menuLabels()).toEqual(["Quick Task", "Hide Details panel"]);
  });

  it("leaves a right-click inside a terminal, and on a Dockview tab, alone", () => {
    mount();
    select("some text");
    for (const name of ["xterm-cell", "dv-tab"]) {
      const event = rightClick(one(name));
      expect(event.defaultPrevented).toBe(false);
      expect(menu()).toBeUndefined();
    }
  });

  it("leaves Shift+Right-click to the browser on every surface", () => {
    mount();
    select("some text");
    const surfaces = [
      one("project-chat-transcript"), one("project-chat-plain"), tag("CODE"), tag("A"), one("rail-text"),
      one("brand"), one("settings-text"), one("composer"), one("xterm-cell"),
    ];
    for (const node of surfaces) {
      const event = rightClick(node, { shiftKey: true });
      expect(event.defaultPrevented).toBe(false);
      expect(menu()).toBeUndefined();
    }
    expect(written).toEqual([]);
  });

  it("gives the right rail the general items", () => {
    mount();
    rightClick(one("rail-text"));
    expect(menus()).toHaveLength(1);
    expect(menuLabels()).toEqual(["Quick Task", "Hide Details panel"]);
  });

  it("leaves out Quick Task where it cannot open", () => {
    mount({ quickTask: false });
    rightClick(one("project-chat-transcript"));
    expect(menuLabels()).toEqual(["Hide Details panel"]);
  });

  it("gives the title bar its two controls", () => {
    mount();
    const event = rightClick(one("brand"));
    expect(event.defaultPrevented).toBe(true);
    expect(menu()!.getAttribute("aria-label")).toBe("Title bar actions");
    expect(menuLabels()).toEqual(["Open Terminals", "Open Settings"]);
    fire(menuItem("Open Terminals"), "click");
    expect(onToggleTerminals).toHaveBeenCalledTimes(1);

    rightClick(one("brand"));
    fire(menuItem("Open Settings"), "click");
    expect(getSettingsState().open).toBe(true);
    rightClick(one("brand"));
    expect(menuLabels()).toEqual(["Open Terminals", "Close Settings"]);
    fire(menuItem("Close Settings"), "click");
    expect(getSettingsState().open).toBe(false);
  });

  it("suppresses the browser's menu on a surface with nothing to offer", () => {
    mount();
    const event = rightClick(one("settings-text"));
    expect(event.defaultPrevented).toBe(true);
    expect(menu()).toBeUndefined();
  });

  it("offers the copy items on a surface with no menu of its own", () => {
    mount();
    select("Appearance");
    rightClick(one("settings-text"));
    expect(menu()!.getAttribute("aria-label")).toBe("Page actions");
    expect(menuLabels()).toEqual(["Copy selection"]);
    fire(menuItem("Copy selection"), "click");
    expect(written).toEqual(["Appearance"]);

    rightClick(one("settings-link"));
    expect(menuLabels()).toEqual(["Copy selection", "Copy link address"]);
    fire(menuItem("Copy link address"), "click");
    expect(written).toEqual(["Appearance", "https://example.com/help"]);
    closeMenu();
  });

  it("opens one menu at a time across surfaces", () => {
    mount();
    rightClick(one("project-chat-transcript"));
    rightClick(one("brand"));
    expect(menus()).toHaveLength(1);
    expect(menu()!.getAttribute("aria-label")).toBe("Title bar actions");
    closeMenu();
  });
});
