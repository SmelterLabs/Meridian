import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("./TerminalTile", () => ({
  TerminalTile: (props: { activity?: { phase?: string }; panelApi?: unknown }) => (
    <div
      data-testid="tile"
      data-worker-activity={props.activity?.phase ?? "missing"}
      data-has-panel-api={props.panelApi ? "yes" : "no"}
    />
  ),
}));

import { TerminalPanel, type TermParams } from "./TerminalPanel";
import { _resetWorkerActivityForTests, applyBridgeActivitySnapshot } from "./workerActivity";

function markup(sessionId: string) {
  return renderToStaticMarkup(
    <TerminalPanel
      {...({
        params: {
          harness: "grok",
          folder: "C:\\Projects\\Meridian\\w8",
          sessionId,
        } as TermParams,
        api: { updateParameters() {} },
        containerApi: {},
      } as unknown as Parameters<typeof TerminalPanel>[0])}
    />,
  );
}

describe("TerminalPanel activity", () => {
  afterEach(() => {
    _resetWorkerActivityForTests();
  });

  it("passes a quiet activity snapshot until an explicit report arrives", () => {
    expect(markup("pty-panel")).toContain('data-worker-activity="idle"');
    expect(markup("pty-panel")).toContain('data-has-panel-api="yes"');

    applyBridgeActivitySnapshot([
      { sessionId: "pty-panel", taskId: "t", kind: "needs-input", evidence: null },
    ]);
    expect(markup("pty-panel")).toContain('data-worker-activity="needs-input"');

    applyBridgeActivitySnapshot([
      { sessionId: "pty-panel", taskId: "t", kind: "ready", evidence: "slice landed" },
    ]);
    expect(markup("pty-panel")).toContain('data-worker-activity="unknown"');
  });
});
