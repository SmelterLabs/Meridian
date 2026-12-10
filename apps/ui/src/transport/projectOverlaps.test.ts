import { expectBridgeRetry } from "./auth.fixture";
import { describe, expect, it, vi } from "vitest";
import {
  getProjectOverlaps,
  parseProjectOverlapsResponse,
  ProjectOverlapsClientError,
  type ProjectOverlapsResponse,
} from "./projectOverlaps";

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    json: async () => body,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  } as unknown as Response;
}

const overlapsFixture: ProjectOverlapsResponse = {
  schema: "meridian-project-overlaps/v1",
  projectKey: "demo",
  generatedAt: "2026-10-10T12:00:00.000Z",
  scope: "worktree-vs-head",
  overlaps: [{ path: "src/shared.ts", seats: ["demo-w1", "demo-w2"], renamed: false }],
  seats: [
    {
      seatId: "demo-w1",
      label: "Worker 1",
      state: "scanned",
      branch: "slot/w1",
      detachedHead: false,
      headSha: "b".repeat(40),
      base: { ref: "main", sha: "a".repeat(40) },
      changedPaths: 2,
      observedAt: "2026-10-10T11:59:59.000Z",
      note: null,
    },
    {
      seatId: "demo-w2",
      label: "Worker 2",
      state: "failed",
      branch: null,
      detachedHead: false,
      headSha: null,
      base: null,
      changedPaths: null,
      observedAt: null,
      note: "not a readable git worktree",
    },
  ],
  coverage: { registeredSeats: 2, scannedSeats: 1, omittedSeats: 0, partial: true, notes: ["1 seat could not be read"] },
};

const clone = (): Record<string, any> => JSON.parse(JSON.stringify(overlapsFixture));

describe("parseProjectOverlapsResponse", () => {
  it("accepts the contract shape", () => {
    expect(parseProjectOverlapsResponse(clone())).toEqual(overlapsFixture);
  });

  it.each([
    ["wrong schema", (b: Record<string, any>) => (b.schema = "meridian-project-overlaps/v2")],
    ["wrong scope", (b: Record<string, any>) => (b.scope = "branch-vs-base")],
    ["missing project key", (b: Record<string, any>) => delete b.projectKey],
    ["overlaps not an array", (b: Record<string, any>) => (b.overlaps = {})],
    ["overlap with one seat", (b: Record<string, any>) => (b.overlaps[0].seats = ["demo-w1"])],
    ["overlap with a repeated seat", (b: Record<string, any>) => (b.overlaps[0].seats = ["demo-w1", "demo-w1"])],
    ["overlap naming an unknown seat", (b: Record<string, any>) => (b.overlaps[0].seats = ["demo-w1", "demo-w9"])],
    ["overlap without renamed", (b: Record<string, any>) => delete b.overlaps[0].renamed],
    ["unknown seat state", (b: Record<string, any>) => (b.seats[0].state = "merged")],
    ["duplicate seat id", (b: Record<string, any>) => (b.seats[1].seatId = "demo-w1")],
    ["malformed base", (b: Record<string, any>) => (b.seats[0].base = { ref: "main" })],
    ["negative path count", (b: Record<string, any>) => (b.seats[0].changedPaths = -1)],
    ["scanned more than registered", (b: Record<string, any>) => (b.coverage.scannedSeats = 3)],
    ["notes not strings", (b: Record<string, any>) => (b.coverage.notes = [1])],
    ["missing omitted count", (b: Record<string, any>) => delete b.coverage.omittedSeats],
    ["counts that do not add up", (b: Record<string, any>) => (b.coverage.omittedSeats = 1)],
    ["a scanned count that disagrees with seat states", (b: Record<string, any>) => (b.coverage.scannedSeats = 2)],
    ["complete coverage with a seat not read", (b: Record<string, any>) => (b.coverage.partial = false)],
    [
      "complete coverage with a capped seat",
      (b: Record<string, any>) => {
        Object.assign(b.seats[1], { state: "capped", branch: "slot/w2", changedPaths: 5000, observedAt: b.generatedAt });
        Object.assign(b.coverage, { scannedSeats: 2, partial: false, notes: [] });
      },
    ],
    [
      "complete coverage while seats are omitted",
      (b: Record<string, any>) => {
        Object.assign(b.seats[1], { state: "scanned", branch: "slot/w2", changedPaths: 1, observedAt: b.generatedAt, note: null });
        Object.assign(b.coverage, { registeredSeats: 3, scannedSeats: 2, omittedSeats: 1, partial: false, notes: [] });
      },
    ],
  ])("rejects %s", (_name, mutate) => {
    const body = clone();
    mutate(body);
    expect(() => parseProjectOverlapsResponse(body)).toThrowError(ProjectOverlapsClientError);
  });

  it("rejects the reviewed contradiction: complete, 3 of 3 read, one seat failed, no overlaps", () => {
    const body = clone();
    body.seats.push({ ...body.seats[0], seatId: "demo-w3", label: "Worker 3" });
    body.overlaps = [];
    body.coverage = { registeredSeats: 3, scannedSeats: 3, omittedSeats: 0, partial: false, notes: [] };
    expect(() => parseProjectOverlapsResponse(body)).toThrowError(ProjectOverlapsClientError);
  });

  it("accepts a bounded partial response that summarizes omitted seats", () => {
    const body = clone();
    body.coverage = { registeredSeats: 4000, scannedSeats: 1, omittedSeats: 3998, partial: true, notes: ["seat list capped"] };
    expect(parseProjectOverlapsResponse(body).coverage).toEqual(body.coverage);
  });
});

describe("getProjectOverlaps", () => {
  it("requests the registered key with bearer auth and validates the answer", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(clone()));
    const result = await getProjectOverlaps(
      { fetchImpl: fetchImpl as unknown as typeof fetch, token: "tok", baseUrl: "http://bridge:8740/" },
      { projectKey: "demo" },
    );
    expect(result).toEqual(overlapsFixture);
    expect(fetchImpl).toHaveBeenCalledWith("http://bridge:8740/project-overlaps?project=demo", {
      method: "GET",
      headers: { Authorization: "Bearer tok" },
      signal: undefined,
    });
  });

  it("encodes the key and rejects an empty one without fetching", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ ...clone(), projectKey: "a&b c" }));
    await getProjectOverlaps({ fetchImpl: fetchImpl as unknown as typeof fetch, token: "t", baseUrl: "http://b" }, { projectKey: "a&b c" });
    expect((fetchImpl.mock.calls[0] as unknown[])[0]).toBe("http://b/project-overlaps?project=a%26b%20c");
    await expect(getProjectOverlaps({ fetchImpl: fetchImpl as unknown as typeof fetch }, { projectKey: "" })).rejects.toMatchObject({
      code: "invalid_request",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("rejects an answer for another project", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ ...clone(), projectKey: "other" }));
    await expect(
      getProjectOverlaps({ fetchImpl: fetchImpl as unknown as typeof fetch, token: "t", baseUrl: "http://b" }, { projectKey: "demo" }),
    ).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("surfaces bounded public errors and hides non-JSON bodies", async () => {
    const options = (response: Response) => ({ fetchImpl: (async () => response) as unknown as typeof fetch, token: "t", baseUrl: "http://b" });
    await expect(
      getProjectOverlaps(options(jsonResponse({ error: "Unknown project.", code: "project_overlaps_unknown_project" }, false, 404)), { projectKey: "demo" }),
    ).rejects.toMatchObject({ code: "request_failed", status: 404, message: "Unknown project." });
    await expect(
      getProjectOverlaps(options(jsonResponse("<html>C:\\secret stack</html>", false, 500)), { projectKey: "demo" }),
    ).rejects.toMatchObject({ message: "Bridge HTTP 500" });
    await expect(
      getProjectOverlaps(options(jsonResponse({ error: "x".repeat(5000) }, false, 500)), { projectKey: "demo" }),
    ).rejects.toSatisfy((error: Error) => error.message.length === 300);
  });

  it("maps network failure to connection_failed but passes an abort through", async () => {
    const offline = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    await expect(getProjectOverlaps({ fetchImpl: offline, token: "t", baseUrl: "http://b" }, { projectKey: "demo" })).rejects.toMatchObject({
      code: "connection_failed",
    });
    const controller = new AbortController();
    controller.abort();
    const abortError = new DOMException("aborted", "AbortError");
    const aborting = (async () => {
      throw abortError;
    }) as unknown as typeof fetch;
    await expect(
      getProjectOverlaps({ fetchImpl: aborting, token: "t", baseUrl: "http://b", signal: controller.signal }, { projectKey: "demo" }),
    ).rejects.toBe(abortError);
  });
});

it("retries projectOverlaps with the refreshed browser token", async () => {
  await expectBridgeRetry(overlapsFixture, (options) => getProjectOverlaps(options, { projectKey: overlapsFixture.projectKey }));
});
