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
import { AppButtons } from "./AppButtons";

describe("McRail app launchers", () => {
  beforeEach(() => {
    invokeMock.mockClear();
  });

  it("hands the app buttons to their own component and draws none itself", () => {
    const tree = renderRail();
    expect(findNodes(tree, (node) => node.type === AppButtons)).toHaveLength(1);
    const labels: string[] = [];
    walk(tree, (node) => {
      if (node.type === "button") labels.push(textOf(node));
    });
    for (const app of ["Antigravity", "Claude", "Codex", "Cursor", "Grok"]) expect(labels).not.toContain(app);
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
