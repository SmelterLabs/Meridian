import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { WorkerActivityBadge, WorkerActivityFrame } from "./WorkerActivityBadge";
import { formatReadyStamp } from "./workerActivity";

describe("WorkerActivityBadge", () => {
  it("reports unverified observation when its caller supplies no row identity", () => {
    const html = renderToStaticMarkup(<WorkerActivityBadge phase="working" />);
    expect(html).toContain("Observation unverified");
  });
  it("renders the four states with the real frame and badge, and idle stays quiet", () => {
    const html = renderToStaticMarkup(
      <div>
        {(["idle", "working", "needs-input", "ready"] as const).map((phase) => (
          <div key={phase} data-phase={phase}>
            <WorkerActivityFrame phase={phase} />
            <WorkerActivityBadge phase={phase} />
          </div>
        ))}
      </div>,
    );
    expect(html).toContain('data-phase="idle"');
    expect(html).toContain('data-phase="working"');
    expect(html).toContain('data-phase="needs-input"');
    expect(html).toContain('data-phase="ready"');

    expect(html).toContain("Working");
    expect(html).toContain("Needs input");
    expect(html).toContain("Ready for review");
    expect(html).toContain("mc-worker-badge-check");
    expect(html).toContain("mc-worker-frame--working");
    expect(html).toContain("mc-worker-frame--needs-input");
    expect(html).toContain("mc-worker-frame--ready");
    expect(html).not.toContain("mc-worker-frame--idle");
    expect(html).not.toContain("mc-worker-badge--idle");
  });

  it("shows month, day, and time from the Bridge stamp, and the year in the tooltip", () => {
    const at = "2026-09-26T13:07:00.000Z";
    const stamp = formatReadyStamp(at, "en-US", "America/Chicago");
    const shown = formatReadyStamp(at);
    const html = renderToStaticMarkup(<WorkerActivityBadge phase="ready" completedAt={at} />);
    expect(stamp.label).toBe("Sep 26, 8:07 AM");
    expect(html).toContain("Ready for review");
    expect(html).toContain(shown.label);
    expect(html).toContain("mc-worker-badge-time");
    expect(html).toContain(`dateTime="${at}"`);
    expect(html).toContain("2026");
    expect(renderToStaticMarkup(<WorkerActivityBadge phase="ready" />)).not.toContain("mc-worker-badge-time");
    expect(renderToStaticMarkup(<WorkerActivityBadge phase="ready" completedAt="nope" />)).not.toContain("mc-worker-badge-time");
  });

  it("draws nothing for an idle tile", () => {
    expect(renderToStaticMarkup(<WorkerActivityFrame phase="idle" />)).toBe("");
    expect(renderToStaticMarkup(<WorkerActivityBadge phase="idle" />)).toBe("");
  });
});
