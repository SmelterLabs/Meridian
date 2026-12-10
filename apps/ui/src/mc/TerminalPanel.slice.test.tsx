import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("./TerminalTile", () => ({
  TerminalTile: (props: { id: string }) => <div data-testid="tile" data-tile-id={props.id} />,
}));

import { TerminalPanel, type TermParams } from "./TerminalPanel";
import { applyBridgeActivitySnapshot, dispatchWorkerActivity, _resetWorkerActivityForTests } from "./workerActivity";
import { parseActivitySnapshot, publishActivityFreshness } from "../transport/workerActivity";

function markup(sessionId: string) {
  return renderToStaticMarkup(
    <TerminalPanel
      {...({
        params: { harness: "codex", folder: "C:\\Projects\\Meridian\\w2", sessionId } as TermParams,
        api: { updateParameters() {} },
        containerApi: {},
      } as unknown as Parameters<typeof TerminalPanel>[0])}
    />,
  );
}

function publish(sessionId: string, slice: unknown, revision: number, kind: string | null = "working") {
  const at = "2026-10-03T12:00:00Z";
  const rows = parseActivitySnapshot({ epoch: "panel", revision, bridgeTime: at, activities: [{
    sessionId, taskId: "task", executionId: "exec", revision, kind, slice, at, observedAt: at, freshness: "fresh",
  }] });
  publishActivityFreshness(rows);
  applyBridgeActivitySnapshot(rows);
}

describe("TerminalPanel slice strip row", () => {
  afterEach(() => _resetWorkerActivityForTests());

  it("renders the strip as a full-width row above the terminal only when the row carries a slice", () => {
    expect(markup("panel-a")).not.toContain("mc-slice-strip");
    expect(markup("panel-a")).toContain('class="mc-panel-body"');

    publish("panel-a", { id: "F-S", title: "Show each worker slice purpose" }, 1);
    const html = markup("panel-a");
    const strip = html.indexOf("mc-slice-strip");
    const terminal = html.indexOf("mc-panel-terminal");
    expect(strip).toBeGreaterThan(-1);
    expect(terminal).toBeGreaterThan(strip);
    expect(html).toContain("F-S · Show each worker slice purpose");
    expect(html).toContain('data-tile-id="panel-a"');

    publish("panel-a", null, 2);
    expect(markup("panel-a")).not.toContain("mc-slice-strip");
  });

  it("keeps the strip on a finished, silent tile and through output starting and stopping", () => {
    // Acknowledged task (kind null), no PTY bytes: the bar must not depend on output.
    // Revision 3: the freshness store outlives the test above, which ended at 2.
    const slice = { id: "brain-speed-B", title: "Baseline turn timing" };
    publish("panel-b", slice, 3, null);
    expect(markup("panel-b")).toContain("brain-speed-B · Baseline turn timing");

    // The bar's own resize makes the harness repaint; that output then goes quiet.
    dispatchWorkerActivity("panel-b", { type: "output" });
    expect(markup("panel-b")).toContain("mc-slice-strip");
    dispatchWorkerActivity("panel-b", { type: "silence" });
    expect(markup("panel-b")).toContain("mc-slice-strip");

    publish("panel-b", slice, 3, null);
    expect(markup("panel-b")).toContain("mc-slice-strip");
  });
});
