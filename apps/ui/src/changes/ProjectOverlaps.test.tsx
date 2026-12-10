import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ProjectOverlapsResponse } from "../transport/projectOverlaps";
import { PROJECT_OVERLAPS_SCOPE_TEXT, ProjectOverlaps, type ProjectOverlapsProps } from "./ProjectOverlaps";

function response(overrides: Partial<ProjectOverlapsResponse> = {}): ProjectOverlapsResponse {
  return {
    schema: "meridian-project-overlaps/v1",
    projectKey: "demo",
    generatedAt: "2026-10-10T12:00:00.000Z",
    scope: "worktree-vs-head",
    overlaps: [
      { path: "src/shared.ts", seats: ["demo-w1", "demo-w2", "demo-w3"], renamed: false },
      { path: "src/old <name>.ts", seats: ["demo-w1", "demo-w3"], renamed: true },
    ],
    seats: [
      {
        seatId: "demo-w1",
        label: "Worker 1",
        state: "scanned",
        branch: "slot/w1",
        detachedHead: false,
        headSha: "1".repeat(40),
        base: { ref: "main", sha: "a".repeat(40) },
        changedPaths: 4,
        observedAt: "2026-10-10T11:59:58.000Z",
        note: null,
      },
      {
        seatId: "demo-w2",
        label: "Worker 2",
        state: "capped",
        branch: null,
        detachedHead: true,
        headSha: "2".repeat(40),
        base: { ref: "main", sha: "a".repeat(40) },
        changedPaths: 5000,
        observedAt: "2026-10-10T11:59:59.000Z",
        note: "only the first 5000 changed paths were compared",
      },
      {
        seatId: "demo-w3",
        label: "Worker 3",
        state: "scanned",
        branch: "slot/w3",
        detachedHead: false,
        headSha: "3".repeat(40),
        base: null,
        changedPaths: 2,
        observedAt: "2026-10-10T12:00:00.000Z",
        note: null,
      },
      {
        seatId: "demo-w4",
        label: "Worker 4",
        state: "failed",
        branch: null,
        detachedHead: false,
        headSha: null,
        base: null,
        changedPaths: null,
        observedAt: null,
        note: "not a worktree of this project's repository; excluded",
      },
    ],
    coverage: {
      registeredSeats: 4,
      omittedSeats: 0,
      scannedSeats: 3,
      partial: true,
      notes: ["1 seat could not be read", "1 seat had more than 5000 changed paths"],
    },
    ...overrides,
  };
}

const render = (props: Partial<ProjectOverlapsProps>) =>
  renderToStaticMarkup(
    <ProjectOverlaps projectLabel="Demo" data={null} loading={false} error={null} stale={false} {...props} />,
  );

const text = (html: string) => html.replace(/<[^>]+>/g, "").replace(/&#x27;/g, "'").replace(/&quot;/g, '"');

describe("ProjectOverlaps", () => {
  it("always states the scope and that shared paths are potential overlap only", () => {
    for (const html of [render({ loading: true }), render({ data: response() })]) {
      expect(text(html)).toContain(PROJECT_OVERLAPS_SCOPE_TEXT);
    }
    expect(PROJECT_OVERLAPS_SCOPE_TEXT).toContain("not included");
    expect(PROJECT_OVERLAPS_SCOPE_TEXT).toContain("not a proven merge conflict");
  });

  it("shows loading, first-scan error with Retry, and unavailable states", () => {
    expect(text(render({ loading: true }))).toContain("Scanning seats…");
    const failed = render({ error: "Unknown project.", onRetry: () => {} });
    expect(failed).toContain('role="alert"');
    expect(text(failed)).toContain("Unknown project.");
    expect(text(failed)).toContain("Retry");
    expect(text(render({}))).toContain("Shared changed paths unavailable.");
  });

  it("lists shared paths with seat names and branches, renames and partial coverage", () => {
    const html = render({ data: response() });
    const plain = text(html);
    expect(html).toContain('aria-label="Shared changed paths for Demo"');
    expect(html).toContain('aria-label="Paths changed in more than one seat"');
    expect(plain).toContain("src/shared.ts");
    expect(plain).toContain("3 seats: Worker 1 (slot/w1), Worker 2, Worker 3 (slot/w3)");
    expect(html).toContain("src/old &lt;name&gt;.ts");
    expect(plain).toContain("rename");
    expect(plain).toContain("Partial coverage");
    expect(plain).toContain("1 seat could not be read");
    expect(html).toContain('<time dateTime="2026-10-10T12:00:00.000Z">');
    expect(plain).toContain("3 of 4 registered seats read");
  });

  it("gives every seat its branch, HEAD, base, state and observation time", () => {
    const html = render({ data: response() });
    const plain = text(html);
    expect(html).toContain('aria-label="Seats in this scan"');
    expect(plain).toContain("slot/w1");
    expect(plain).toContain("1111111");
    expect(plain).toContain("main @ aaaaaaa");
    expect(plain).toContain("detached");
    expect(plain).toContain("Scanned (capped) — only the first 5000 changed paths were compared");
    expect(plain).toContain("Not read — not a worktree of this project's repository; excluded");
    expect(html).toContain('<time dateTime="2026-10-10T11:59:59.000Z">');
  });

  it("separates a complete clean scan from a partial empty one", () => {
    const clean = text(
      render({
        data: response({ overlaps: [], coverage: { registeredSeats: 3, scannedSeats: 3, omittedSeats: 0, partial: false, notes: [] } }),
      }),
    );
    expect(clean).toContain("No shared changed paths: all 3 registered seats were read");
    expect(clean).not.toContain("Partial coverage");
    const partialEmpty = text(render({ data: response({ overlaps: [] }) }));
    expect(partialEmpty).toContain("Partial coverage");
    expect(partialEmpty).toContain("Coverage is partial.");
    expect(partialEmpty).not.toContain("registered seats were read and no uncommitted path");
  });

  it("marks stale data and a refresh in progress", () => {
    const stale = text(render({ data: response(), stale: true, error: "Couldn't reach the service." }));
    expect(stale).toContain(
      "Showing the last successful scan from 2026-10-10T12:00:00.000Z; the latest refresh failed: Couldn't reach the service.",
    );
    expect(stale).toContain("src/shared.ts");
    expect(text(render({ data: response(), loading: true }))).toContain("Refreshing…");
  });
});
