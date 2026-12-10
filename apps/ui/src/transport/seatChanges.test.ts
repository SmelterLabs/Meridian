import { expectBridgeRetry } from "./auth.fixture";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getSeatChanges,
  parseSeatChangesResponse,
  SeatChangesClientError,
  type SeatChangesResponse,
} from "./seatChanges";

type FetchMock = ReturnType<
  typeof vi.fn<(url: string, init: RequestInit) => Promise<Response>>
>;

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

const fixture: SeatChangesResponse = {
  schema: "meridian-seat-changes/v1",
  folder: "C:\\dev\\test-project-w3",
  projectFolder: "C:\\dev\\test-project",
  seatId: "test-project-w3",
  branch: "slot/w3",
  detachedHead: false,
  headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  base: { ref: "main", sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
  ahead: 2,
  behind: 1,
  counts: { dirty: 7, untracked: 1, ignored: 2 },
  files: [
    {
      path: "src/a.ts",
      oldPath: null,
      status: "modified",
      staged: false,
      unstaged: true,
      additions: 3,
      deletions: 1,
      binary: false,
    },
    {
      path: "notes.txt",
      oldPath: null,
      status: "untracked",
      staged: false,
      unstaged: true,
      additions: null,
      deletions: null,
      binary: false,
    },
  ],
  sharedPaths: [{ path: "src/a.ts", seats: ["test-project-w5"] }],
  file: null,
  generatedAt: "2026-10-03T12:00:00.000Z",
  coverage: { scope: "worktree-vs-head", partial: false, notes: [] },
  truncation: { filesCapped: false, totalFiles: 2, fileCap: 200 },
};

describe("seatChanges transport client", () => {
  const token = "test-token-123";
  const location = { hostname: "127.0.0.1", origin: "http://127.0.0.1:8730" };

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("GETs /seat-changes with an encoded folder and Bearer [REDACTED]", async () => {
    const fetchImpl: FetchMock = vi.fn(async () => jsonResponse(fixture));
    const response = await getSeatChanges(
      { fetchImpl: fetchImpl as unknown as typeof fetch, token, location },
      { folder: "C:\\dev\\test-project-w3" },
    );
    expect(response).toEqual(fixture);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      "http://127.0.0.1:8740/seat-changes?folder=C%3A%5Cdev%5Ctest-project-w3",
    );
    expect(init.method).toBe("GET");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${token}`);
  });

  it("appends an encoded path when a file diff is requested", async () => {
    const fetchImpl: FetchMock = vi.fn(async () => jsonResponse(fixture));
    await getSeatChanges(
      { fetchImpl: fetchImpl as unknown as typeof fetch, token, location },
      { folder: "C:\\dev\\w3", path: "dir with spaces/file[1].ts" },
    );
    const [url] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      "http://127.0.0.1:8740/seat-changes?folder=C%3A%5Cdev%5Cw3&path=dir%20with%20spaces%2Ffile%5B1%5D.ts",
    );
  });

  it("rejects empty folder and path requests before fetching", async () => {
    const fetchImpl: FetchMock = vi.fn(async () => jsonResponse(fixture));
    const options = { fetchImpl: fetchImpl as unknown as typeof fetch, token, location };
    await expect(getSeatChanges(options, { folder: "" })).rejects.toMatchObject({
      code: "invalid_request",
    });
    await expect(getSeatChanges(options, { folder: "C:\\x", path: "" })).rejects.toMatchObject({
      code: "invalid_request",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("maps HTTP failures to request_failed with the Bridge's message", async () => {
    const fetchImpl: FetchMock = vi.fn(async () =>
      jsonResponse({ error: "folder is not a registered worker folder" }, false, 400),
    );
    const error = await getSeatChanges(
      { fetchImpl: fetchImpl as unknown as typeof fetch, token, location },
      { folder: "C:\\nope" },
    ).then(
      () => null,
      (caught: unknown) => caught as SeatChangesClientError,
    );
    expect(error).toBeInstanceOf(SeatChangesClientError);
    expect(error?.code).toBe("request_failed");
    expect(error?.status).toBe(400);
    expect(error?.message).toBe("folder is not a registered worker folder");
  });

  it("maps a dead Bridge to connection_failed", async () => {
    const fetchImpl: FetchMock = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(
      getSeatChanges(
        { fetchImpl: fetchImpl as unknown as typeof fetch, token, location },
        { folder: "C:\\dev\\w3" },
      ),
    ).rejects.toMatchObject({ code: "connection_failed" });
  });

  it("rejects malformed bodies instead of guessing", async () => {
    const fetchImpl: FetchMock = vi.fn(async () => jsonResponse({ schema: "nope" }));
    await expect(
      getSeatChanges(
        { fetchImpl: fetchImpl as unknown as typeof fetch, token, location },
        { folder: "C:\\dev\\w3" },
      ),
    ).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("validates every file entry and the nested diff", () => {
    expect(parseSeatChangesResponse(fixture)).toEqual(fixture);
    const badStatus = {
      ...fixture,
      files: [{ ...fixture.files[0], status: "vaporized" }],
    };
    expect(() => parseSeatChangesResponse(badStatus)).toThrowError(SeatChangesClientError);
    const badCounts = {
      ...fixture,
      files: [{ ...fixture.files[0], additions: -1 }],
    };
    expect(() => parseSeatChangesResponse(badCounts)).toThrowError(SeatChangesClientError);
    const badDiff = { ...fixture, file: { path: "src/a.ts" } };
    expect(() => parseSeatChangesResponse(badDiff)).toThrowError(SeatChangesClientError);
    const missingFileKey = { ...fixture } as Record<string, unknown>;
    delete missingFileKey.file;
    expect(() => parseSeatChangesResponse(missingFileKey)).toThrowError(SeatChangesClientError);
  });
});

it("retries seatChanges with the refreshed browser token", async () => {
  await expectBridgeRetry(fixture, (options) => getSeatChanges(options, { folder: fixture.folder }));
});
