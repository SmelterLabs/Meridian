import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { TerminalTile } from "./TerminalTile";
import type { WorkerActivitySnapshot } from "./workerActivity";

const working: WorkerActivitySnapshot = {
  phase: "working",
  outputActive: true,
  needsInput: false,
  readyEvidence: null,
  explicitWorking: false,
};

describe("TerminalTile activity chrome", () => {
  it("marks a blocked or unknown tile with its frame and reason, and leaves the pill to the tab header", () => {
    // The tab header already shows the status pill with the reason tooltip. A second pill in
    // the tile body doubled every Unknown / Needs input on screen (the maintainer, 2026-11-18).
    for (const phase of ["needs-input", "unknown"] as const) {
      const html = renderToStaticMarkup(<TerminalTile id="blocked" program="muse" cwd="C:/fixture"
        activity={{ ...working, phase, needsInput: phase === "needs-input", reason: "Credential required" }} />);
      expect(html).toContain(`mc-worker-frame--${phase}`);
      expect(html).toContain('aria-description="Credential required"');
      expect(html).not.toContain("mc-worker-badge");
    }
  });
  it("draws the working frame and badge on the tile and leaves the host in place", () => {
    const html = renderToStaticMarkup(
      <TerminalTile
        id="pty-1"
        program="grok"
        cwd="C:\\Projects\\Meridian\\w8"
        activity={working}
      />,
    );
    expect(html).toContain('class="mc-terminal-tile"');
    expect(html).toContain('data-worker-activity="working"');
    expect(html).toContain("mc-worker-frame--working");
    expect(html).not.toContain("mc-worker-badge");
  });

  it("stays quiet when no activity is reported", () => {
    const html = renderToStaticMarkup(
      <TerminalTile id="pty-2" program="grok" cwd="C:\\Projects\\Meridian\\w8" />,
    );
    expect(html).toContain('data-worker-activity="idle"');
    expect(html).not.toContain("mc-worker-frame");
    expect(html).not.toContain("mc-worker-badge");
  });
});
