import { describe, expect, it } from "vitest";

import {
  createSeatActivity,
  normalizeSeatFolder,
  SeatBusyError,
  SeatUnavailableError,
} from "./seat-activity.js";

function fakeRuntime(
  initial: Array<{ id: string; folder: string }>,
  behaviour: { requireClientHeader?: boolean; ignoreClose?: boolean } = {},
) {
  let sessions = [...initial];
  const closed: string[] = [];
  const seenHeaders: Array<Record<string, string>> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const hdrs = Object.fromEntries(
      Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]),
    );
    seenHeaders.push(hdrs);
    if (behaviour.requireClientHeader && hdrs["x-meridian-client"] !== "cockpit") {
      return new Response(JSON.stringify({ error: "missing X-Meridian-Client" }), { status: 403 });
    }
    if (url.endsWith("/pty/list_sessions")) {
      return new Response(JSON.stringify(sessions), { status: 200 });
    }
    if (url.endsWith("/pty/close")) {
      const { id } = JSON.parse(String(init?.body)) as { id: string };
      closed.push(id);
      if (!behaviour.ignoreClose) sessions = sessions.filter((s) => s.id !== id);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response("nope", { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, closed, seenHeaders, live: () => sessions };
}

const opts = { termhostOrigin: "http://127.0.0.1:8750", token: "tok", log: () => {} };

describe("seat activity", () => {
  it("normalizes slashes, trailing separators and case", () => {
    expect(normalizeSeatFolder("C:/Projects/Meridian/w1/")).toBe("c:\\projects\\meridian\\w1");
    expect(normalizeSeatFolder("C:\\Projects\\Meridian\\w1")).toBe("c:\\projects\\meridian\\w1");
  });

  it("closes only the tiles running in the seat folder, with the runtime's required headers", async () => {
    const rt = fakeRuntime(
      [
        { id: "a", folder: "C:\\Projects\\Meridian\\w1" },
        { id: "b", folder: "C:/Projects/Meridian/w1" },
        { id: "c", folder: "C:\\Projects\\Meridian\\w2" },
      ],
      { requireClientHeader: true },
    );
    const activity = createSeatActivity({ ...opts, fetch: rt.fetchImpl, settleMs: 500 });
    await activity.ensureIdle("C:\\Projects\\Meridian\\w1", "claude");
    expect(rt.closed.sort()).toEqual(["a", "b"]);
    expect(rt.live().map((s) => s.id)).toEqual(["c"]);
    for (const h of rt.seenHeaders) {
      expect(h["x-meridian-client"]).toBe("cockpit");
      expect(h.authorization).toBe("Bearer tok");
      expect(h.origin).toBe("http://127.0.0.1:8750");
    }
  });

  it("does nothing when the seat has no live tile", async () => {
    const rt = fakeRuntime([{ id: "c", folder: "C:\\Projects\\Meridian\\w2" }]);
    const activity = createSeatActivity({ ...opts, fetch: rt.fetchImpl });
    await activity.ensureIdle("C:\\Projects\\Meridian\\w1", "claude");
    expect(rt.closed).toEqual([]);
  });

  it("fails closed when the runtime refuses the close", async () => {
    const rt = fakeRuntime([{ id: "a", folder: "C:\\Projects\\Meridian\\w1" }], { requireClientHeader: true });
    const noHeader = (async (input: string | URL | Request, init?: RequestInit) =>
      rt.fetchImpl(input, { ...init, headers: { "content-type": "application/json" } })) as typeof fetch;
    // list_sessions also needs the header in this fake, so make the list pass and only the close fail
    const listOk = (async (input: string | URL | Request, init?: RequestInit) =>
      String(input).endsWith("/pty/list_sessions") ? rt.fetchImpl(input, init) : noHeader(input, init)) as typeof fetch;
    const activity = createSeatActivity({ ...opts, fetch: listOk, settleMs: 300 });
    await expect(activity.ensureIdle("C:\\Projects\\Meridian\\w1", "claude")).rejects.toBeInstanceOf(SeatBusyError);
    expect(rt.live().map((s) => s.id)).toEqual(["a"]);
  });

  it("fails closed when the tile is still listed after the settle window", async () => {
    const rt = fakeRuntime([{ id: "a", folder: "C:\\Projects\\Meridian\\w1" }], { ignoreClose: true });
    const activity = createSeatActivity({ ...opts, fetch: rt.fetchImpl, settleMs: 300 });
    await expect(activity.ensureIdle("C:\\Projects\\Meridian\\w1", "claude")).rejects.toThrow(
      /confirmed closed/,
    );
  });

  it("fails closed when the settle re-list errors after a successful close (finding 8)", async () => {
    // Close answers 200, every later list_sessions dies on the network. A read
    // failure after the close must never read as "stopped".
    let lists = 0;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/pty/list_sessions")) {
        lists += 1;
        if (lists === 1) {
          return new Response(
            JSON.stringify([{ id: "a", folder: "C:\\Projects\\Meridian\\w1" }]),
            { status: 200 },
          );
        }
        throw new Error("read ECONNRESET");
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;
    const activity = createSeatActivity({ ...opts, fetch: fetchImpl, settleMs: 250 });
    await expect(activity.ensureIdle("C:\\Projects\\Meridian\\w1", "claude")).rejects.toBeInstanceOf(
      SeatBusyError,
    );
  });

  describe("unknown status fails closed (finding 8)", () => {
    const refuses = (status: number): typeof fetch =>
      (async () => new Response("no", { status })) as typeof fetch;

    it("HTTP 403 does not authorize cleanup", async () => {
      const activity = createSeatActivity({ ...opts, fetch: refuses(403) });
      await expect(
        activity.ensureIdle("C:\\Projects\\Meridian\\w1", "claude"),
      ).rejects.toThrow(/403/);
    });

    it("HTTP 500 does not authorize cleanup", async () => {
      const activity = createSeatActivity({ ...opts, fetch: refuses(500) });
      await expect(
        activity.ensureIdle("C:\\Projects\\Meridian\\w1", "claude"),
      ).rejects.toBeInstanceOf(SeatUnavailableError);
    });

    it("malformed JSON does not authorize cleanup", async () => {
      const badJson = (async () =>
        new Response("<html>not json</html>", { status: 200 })) as typeof fetch;
      const activity = createSeatActivity({ ...opts, fetch: badJson });
      await expect(
        activity.ensureIdle("C:\\Projects\\Meridian\\w1", "claude"),
      ).rejects.toBeInstanceOf(SeatUnavailableError);
    });

    it("a non-array payload does not authorize cleanup", async () => {
      const notArray = (async () =>
        new Response(JSON.stringify({ sessions: [] }), { status: 200 })) as typeof fetch;
      const activity = createSeatActivity({ ...opts, fetch: notArray });
      await expect(
        activity.ensureIdle("C:\\Projects\\Meridian\\w1", "claude"),
      ).rejects.toBeInstanceOf(SeatUnavailableError);
    });

    it("a malformed session row does not authorize cleanup", async () => {
      const badRow = (async () =>
        new Response(JSON.stringify([{ id: "a" }]), { status: 200 })) as typeof fetch;
      const activity = createSeatActivity({ ...opts, fetch: badRow });
      await expect(
        activity.ensureIdle("C:\\Projects\\Meridian\\w1", "claude"),
      ).rejects.toBeInstanceOf(SeatUnavailableError);
    });

    it("a transport failure does not authorize cleanup — connection refused is not idle", async () => {
      const refused = (async () => {
        throw new TypeError("fetch failed: ECONNREFUSED 127.0.0.1:8750");
      }) as typeof fetch;
      const activity = createSeatActivity({ ...opts, fetch: refused });
      await expect(
        activity.ensureIdle("C:\\Projects\\Meridian\\w1", "claude"),
      ).rejects.toBeInstanceOf(SeatUnavailableError);
    });

    it("a mid-flight reset does not authorize cleanup", async () => {
      const reset = (async () => {
        throw new Error("read ECONNRESET");
      }) as typeof fetch;
      const activity = createSeatActivity({ ...opts, fetch: reset });
      await expect(
        activity.ensureIdle("C:\\Projects\\Meridian\\w1", "claude"),
      ).rejects.toBeInstanceOf(SeatUnavailableError);
    });

    it("a request that never answers is bounded and does not authorize cleanup", async () => {
      const hanging = (async () => new Promise<never>(() => {})) as unknown as typeof fetch;
      const activity = createSeatActivity({ ...opts, fetch: hanging, fetchTimeoutMs: 60 });
      await expect(
        activity.ensureIdle("C:\\Projects\\Meridian\\w1", "claude"),
      ).rejects.toBeInstanceOf(SeatUnavailableError);
    });

    it("a body stream that never ends is bounded and does not authorize cleanup", async () => {
      // Headers arrive instantly; res.json() never settles. The deadline has
      // to hold through the body read, not just the fetch.
      const hangingBody = (async () =>
        ({
          ok: true,
          status: 200,
          json: () => new Promise<never>(() => {}),
        } as unknown as Response)) as typeof fetch;
      const activity = createSeatActivity({ ...opts, fetch: hangingBody, fetchTimeoutMs: 60 });
      await expect(
        activity.ensureIdle("C:\\Projects\\Meridian\\w1", "claude"),
      ).rejects.toBeInstanceOf(SeatUnavailableError);
    });
  });
});
