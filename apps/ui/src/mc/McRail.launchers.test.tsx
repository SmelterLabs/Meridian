/** McRail: the app launcher buttons and the action row. Shared setup: McRail.fixture.tsx. */
import {
  invokeMock,
  walk,
  textOf,
  textContent,
  renderRail,
  findNode,
  findNodes,
  activeProject,
} from "./McRail.fixture";
import { describe, it, expect, vi, beforeEach } from "vitest";

describe("McRail app launchers", () => {
  beforeEach(() => {
    invokeMock.mockClear();
  });

  it("renders the Apps buttons", () => {
    const labels: string[] = [];
    walk(renderRail(), (node) => {
      if (node.type === "button") labels.push(textOf(node));
    });

    expect(labels).toContain("Antigravity");
    expect(labels).toContain("Claude");
    expect(labels).toContain("Codex");
    expect(labels).toContain("Cursor");
  });

  it("lays out + New terminal and Arrange grid in one action row", () => {
    const tree = renderRail({ activeProject, onNewTerminal: vi.fn() });
    const actions = findNode(tree, (node) => node.props?.className === "mc-rail-actions");
    const actionClasses = (actions.props.children ?? [])
      .filter(Boolean)
      .map((child: any) => child.props?.className);

    expect(actionClasses).toEqual([
      "mc-new mc-new-terminal",
      "mc-tidy",
    ]);
    // With no project showing there is nowhere to open a terminal: Arrange grid remains.
    const bare = findNode(renderRail({}), (node) => node.props?.className === "mc-rail-actions");
    expect((bare.props.children ?? []).filter(Boolean).map((child: any) => child.props?.className)).toEqual([
      "mc-tidy",
    ]);
  });

  it("launches each external app by id", () => {
    const buttons: Record<string, any> = {};
    walk(renderRail(), (node) => {
      if (node.type === "button") {
        const label = textOf(node);
        if (["Antigravity", "Claude", "Codex", "Cursor", "Grok"].includes(label)) {
          buttons[label] = node;
        }
      }
    });

    buttons.Antigravity.props.onClick();
    buttons.Claude.props.onClick();
    buttons.Codex.props.onClick();
    buttons.Cursor.props.onClick();
    buttons.Grok.props.onClick();

    expect(invokeMock).toHaveBeenNthCalledWith(1, "open_external_app", { app: "antigravity" });
    expect(invokeMock).toHaveBeenNthCalledWith(2, "open_external_app", { app: "claude" });
    expect(invokeMock).toHaveBeenNthCalledWith(3, "open_external_app", { app: "codex" });
    expect(invokeMock).toHaveBeenNthCalledWith(4, "open_external_app", { app: "cursor" });
    expect(invokeMock).toHaveBeenNthCalledWith(5, "open_external_app", { app: "grok" });
  });

  it("does not render Kill All, a destroyed banner, or a mass-stop control on the rail", () => {
    for (const tree of [renderRail({})]) {
      const labels = findNodes(tree, (node) => node.type === "button").map((node) =>
        textOf(node),
      );
      expect(labels.some((label) => /kill all/i.test(label))).toBe(false);
      expect(labels.some((label) => /terminals destroyed/i.test(label))).toBe(false);
      expect(labels.some((label) => /kill anyway/i.test(label))).toBe(false);
      expect(labels.some((label) => /stop all|destroy all|kill everything/i.test(label))).toBe(
        false,
      );
      expect(textContent(tree)).not.toMatch(/Kill All/i);
      expect(textContent(tree)).not.toMatch(/Terminals Destroyed/i);
      expect(textContent(tree)).not.toMatch(/This kills ALL terminals/i);
      expect(
        findNode(tree, (node) =>
          String(node.props?.className ?? "").split(/\s+/).includes("mc-kill-btn"),
        ),
      ).toBeUndefined();
      expect(
        findNode(tree, (node) =>
          String(node.props?.className ?? "").split(/\s+/).includes("mc-kill-notice"),
        ),
      ).toBeUndefined();
      expect(
        findNode(
          tree,
          (node) =>
            node.props?.role === "dialog" &&
            /kills ALL terminals|Restart the terminal daemon/i.test(textContent(node)),
        ),
      ).toBeUndefined();
    }

    expect(invokeMock).not.toHaveBeenCalledWith("daemon_shutdown", expect.anything());
  });
});
