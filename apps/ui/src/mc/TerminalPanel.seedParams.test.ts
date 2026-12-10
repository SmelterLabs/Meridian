import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const tileHarness = vi.hoisted(() => ({ props: [] as Array<Record<string, unknown>> }));

vi.mock("./TerminalTile", () => ({
  TerminalTile: (props: Record<string, unknown>) => {
    tileHarness.props.push(props);
    return null;
  },
}));

import { TerminalPanel, type TermParams } from "./TerminalPanel";

/**
 * Behavioural replacement for the old source-text guard (S0-J):
 * TerminalPanel must forward Dockview's panel api to the tile as panelApi
 * (same object), so TerminalTile can clear the heavy serialized scrollback
 * seed via updateParameters after first write.
 */
describe("TerminalPanel forwards panelApi", () => {
  it("passes props.api through as panelApi, by identity", () => {
    tileHarness.props = [];
    const api = { updateParameters: vi.fn(), onDidParametersChange: undefined, getParameters: undefined };
    renderToStaticMarkup(
      createElement(TerminalPanel, {
        params: {
          harness: "grok",
          folder: "C:\\Projects\\Meridian\\w8",
          sessionId: "pty-seed",
        } as TermParams,
        api,
        containerApi: {},
      } as unknown as Parameters<typeof TerminalPanel>[0]),
    );
    expect(tileHarness.props).toHaveLength(1);
    expect(tileHarness.props[0].panelApi).toBe(api);
  });
});
