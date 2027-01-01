import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HttpTransport,
  type HttpTransportOptions,
  WS_PATH,
  browserEndpoints,
  checkSession,
  isSignedOut,
  signInWithCode,
  WS_SESSION_ENDED,
  trySkipUnsubscribedPtyData,
  MAX_OUTBOUND_ACKS,
  BACKOFF_STABLE_MS,
  QUICK_RECONNECT_MS,
  QUICK_RECONNECT_JITTER_MS,
  WsHub,
} from "./http";
import { HttpTransportError, TransportUnavailableError } from "./types";

type FetchMock = ReturnType<
  typeof vi.fn<(url: string, init: RequestInit) => Promise<Response>>
>;

// ---------------------------------------------------------------------------
// Fake WebSocket — records instances, lets tests drive open/message/close.
// ---------------------------------------------------------------------------

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  static reset(): void {
    FakeWebSocket.instances = [];
  }

  readyState = 0; // CONNECTING
  sent: string[] = [];
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3; // CLOSED
    this.onclose?.({});
  }

  // --- test drivers ---
  open(): void {
    this.readyState = 1; // OPEN
    this.onopen?.({});
  }

  emit(frame: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  drop(): void {
    this.readyState = 3;
    this.onclose?.({});
  }
}

function makeFetch(handler: () => Response): FetchMock {
  return vi.fn(async (_url: string, _init: RequestInit) => handler());
}

function makeTransport(fetchImpl: FetchMock, reconnectMs = 10) {
  return new HttpTransport({
    fetchImpl: fetchImpl as unknown as typeof fetch,
    requestTicket: () => "ticket",
    WebSocketCtor: FakeWebSocket as unknown as NonNullable<HttpTransportOptions["WebSocketCtor"]>,
    endpoints: { httpBase: "", wsUrl: `ws://localhost${WS_PATH}` },
    reconnectMs,
  });
}

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    json: async () => body,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  } as unknown as Response;
}

beforeEach(() => {
  FakeWebSocket.reset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("HttpTransport.call — route mapping", () => {
  it("POSTs pty_start with camel→snake body and returns the id", async () => {
    const fetchMock = makeFetch(() => jsonResponse("tile-7"));
    const t = makeTransport(fetchMock);

    const id = await t.call<string>("pty_start", {
      id: "tile-7",
      program: "claude",
      cwd: "C:/dev",
      permissionMode: "default",
      terminalRole: "desk",
      profileId: "codex",
      accountId: "codex_work_1",
      rows: 40,
      cols: 120,
      kickoff: "go",
    });

    expect(id).toBe("tile-7");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/pty/start");
    expect(init.method).toBe("POST");
    const body = JSON.parse(init.body as string);
    expect(body.permission_mode).toBe("default");
    expect(body.terminal_role).toBe("desk");
    // The Bridge launches the CLI under this profile's account.
    expect(body.profile_id).toBe("codex");
    // The Bridge injects this account first, the profile's second.
    expect(body.account_id).toBe("codex_work_1");
    expect(body.accountId).toBeUndefined();
    expect(body.permissionMode).toBeUndefined();
    expect(body.terminalRole).toBeUndefined();
    expect(body.profileId).toBeUndefined();
  });

  it("omits profile_id from pty_start when the tile has no known profile", async () => {
    const fetchMock = makeFetch(() => jsonResponse("tile-8"));
    const t = makeTransport(fetchMock);

    await t.call<string>("pty_start", {
      id: "tile-8",
      program: "cmd",
      cwd: "C:/dev",
      rows: 40,
      cols: 120,
    });

    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect("profile_id" in body).toBe(false);
    expect("profileId" in body).toBe(false);
    expect("account_id" in body).toBe(false);
  });

  it("POSTs pty_start with terminal_kind: 'freeform'", async () => {
    const fetchMock = makeFetch(() => jsonResponse("freeform-1"));
    const t = makeTransport(fetchMock);

    await t.call<string>("pty_start", {
      id: "freeform-1",
      program: "cmd",
      cwd: "C:/Projects/Meridian-w1",
      terminalKind: "freeform",
    });

    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.terminal_kind).toBe("freeform");
    expect(body.terminalKind).toBeUndefined();
  });

  it("resolves void for pty_write and discards the ok body", async () => {
    const fetchMock = makeFetch(() => jsonResponse({ ok: true }));
    const t = makeTransport(fetchMock);

    await expect(t.call("pty_write", { id: "a", data: "hi" })).resolves.toBeUndefined();
    expect(fetchMock.mock.calls[0][0]).toBe("/pty/write");
  });

  it("GETs pty_size and returns the [cols, rows] tuple", async () => {
    const fetchMock = makeFetch(() => jsonResponse([120, 40]));
    const t = makeTransport(fetchMock);

    await expect(t.call("pty_size", { id: "a" })).resolves.toEqual([120, 40]);
    expect(fetchMock.mock.calls[0][0]).toBe("/pty/size?id=a");
  });

  it("returns a constant for termhost_mode without hitting the network", async () => {
    const fetchMock = makeFetch(() => jsonResponse({}));
    const t = makeTransport(fetchMock);

    await expect(t.call("termhost_mode")).resolves.toEqual({ active: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("throws with the server error message when a POST receives 403 Forbidden", async () => {
    const fetchMock = makeFetch(() => jsonResponse({ error: "missing X-Meridian-Client" }, false, 403));
    const t = makeTransport(fetchMock);

    await expect(t.call("pty_write", { id: "a", data: "hi" })).rejects.toThrow("missing X-Meridian-Client");
  });

















  it("rejects a command with no daemon twin via TransportUnavailableError", async () => {
    const fetchMock = makeFetch(() => jsonResponse({}));
    const t = makeTransport(fetchMock);

    await expect(t.call("open_dashboard_popout", { gridId: "g" })).rejects.toBeInstanceOf(
      TransportUnavailableError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });






  it("leaves projects_list response bodies unchanged because unwrap is opt-in", async () => {
    const rows = [{ id: "notes", folder: "C:/dev" }];
    const body = { ok: true, projects: rows };
    const fetchMock = makeFetch(() => jsonResponse(body));
    const t = makeTransport(fetchMock);

    await expect(t.call("projects_list")).resolves.toEqual(body);
    expect(fetchMock.mock.calls[0][0]).toBe("/projects");
    expect(fetchMock.mock.calls[0][1].method).toBe("GET");
  });

  it("POSTs project_scaffold to /projects/scaffold with the conventional snake_case body", async () => {
    const project = { name: "Browser Project", folder: "C:/dev/Browser Project" };
    const fetchMock = makeFetch(() => jsonResponse(project));
    const t = makeTransport(fetchMock);

    await expect(
      t.call("project_scaffold", {
        name: "Browser Project",
        folder: "C:/dev/Browser Project",
        createFolder: true,
      }),
    ).resolves.toEqual(project);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/projects/scaffold");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({
      name: "Browser Project",
      folder: "C:/dev/Browser Project",
      create_folder: true,
    });
  });

  it("POSTs projects_set_pinned to /projects/pinned and resolves void", async () => {
    const fetchMock = makeFetch(() => jsonResponse({ ok: true }));
    const t = makeTransport(fetchMock);

    await expect(
      t.call("projects_set_pinned", { folder: "C:/dev/Arbor", pinned: true }),
    ).resolves.toBeUndefined();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/projects/pinned");
    expect(JSON.parse(init.body as string)).toEqual({ folder: "C:/dev/Arbor", pinned: true });
  });

  it("POSTs projects_delete to /projects/delete with a snake_case deleteFiles", async () => {
    const fetchMock = makeFetch(() => jsonResponse({ ok: true }));
    const t = makeTransport(fetchMock);

    await expect(
      t.call("projects_delete", { folder: "C:/dev/Old", deleteFiles: true }),
    ).resolves.toBeUndefined();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/projects/delete");
    expect(JSON.parse(init.body as string)).toEqual({
      folder: "C:/dev/Old",
      delete_files: true,
    });
  });

  it("POSTs projects_touch to /projects/touch", async () => {
    const fetchMock = makeFetch(() => jsonResponse({ ok: true }));
    const t = makeTransport(fetchMock);

    await expect(t.call("projects_touch", { folder: "C:/dev/Arbor" })).resolves.toBeUndefined();
    expect(fetchMock.mock.calls[0][0]).toBe("/projects/touch");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string)).toEqual({
      folder: "C:/dev/Arbor",
    });
  });

  it("GETs claude_recent_sessions from /projects/recent-sessions with encoded query args", async () => {
    const sessions = [{ id: "abc", mtime_ms: 1, preview: "hi" }];
    const fetchMock = makeFetch(() => jsonResponse(sessions));
    const t = makeTransport(fetchMock);

    await expect(
      t.call("claude_recent_sessions", { folder: "C:\\dev\\Arbor", limit: 5 }),
    ).resolves.toEqual(sessions);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/projects/recent-sessions?folder=C%3A%5Cdev%5CArbor&limit=5");
    expect(init.method).toBe("GET");
  });

  it("POSTs pick_folder to /dialog/pick-folder and returns the bare { folder } shape", async () => {
    const fetchMock = makeFetch(() => jsonResponse({ folder: "C:\\dev\\Arbor" }));
    const t = makeTransport(fetchMock);

    await expect(t.call("pick_folder")).resolves.toEqual({ folder: "C:\\dev\\Arbor" });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/dialog/pick-folder");
    expect(init.method).toBe("POST");
  });

  it("surfaces a pick_folder daemon failure as a thrown error the popover can show", async () => {
    const fetchMock = makeFetch(() =>
      jsonResponse({ error: "folder picker failed" }, false, 500),
    );
    const t = makeTransport(fetchMock);

    await expect(t.call("pick_folder")).rejects.toThrow("folder picker failed");
  });

  it("throws the daemon error body (not a TransportUnavailableError) on a failed request", async () => {
    const fetchMock = makeFetch(() => jsonResponse({ error: "pty not found" }, false, 500));
    const t = makeTransport(fetchMock);

    await expect(t.call("pty_write", { id: "x", data: "y" })).rejects.toThrow("pty not found");
    await expect(t.call("pty_write", { id: "x", data: "y" })).rejects.not.toBeInstanceOf(
      TransportUnavailableError,
    );
  });

  it("keeps the status and the full error envelope on the thrown error", async () => {
    const envelope = {
      error: "Project registry not found at C:\\Users\\dev\\.meridian\\projects.json.",
      code: "project_registry_unavailable",
      failure: "missing",
      registryPath: "C:\\Users\\dev\\.meridian\\projects.json",
    };
    const fetchMock = makeFetch(() => jsonResponse(envelope, false, 503));
    const t = makeTransport(fetchMock);

    const thrown = await t.call("projects_list").catch((err: unknown) => err);
    expect(thrown).toBeInstanceOf(HttpTransportError);
    expect((thrown as HttpTransportError).status).toBe(503);
    expect((thrown as HttpTransportError).message).toBe(envelope.error);
    expect((thrown as HttpTransportError).body).toEqual(envelope);
  });

  // Some Bridge refusals answer with `error` as an OBJECT {code, message, ...}.
  // That message is the sentence a person reads.
  it("uses an object error's message as the sentence and keeps the full refusal envelope", async () => {
    const envelope = {
      ok: false,
      error: {
        code: "unmerged_commits",
        message:
          "2 commits on this branch are not yet in main — nothing was deleted",
        branch: "task/20260920-sampleapp-fix",
      },
    };
    const fetchMock = makeFetch(() => jsonResponse(envelope, false, 409));
    const t = makeTransport(fetchMock);

    const thrown = (await t
      .call("projects_delete", { folder: "C:\\dev\\SampleApp", deleteFiles: true })
      .catch((err: unknown) => err)) as HttpTransportError;
    expect(thrown).toBeInstanceOf(HttpTransportError);
    expect(thrown.status).toBe(409);
    expect(thrown.message).toBe(envelope.error.message);
    expect(thrown.body).toEqual(envelope);
  });

  // Precedence: an object error with an empty message yields nothing — the
  // string `failure` discriminator (status-line form) outranks it.
  it("an object error with an empty message falls through to the failure discriminator", async () => {
    const envelope = {
      ok: false,
      error: { code: "unmerged_commits", message: "" },
      failure: "busy",
    };
    const fetchMock = makeFetch(() => jsonResponse(envelope, false, 409));
    const t = makeTransport(fetchMock);

    const thrown = (await t
      .call("projects_delete", { folder: "C:\\dev\\SampleApp", deleteFiles: true })
      .catch((err: unknown) => err)) as HttpTransportError;
    expect(thrown.message).toBe("Daemon HTTP 409 (busy)");
    expect(thrown.body).toEqual(envelope);
  });

  // An envelope whose `error` is present but empty used to fall through to the
  // raw body, putting `{"error":"","code":...}` in front of a person — the
  // rail renders this message verbatim.
  it("never shows the raw JSON body when the envelope's error field is empty", async () => {
    const envelope = {
      error: "",
      code: "project_registry_unavailable",
      failure: "unparseable",
      registryPath: "C:\\Users\\dev\\.meridian\\projects.json",
    };
    const fetchMock = makeFetch(() => jsonResponse(envelope, false, 503));
    const t = makeTransport(fetchMock);

    const thrown = (await t
      .call("projects_list")
      .catch((err: unknown) => err)) as HttpTransportError;
    expect(thrown.message).not.toContain("{");
    expect(thrown.message).not.toContain("registryPath");
    // The machine-readable discriminator is the next best sentence.
    expect(thrown.message).toBe("Daemon HTTP 503 (unparseable)");
    // Nothing is lost: the typed fields still ride on the error.
    expect(thrown.body).toEqual(envelope);
  });

  it("falls back to the status line when an envelope carries no sentence at all", async () => {
    const fetchMock = makeFetch(() => jsonResponse({ error: "", code: "boom" }, false, 500));
    const t = makeTransport(fetchMock);

    const thrown = (await t.call("pty_write").catch((err: unknown) => err)) as HttpTransportError;
    expect(thrown.message).toBe("Daemon HTTP 500");
    expect(thrown.message).not.toContain("boom");
  });

  it("still yields a sane message for a non-JSON body, and for no body at all", async () => {
    const html = makeFetch(() => jsonResponse("  Bad Gateway  ", false, 502));
    const thrownHtml = (await makeTransport(html)
      .call("pty_write")
      .catch((err: unknown) => err)) as HttpTransportError;
    expect(thrownHtml).toBeInstanceOf(HttpTransportError);
    expect(thrownHtml.message).toBe("Bad Gateway");
    expect(thrownHtml.status).toBe(502);
    // No envelope to keep, and constructing the error did not throw.
    expect(thrownHtml.body).toEqual({});

    const empty = makeFetch(() => jsonResponse("", false, 500));
    const thrownEmpty = (await makeTransport(empty)
      .call("pty_write")
      .catch((err: unknown) => err)) as HttpTransportError;
    expect(thrownEmpty.message).toBe("Daemon HTTP 500");

    const unreadable = makeFetch(
      () =>
        ({
          ok: false,
          status: 500,
          text: async () => {
            throw new Error("stream closed");
          },
        }) as unknown as Response,
    );
    const thrownUnreadable = (await makeTransport(unreadable)
      .call("pty_write")
      .catch((err: unknown) => err)) as HttpTransportError;
    expect(thrownUnreadable).toBeInstanceOf(HttpTransportError);
    expect(thrownUnreadable.message).toBe("Daemon HTTP 500");
  });
});

describe("HttpTransport.subscribe — WS demux", () => {
  it("opens ONE shared socket for many topics and demuxes frames", async () => {
    const fetchMock = makeFetch(() => jsonResponse({}));
    const t = makeTransport(fetchMock);

    const dataCb = vi.fn();
    const exitCb = vi.fn();
    const kanbanCb = vi.fn();
    await t.subscribe("pty:data:tile-1", dataCb);
    await t.subscribe("pty:exit:tile-1", exitCb);
    await t.subscribe("kanban:route", kanbanCb);

    expect(FakeWebSocket.instances).toHaveLength(1);
    const ws = FakeWebSocket.instances[0];
    ws.open();

    ws.emit({ kind: "data", id: "tile-1", b64: "aGk=" });
    ws.emit({ kind: "exit", id: "tile-1" });
    ws.emit({ kind: "event", event: "kanban:route", payload: JSON.stringify({ cardId: "c1" }) });
    // A frame for an unsubscribed tile must not reach tile-1's callbacks.
    ws.emit({ kind: "data", id: "tile-2", b64: "eA==" });

    expect(dataCb).toHaveBeenCalledTimes(1);
    expect(dataCb).toHaveBeenCalledWith(expect.objectContaining({ id: "tile-1", b64: "aGk=" }));
    expect(exitCb).toHaveBeenCalledWith({ id: "tile-1" });
    expect(kanbanCb).toHaveBeenCalledWith({ cardId: "c1" });
  });

  it("reconstructs event payloads exactly like start_ws_client (null on bad payload)", async () => {
    const fetchMock = makeFetch(() => jsonResponse({}));
    const t = makeTransport(fetchMock);

    const cb = vi.fn();
    await t.subscribe("fleet:spawn", cb);
    const ws = FakeWebSocket.instances[0];
    ws.open();

    ws.emit({ kind: "event", event: "fleet:spawn", payload: "not json" });
    expect(cb).toHaveBeenCalledWith(null);
  });

  it("stops delivering after unsubscribe", async () => {
    const fetchMock = makeFetch(() => jsonResponse({}));
    const t = makeTransport(fetchMock);

    const cb = vi.fn();
    const stop = await t.subscribe("pty:data:z", cb);
    const ws = FakeWebSocket.instances[0];
    ws.open();
    ws.emit({ kind: "data", id: "z", b64: "YQ==" });
    stop();
    ws.emit({ kind: "data", id: "z", b64: "Yg==" });

    expect(cb).toHaveBeenCalledTimes(1);
  });
});



describe("HttpTransport — ack flow", () => {
  it("sends an {id,kind:ack} frame per pty_ack over the shared socket", async () => {
    const fetchMock = makeFetch(() => jsonResponse({}));
    const t = makeTransport(fetchMock);

    await t.subscribe("pty:data:tile-1", vi.fn());
    const ws = FakeWebSocket.instances[0];
    ws.open();

    await t.call("pty_ack", { id: "tile-1" });

    expect(ws.sent).toContain(JSON.stringify({ id: "tile-1", kind: "ack" }));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends a modern flowVersion: 1 ack frame per pty_ack", async () => {
    const fetchMock = makeFetch(() => jsonResponse({}));
    const t = makeTransport(fetchMock);

    await t.subscribe("pty:data:tile-1", vi.fn());
    const ws = FakeWebSocket.instances[0];
    ws.open();

    await t.call("pty_ack", {
      id: "tile-1",
      end: 42,
      flowVersion: 1,
      generation: "gen-1",
      subscription: "sub-1-1",
    });

    expect(ws.sent).toContain(
      JSON.stringify({
        kind: "ack",
        id: "tile-1",
        end: 42,
        flowVersion: 1,
        generation: "gen-1",
        subscription: "sub-1-1",
      }),
    );
    expect(fetchMock).not.toHaveBeenCalled();
    t.dispose();
  });

  it("drops queued acks on disconnect so old acks cannot become credit on reconnect", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = makeFetch(() => jsonResponse({}));
      const t = makeTransport(fetchMock, 10);

      await t.subscribe("pty:data:tile-1", vi.fn());
      const ws1 = FakeWebSocket.instances[0];
      ws1.open();

      // Socket drops; verify outbound acks are dropped
      ws1.drop();
      expect(t.getHubForTesting().outboundLength()).toBe(0);

      vi.advanceTimersByTime(10);
      const ws2 = FakeWebSocket.instances[1];
      ws2.open();

      expect(ws2.sent).toEqual([
        JSON.stringify({ kind: "sub", ids: ["tile-1"], flowVersion: 1 }),
      ]);
      t.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("queues acks emitted before the socket opens and flushes them on open", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = makeFetch(() => jsonResponse({}));
      const t = makeTransport(fetchMock, 10);

      // No subscribe yet — pty_ack queues and schedules reconnect (backoff), not immediate open.
      await t.call("pty_ack", { id: "early" });
      expect(FakeWebSocket.instances).toHaveLength(0);

      vi.advanceTimersByTime(10);
      expect(FakeWebSocket.instances).toHaveLength(1);
      const ws = FakeWebSocket.instances[0];
      expect(ws.sent).toHaveLength(0);

      ws.open();
      expect(ws.sent).toContain(JSON.stringify({ id: "early", kind: "ack" }));
      t.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("caps outbound ack queue at MAX_OUTBOUND_ACKS drop-oldest", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = makeFetch(() => jsonResponse({}));
      const t = makeTransport(fetchMock, 60_000);
      // Queue without opening — reconnect backoff is long so socket stays closed.
      for (let i = 0; i < MAX_OUTBOUND_ACKS + 50; i++) {
        await t.call("pty_ack", { id: `ack-${i}` });
      }
      expect(t.getHubForTesting().outboundLength()).toBe(MAX_OUTBOUND_ACKS);
      t.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("WsHub — pty data cheap skip & backoff greed", () => {
  it("trySkipUnsubscribedPtyData skips when no pty:data subscriber", () => {
    const raw = JSON.stringify({ kind: "data", id: "tile-x", b64: "YQ==" });
    expect(trySkipUnsubscribedPtyData(raw, () => false)).toBe("skip");
    expect(trySkipUnsubscribedPtyData(raw, (t) => t === "pty:data:tile-x")).toBe("parse");
  });

  it("falls through to parse when cheap extraction fails", () => {
    expect(trySkipUnsubscribedPtyData('{"kind":"data"}', () => false)).toBe("parse");
    expect(trySkipUnsubscribedPtyData("not json at all", () => false)).toBe("parse");
  });

  it("does not deliver unsubscribed pty data frames (skip path)", async () => {
    const fetchMock = makeFetch(() => jsonResponse({}));
    const t = makeTransport(fetchMock);
    // Subscribe only to a different tile so tile-2 has no subscriber.
    await t.subscribe("pty:data:tile-1", vi.fn());
    const ws = FakeWebSocket.instances[0];
    ws.open();
    // Unsubscribed frame — should not throw; nothing to assert on delivery.
    ws.emit({ kind: "data", id: "tile-2", b64: "eA==" });
    // Subscribed frame still works
    const cb = vi.fn();
    await t.subscribe("pty:data:tile-1", cb);
    ws.emit({ kind: "data", id: "tile-1", b64: "YQ==" });
    expect(cb).toHaveBeenCalledWith(expect.objectContaining({ id: "tile-1", b64: "YQ==" }));
    t.dispose();
  });

  it("reopens a dropped socket at once when the person returns, instead of waiting out the backoff", async () => {
    vi.useFakeTimers();
    try {
      const t = makeTransport(makeFetch(() => jsonResponse({})), 100);
      await t.subscribe("pty:data:1", vi.fn());
      const hub = t.getHubForTesting();
      // A phone cut the socket in the background and the reopens kept failing: the wait has grown.
      for (let i = 0; i < 4; i++) {
        FakeWebSocket.instances.at(-1)!.drop();
        vi.advanceTimersByTime(hub.currentBackoff());
      }
      FakeWebSocket.instances.at(-1)!.drop();
      expect(hub.currentBackoff()).toBeGreaterThan(1_000);
      const before = FakeWebSocket.instances.length;

      hub.wake();
      expect(FakeWebSocket.instances).toHaveLength(before + 1);
      expect(hub.currentBackoff()).toBe(100);
      // The timer that was waiting is gone: it does not open a second socket later.
      vi.advanceTimersByTime(60_000);
      expect(FakeWebSocket.instances).toHaveLength(before + 1);

      // Nothing to do for a socket that is connecting or open.
      hub.wake();
      FakeWebSocket.instances.at(-1)!.open();
      hub.wake();
      expect(FakeWebSocket.instances).toHaveLength(before + 1);
      t.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("only resets backoff after socket stays open BACKOFF_STABLE_MS", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = makeFetch(() => jsonResponse({}));
      const t = makeTransport(fetchMock, 100);
      await t.subscribe("pty:data:1", vi.fn());
      const first = FakeWebSocket.instances[0];
      first.open();
      // Drop before stable window → backoff should have grown on scheduleReconnect from drop
      first.drop();
      const hub = t.getHubForTesting();
      // After drop, scheduleReconnect doubles backoff from 100 → 200 (was already advanced once on open? on open no longer resets immediately)
      // Open used to reset backoff; now only after BACKOFF_STABLE_MS.
      // scheduleReconnect on drop: uses current backoff then doubles.
      expect(hub.currentBackoff()).toBeGreaterThanOrEqual(100);

      vi.advanceTimersByTime(100);
      const second = FakeWebSocket.instances[1];
      second.open();
      // Still inside stable window — drop again without reset
      const backoffAfterOpen = hub.currentBackoff();
      second.drop();
      expect(hub.currentBackoff()).toBeGreaterThan(backoffAfterOpen);

      // New socket that stays open for BACKOFF_STABLE_MS resets to base
      vi.advanceTimersByTime(hub.currentBackoff());
      const third = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
      third.open();
      await vi.advanceTimersByTimeAsync(BACKOFF_STABLE_MS);
      expect(hub.currentBackoff()).toBe(100);
      t.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("HttpTransport — reconnect / resubscribe", () => {
  it("does not consume an unsubscribed frame and resets cursor on fresh remount", async () => {
    const t = makeTransport(makeFetch(() => jsonResponse({})));
    const firstCb = vi.fn();
    const stop = await t.subscribe("pty:data:tile-1", firstCb);
    const ws = FakeWebSocket.instances[0];
    ws.open();
    ws.emit({ kind: "data", id: "tile-1", b64: btoa("old"), end: 3, replay: true });
    stop();
    expect(ws.sent).toContain(JSON.stringify({ kind: "unsub", id: "tile-1" }));
    ws.emit({ kind: "data", id: "tile-1", b64: btoa("ignored"), end: 10 });
    const nextCb = vi.fn();
    await t.subscribe("pty:data:tile-1", nextCb);
    ws.emit({ kind: "data", id: "tile-1", b64: btoa("stale"), end: 11 });
    ws.emit({ kind: "data", id: "tile-1", b64: btoa("fresh"), end: 5, replay: true });
    expect(firstCb).toHaveBeenCalledTimes(1);
    expect(nextCb).toHaveBeenCalledWith(expect.objectContaining({ id: "tile-1", b64: btoa("fresh") }));
  });

  it("holds old in-flight live output until same-socket remount replay arrives", async () => {
    const t = makeTransport(makeFetch(() => jsonResponse({})));
    const oldCb = vi.fn();
    const stop = await t.subscribe("pty:data:tile", oldCb);
    const ws = FakeWebSocket.instances[0];
    ws.open();
    ws.emit({ kind: "data", id: "tile", b64: btoa("HISTORY"), end: 7, replay: true });
    stop();
    const freshCb = vi.fn();
    await t.subscribe("pty:data:tile", freshCb);
    expect(ws.sent).toContain(JSON.stringify({ kind: "unsub", id: "tile" }));
    ws.emit({ kind: "data", id: "tile", b64: btoa("X"), end: 8 });
    expect(freshCb).not.toHaveBeenCalled();
    ws.emit({ kind: "data", id: "tile", b64: btoa("HISTORYX"), end: 8, replay: true });
    expect(freshCb).toHaveBeenCalledTimes(1);
    expect(freshCb).toHaveBeenCalledWith(expect.objectContaining({ id: "tile", b64: btoa("HISTORYX") }));
  });

  it("releases a pre-spawn subscription on an empty replay boundary", async () => {
    const t = makeTransport(makeFetch(() => jsonResponse({})));
    const cb = vi.fn();
    await t.subscribe("pty:data:opening", cb);
    const ws = FakeWebSocket.instances[0];
    ws.open();
    ws.emit({ kind: "data", id: "opening", b64: "", end: 0, replay: true });
    ws.emit({ kind: "data", id: "opening", b64: btoa("ready"), end: 5 });
    expect(cb).toHaveBeenLastCalledWith(expect.objectContaining({ id: "opening", b64: btoa("ready") }));
  });

  it("keeps the mounted terminal cursor across replay on socket reconnect", async () => {
    vi.useFakeTimers();
    try {
      const t = makeTransport(makeFetch(() => jsonResponse({})), 10);
      const cb = vi.fn();
      await t.subscribe("pty:data:tile-1", cb);
      const first = FakeWebSocket.instances[0];
      first.open();
      first.emit({ kind: "data", id: "tile-1", b64: btoa("history"), end: 7, replay: true });
      first.emit({ kind: "data", id: "tile-1", b64: btoa("A"), end: 8 });
      first.drop();
      vi.advanceTimersByTime(10);
      const second = FakeWebSocket.instances[1];
      second.open();
      second.emit({ kind: "data", id: "tile-1", b64: btoa("historyAB"), end: 9, replay: true });
      expect(cb.mock.calls.map(([payload]) => atob(payload.b64))).toEqual(["history", "A", "B"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not apply a skipped live range and asks the runtime to resnapshot", async () => {
    const t = makeTransport(makeFetch(() => jsonResponse({})));
    const cb = vi.fn();
    await t.subscribe("pty:data:tile", cb);
    const ws = FakeWebSocket.instances[0];
    ws.open();
    ws.emit({ kind: "data", id: "tile", b64: btoa("A"), end: 1, replay: true });
    ws.emit({ kind: "data", id: "tile", b64: btoa("C"), end: 4 });
    expect(cb).toHaveBeenCalledTimes(1);
    expect(atob(cb.mock.calls[0][0].b64)).toBe("A");
    expect(ws.sent).toContain(JSON.stringify({ kind: "resync", id: "tile" }));
    ws.emit({ kind: "data", id: "tile", b64: btoa("AXYC"), end: 4, replay: true });
    expect(cb).toHaveBeenCalledTimes(2);
    expect(atob(cb.mock.calls[1][0].b64)).toBe("XYC");
  });

  it("replaces the screen when a replay snapshot starts after the cursor", async () => {
    const t = makeTransport(makeFetch(() => jsonResponse({})));
    const cb = vi.fn();
    await t.subscribe("pty:data:tile", cb);
    const ws = FakeWebSocket.instances[0];
    ws.open();
    ws.emit({ kind: "data", id: "tile", b64: btoa("A"), end: 1, replay: true });
    ws.emit({ kind: "resync", id: "tile", end: 100, replay: true });
    ws.emit({ kind: "data", id: "tile", b64: btoa("WXYZ"), end: 100, replay: true });
    expect(atob(cb.mock.calls[1][0].b64)).toBe("\u001bcWXYZ");
    ws.emit({ kind: "data", id: "tile", b64: btoa("Q"), end: 101 });
    expect(atob(cb.mock.calls[2][0].b64)).toBe("Q");
  });

  it("accepts an initial rolled-buffer replay without resetting an empty cursor", async () => {
    const t = makeTransport(makeFetch(() => jsonResponse({})));
    const cb = vi.fn();
    await t.subscribe("pty:data:tile", cb);
    const ws = FakeWebSocket.instances[0];
    ws.open();
    ws.emit({ kind: "data", id: "tile", b64: btoa("WXYZ"), end: 100, replay: true });
    expect(atob(cb.mock.calls[0][0].b64)).toBe("WXYZ");
  });

  /**
   * Old client fixture: the transport at baseline 1a5b074. Unknown kinds are
   * ignored. A data frame with no `end` is written and does not move the cursor.
   * A data frame with `end` is appended, including when it starts past the cursor.
   * Rolled-history recovery is compatible only because the runtime sends RIS in
   * that no-`end` frame before the tail. `kind: "resync"` alone does not reset.
   */
  function applyBaselineClient(
    state: { seen: number; written: string[] },
    frame: { kind?: string; b64?: string; end?: number },
  ): void {
    if (frame.kind !== "data" || typeof frame.b64 !== "string") return;
    const bytes = atob(frame.b64);
    if (typeof frame.end !== "number") {
      state.written.push(bytes);
      return;
    }
    if (frame.end <= state.seen) return;
    const start = frame.end - bytes.length;
    state.written.push(bytes.slice(Math.max(0, state.seen - start)));
    state.seen = frame.end;
  }

  it("old client resets from a no-cursor prefix instead of appending a rolled tail", () => {
    const state = { seen: 1, written: ["A"] };
    applyBaselineClient(state, { kind: "resync", end: 100 });
    applyBaselineClient(state, { kind: "data", b64: btoa("\u001bc") });
    applyBaselineClient(state, { kind: "data", b64: btoa("WXYZ"), end: 100, replay: true } as {
      kind: string;
      b64: string;
      end: number;
    });
    expect(state.written.join("")).toBe("A\u001bcWXYZ");
    expect(state.seen).toBe(100);
    const corrupted = { seen: 1, written: ["A"] };
    applyBaselineClient(corrupted, { kind: "data", b64: btoa("WXYZ"), end: 100 });
    expect(corrupted.written.join("")).toBe("AWXYZ");
  });

  it("writes a reset prefix that has no cursor without moving the byte cursor", async () => {
    const t = makeTransport(makeFetch(() => jsonResponse({})));
    const cb = vi.fn();
    await t.subscribe("pty:data:tile", cb);
    const ws = FakeWebSocket.instances[0];
    ws.open();
    ws.emit({ kind: "data", id: "tile", b64: btoa("A"), end: 1, replay: true });
    ws.emit({ kind: "data", id: "tile", b64: btoa("\u001bc") });
    ws.emit({ kind: "data", id: "tile", b64: btoa("Q"), end: 2 });
    expect(cb.mock.calls.map(([payload]) => atob(payload.b64))).toEqual(["A", "\u001bc", "Q"]);
  });

  it("reconnects when one skipped live range is followed by exit", async () => {
    vi.useFakeTimers();
    try {
      const t = makeTransport(makeFetch(() => jsonResponse({})), 10);
      const data = vi.fn();
      const exited = vi.fn();
      await t.subscribe("pty:data:tile", data);
      await t.subscribe("pty:exit:tile", exited);
      const first = FakeWebSocket.instances[0];
      first.open();
      first.emit({ kind: "data", id: "tile", b64: btoa("A"), end: 1, replay: true });
      first.emit({ kind: "data", id: "tile", b64: btoa("C"), end: 4 });
      expect(first.sent).toContain(JSON.stringify({ kind: "resync", id: "tile" }));
      first.emit({ kind: "exit", id: "tile" });
      expect(exited).not.toHaveBeenCalled();
      expect(data).toHaveBeenCalledTimes(1);
      expect(first.readyState).toBe(3);
      await vi.advanceTimersByTimeAsync(10);
      expect(FakeWebSocket.instances).toHaveLength(2);
      const second = FakeWebSocket.instances[1];
      second.open();
      second.emit({ kind: "data", id: "tile", b64: btoa("AXYC"), end: 4, replay: true });
      second.emit({ kind: "exit", id: "tile" });
      expect(data.mock.calls.map(([payload]) => atob(payload.b64))).toEqual(["A", "XYC"]);
      expect(exited).toHaveBeenCalledTimes(1);
      t.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a missing stream when exit still follows a reconnect with no replay", async () => {
    vi.useFakeTimers();
    try {
      const t = makeTransport(makeFetch(() => jsonResponse({})), 10);
      const data = vi.fn();
      const exited = vi.fn();
      await t.subscribe("pty:data:tile", data);
      await t.subscribe("pty:exit:tile", exited);
      const first = FakeWebSocket.instances[0];
      first.open();
      first.emit({ kind: "data", id: "tile", b64: btoa("A"), end: 1, replay: true });
      first.emit({ kind: "data", id: "tile", b64: btoa("C"), end: 4 });
      first.emit({ kind: "exit", id: "tile" });
      await vi.advanceTimersByTimeAsync(10);
      const second = FakeWebSocket.instances[1];
      second.open();
      second.emit({ kind: "exit", id: "tile" });
      expect(data.mock.calls.map(([payload]) => atob(payload.b64))).toEqual([
        "A",
        "\r\n[terminal output missing]\r\n",
      ]);
      expect(exited).toHaveBeenCalledTimes(1);
      expect(FakeWebSocket.instances).toHaveLength(2);
      t.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reconnects when a second skipped live range arrives before a resnapshot", async () => {
    vi.useFakeTimers();
    try {
      const t = makeTransport(makeFetch(() => jsonResponse({})), 10);
      await t.subscribe("pty:data:tile", vi.fn());
      const first = FakeWebSocket.instances[0];
      first.open();
      first.emit({ kind: "data", id: "tile", b64: btoa("A"), end: 1, replay: true });
      first.emit({ kind: "data", id: "tile", b64: btoa("C"), end: 4 });
      first.emit({ kind: "data", id: "tile", b64: btoa("D"), end: 5 });
      expect(first.readyState).toBe(3);
      await vi.advanceTimersByTimeAsync(10);
      expect(FakeWebSocket.instances).toHaveLength(2);
      t.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reconnects after a drop and keeps delivering to the same topic callbacks", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = makeFetch(() => jsonResponse({}));
      const t = makeTransport(fetchMock, 10);

      const cb = vi.fn();
      await t.subscribe("pty:data:tile-1", cb);
      const first = FakeWebSocket.instances[0];
      first.open();
      first.emit({ kind: "data", id: "tile-1", b64: "YQ==" });
      expect(cb).toHaveBeenCalledTimes(1);

      first.drop();
      expect(FakeWebSocket.instances).toHaveLength(1);
      vi.advanceTimersByTime(10);
      expect(FakeWebSocket.instances).toHaveLength(2);

      const second = FakeWebSocket.instances[1];
      second.open();
      second.emit({ kind: "data", id: "tile-1", b64: "Yg==" });
      // The persisted topic map means the reopened socket delivers without re-subscribing.
      expect(cb).toHaveBeenCalledTimes(2);
      expect(cb).toHaveBeenLastCalledWith(expect.objectContaining({ id: "tile-1", b64: "Yg==" }));
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("WsHub — daemon subscription (kind:sub)", () => {
  it("sends sub with current pty:data ids on open", async () => {
    const fetchMock = makeFetch(() => jsonResponse({}));
    const t = makeTransport(fetchMock);
    await t.subscribe("pty:data:tile-1", vi.fn());
    await t.subscribe("pty:data:tile-2", vi.fn());
    // non-pty topic must not appear in ids
    await t.subscribe("kanban:route", vi.fn());
    const ws = FakeWebSocket.instances[0];
    ws.open();
    expect(ws.sent[0]).toBe(
      JSON.stringify({ kind: "sub", ids: ["tile-1", "tile-2"], flowVersion: 1 }),
    );
    t.dispose();
  });

  it("sends empty ids on open when no pty:data topics (not legacy silence)", async () => {
    const fetchMock = makeFetch(() => jsonResponse({}));
    const t = makeTransport(fetchMock);
    await t.subscribe("kanban:route", vi.fn());
    const ws = FakeWebSocket.instances[0];
    ws.open();
    expect(ws.sent[0]).toBe(JSON.stringify({ kind: "sub", ids: [], flowVersion: 1 }));
    t.dispose();
  });

  it("sends sub before queued acks on open", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = makeFetch(() => jsonResponse({}));
      const t = makeTransport(fetchMock, 10);
      // Queue ack before any subscribe opens the socket via reconnect path
      await t.call("pty_ack", { id: "early" });
      vi.advanceTimersByTime(10);
      // Also subscribe so open has a non-empty sub set
      await t.subscribe("pty:data:tile-1", vi.fn());
      const ws = FakeWebSocket.instances[0];
      ws.open();
      expect(ws.sent[0]).toBe(JSON.stringify({ kind: "sub", ids: ["tile-1"], flowVersion: 1 }));
      expect(ws.sent[1]).toBe(JSON.stringify({ id: "early", kind: "ack" }));
      t.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("coalesces topic churn into one sub send via microtask", async () => {
    const fetchMock = makeFetch(() => jsonResponse({}));
    const t = makeTransport(fetchMock);
    const hub = t.getHubForTesting();
    // Sync hub.subscribe — await on HttpTransport.subscribe would flush microtasks between calls.
    hub.subscribe("pty:data:a", vi.fn());
    const ws = FakeWebSocket.instances[0];
    ws.open();
    expect(ws.sent).toEqual([JSON.stringify({ kind: "sub", ids: ["a"], flowVersion: 1 })]);
    ws.sent.length = 0;

    // Multiple sync subscribe/unsubscribe — one microtask flush
    const stopB = hub.subscribe("pty:data:b", vi.fn());
    const stopC = hub.subscribe("pty:data:c", vi.fn());
    stopB();
    await Promise.resolve(); // flush microtask
    // Final set: a + c (b unsubscribed before the single microtask ran)
    expect(ws.sent).toHaveLength(1);
    const parsed = JSON.parse(ws.sent[0]) as { kind: string; ids: string[]; flowVersion?: number };
    expect(parsed.kind).toBe("sub");
    expect(parsed.flowVersion).toBe(1);
    expect(parsed.ids.sort()).toEqual(["a", "c"]);
    stopC();
    t.dispose();
  });

  it("resends full sub set on reconnect", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = makeFetch(() => jsonResponse({}));
      const t = makeTransport(fetchMock, 10);
      await t.subscribe("pty:data:tile-1", vi.fn());
      await t.subscribe("pty:data:tile-2", vi.fn());
      const first = FakeWebSocket.instances[0];
      first.open();
      expect(first.sent[0]).toBe(
        JSON.stringify({ kind: "sub", ids: ["tile-1", "tile-2"], flowVersion: 1 }),
      );

      first.drop();
      vi.advanceTimersByTime(10);
      const second = FakeWebSocket.instances[1];
      second.open();
      expect(second.sent[0]).toBe(
        JSON.stringify({ kind: "sub", ids: ["tile-1", "tile-2"], flowVersion: 1 }),
      );
      t.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("browserEndpoints", () => {
  it("derives a ws:// URL from the page host and a relative http base", () => {
    const original = (globalThis as { location?: unknown }).location;
    (globalThis as { location?: unknown }).location = { protocol: "http:", host: "127.0.0.1:1420" };
    try {
      const ep = browserEndpoints();
      expect(ep.httpBase).toBe("");
      expect(ep.wsUrl).toBe(`ws://127.0.0.1:1420${WS_PATH}`);
    } finally {
      (globalThis as { location?: unknown }).location = original;
    }
  });

  it("prefixes HTTP and WS routes at the Tailnet `/chat/` mount", () => {
    const original = (globalThis as { location?: unknown }).location;
    (globalThis as { location?: unknown }).location = {
      protocol: "https:",
      host: "meridian.tailnet.ts.net",
      hostname: "meridian.tailnet.ts.net",
      pathname: "/chat/",
    };
    try {
      const ep = browserEndpoints();
      expect(ep.httpBase).toBe("/chat");
      expect(ep.wsUrl).toBe(`wss://meridian.tailnet.ts.net/chat${WS_PATH}`);
    } finally {
      (globalThis as { location?: unknown }).location = original;
    }
  });

  it("upgrades to wss:// under https", () => {
    const original = (globalThis as { location?: unknown }).location;
    (globalThis as { location?: unknown }).location = { protocol: "https:", host: "meridian.local" };
    try {
      expect(browserEndpoints().wsUrl).toBe(`wss://meridian.local${WS_PATH}`);
    } finally {
      (globalThis as { location?: unknown }).location = original;
    }
  });
});

describe("HttpTransport — cookie requests and socket tickets", () => {
  /** A Bridge that hands out tickets t1, t2, … while `signedIn`. */
  function bridge() {
    const state = { signedIn: true, tickets: 0, asked: [] as string[] };
    const fetchImpl = vi.fn(async (url: string, _init: RequestInit) => {
      state.asked.push(url);
      if (url === "/sign-in") { state.signedIn = true; return Response.json({ ok: true }); }
      if (!state.signedIn) return Response.json({ error: "Unauthorized" }, { status: 401 });
      return Response.json(url === "/ws-ticket" ? { ticket: `t${++state.tickets}`, expiresInMs: 30_000 } : []);
    });
    const make = () => new HttpTransport({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      WebSocketCtor: FakeWebSocket as unknown as NonNullable<HttpTransportOptions["WebSocketCtor"]>,
      endpoints: { httpBase: "", wsUrl: `ws://localhost${WS_PATH}` },
      reconnectMs: 10,
    });
    return { state, fetchImpl, make };
  }
  const settle = () => vi.advanceTimersByTimeAsync(0);
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(async () => {
    vi.useRealTimers();
    await checkSession((async () => Response.json({ sessions: [] })) as typeof fetch);
  });

  it("sends the browser's cookie and no credential of its own", async () => {
    const { fetchImpl, make } = bridge();
    const t = make();
    await t.call("projects_list");
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("/projects");
    expect(init.credentials).toBe("same-origin");
    expect(new Headers(init.headers).has("authorization")).toBe(false);
    t.dispose();
  });

  it("opens the socket with a ticket, and every reopen with a new one", async () => {
    const { fetchImpl, make } = bridge();
    const t = make();
    await t.subscribe("pty:data:1", vi.fn());
    await t.subscribe("pty:data:2", vi.fn());
    await settle();
    // One socket for both, opened once its ticket was there.
    expect(fetchImpl.mock.calls.map(([url, init]) => [url, init.method, init.credentials])).toEqual([["/ws-ticket", "POST", "same-origin"]]);
    expect(FakeWebSocket.instances.map((ws) => ws.url)).toEqual([`ws://localhost${WS_PATH}?ticket=t1&scoped=1`]);
    FakeWebSocket.instances[0]!.open();
    FakeWebSocket.instances[0]!.drop();
    await vi.advanceTimersByTimeAsync(10);
    expect(FakeWebSocket.instances[1]!.url).toBe(`ws://localhost${WS_PATH}?ticket=t2&scoped=1`);
    t.dispose();
  });

  it("tries again on the backoff when no ticket could be had", async () => {
    const { fetchImpl, make } = bridge();
    fetchImpl.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const t = make();
    await t.subscribe("pty:data:1", vi.fn());
    await settle();
    expect(FakeWebSocket.instances).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(10);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(isSignedOut()).toBe(false);
    t.dispose();
  });

  it("opens nothing when it was disposed while waiting for the ticket", async () => {
    const t = bridge().make();
    await t.subscribe("pty:data:1", vi.fn());
    t.dispose();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  it("asks for a sign-in when the session behind the socket ends, and reopens after it", async () => {
    const { state, fetchImpl, make } = bridge();
    const t = make();
    await t.subscribe("pty:data:1", vi.fn());
    await settle();
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    state.signedIn = false;
    ws.readyState = 3;
    ws.onclose?.({ code: WS_SESSION_ENDED });
    await settle();
    expect(isSignedOut()).toBe(true);
    await vi.advanceTimersByTimeAsync(30);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(await signInWithCode("ABCD-EFGH", fetchImpl as unknown as typeof fetch)).toBeNull();
    await vi.advanceTimersByTimeAsync(100);
    expect(FakeWebSocket.instances).toHaveLength(2);
    t.dispose();
  });

  it("goes on by itself when only the old session ended and this browser is signed in again", async () => {
    const t = bridge().make();
    await t.subscribe("pty:data:1", vi.fn());
    await settle();
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    ws.readyState = 3;
    ws.onclose?.({ code: WS_SESSION_ENDED });
    await vi.advanceTimersByTimeAsync(10);
    expect(isSignedOut()).toBe(false);
    expect(FakeWebSocket.instances).toHaveLength(2);
    t.dispose();
  });
});

describe("retired Arbor routes", () => {
  it("rejects retired commands and subscriptions without requests", async () => {
    const fetchMock = makeFetch(() => jsonResponse({}));
    const t = makeTransport(fetchMock);
    for (const command of [
      "get_snapshot", "slack_send", "board_set_status",
      // Stage 0 UI-3: routes with no non-test UI caller, dropped from HTTP_ROUTES.
      "pty_send_submit", "daemon_shutdown", "pty_read_tail", "pty_list_tiles",
      "kanban_load", "kanban_save", "specialists_list", "model_toggles_get", "model_toggles_set",
      "opencode_models", "projects_set_fleet", "projects_upsert", "get_folder_status",
      "artifacts_open_docx", "artifacts_reveal", "vault_search", "specialist_set_harnesses",
      "kanban_prepare_run", "kanban_run_result", "kanban_capture_result",
      "artifacts_promote", "artifacts_list", "artifacts_read",
    ]) {
      await expect(t.call(command)).rejects.toThrow();
    }
    expect(fetchMock).not.toHaveBeenCalled();
    t.dispose();
  });
});

describe("F-E viewer ownership", () => {
  it("attaches the viewer identity to every write path", async () => {
    const { getViewerId, clearViewerIdForTesting } = await import("../mc/viewerOwnership");
    clearViewerIdForTesting();
    try {
      const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
      const fetchMock = makeFetch(() => jsonResponse({ ok: true }));
      fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
        seen.push({ url, body: JSON.parse(init.body as string) });
        return jsonResponse({ ok: true });
      });
      const t = makeTransport(fetchMock);
      await t.call("pty_write", { id: "a", data: "hi" });
      await t.call("pty_resize", { id: "a", rows: 24, cols: 80 });
      await t.call("pty_start", { id: "a" });
      t.dispose();
      expect(seen.map((s) => s.url)).toEqual(["/pty/write", "/pty/resize", "/pty/start"]);
      const viewer = getViewerId();
      for (const { body } of seen) {
        expect(body.viewer).toBe(viewer);
      }
    } finally {
      clearViewerIdForTesting();
    }
  });

  it("attaches the viewer to pty_start so the spawner owns its tile", async () => {
    const { getViewerId, clearViewerIdForTesting } = await import("../mc/viewerOwnership");
    clearViewerIdForTesting();
    try {
      const fetchMock = makeFetch(() => jsonResponse("tile-9"));
      const t = makeTransport(fetchMock);
      await t.call("pty_start", {
        id: "tile-9",
        program: "codex",
        cwd: "C:/fixture",
        model: "",
        effort: "",
        permissionMode: "",
        resume: "",
        rows: 24,
        cols: 80,
        kickoff: "",
      });
      t.dispose();
      const init = fetchMock.mock.calls[0][1];
      const body = JSON.parse(init.body as string);
      expect(body.viewer).toBe(getViewerId());
    } finally {
      clearViewerIdForTesting();
    }
  });

  it("never overrides an explicit viewer on write paths", async () => {
    const fetchMock = makeFetch(() => jsonResponse({ ok: true }));
    const t = makeTransport(fetchMock);
    await t.call("pty_write", { id: "a", data: "hi", viewer: "viewer-explicit" });
    t.dispose();
    const init = fetchMock.mock.calls[0][1];
    expect(JSON.parse(init.body as string).viewer).toBe("viewer-explicit");
  });

  it("stamps the negotiated protocol version on every write", async () => {
    const { VIEWER_PROTOCOL_VERSION } = await import("../mc/viewerOwnership");
    const fetchMock = makeFetch(() => jsonResponse({ ok: true }));
    const t = makeTransport(fetchMock);
    await t.call("pty_write", { id: "a", data: "hi" });
    await t.call("pty_resize", { id: "a", rows: 24, cols: 80 });
    await t.call("pty_start", { id: "a" });
    t.dispose();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const [, init] of fetchMock.mock.calls) {
      const body = JSON.parse((init as RequestInit).body as string);
      expect(body.viewer_version).toBe(VIEWER_PROTOCOL_VERSION);
    }
  });

  it("notifies reconnect listeners on reopen but not on first open", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = makeFetch(() => jsonResponse({}));
      const t = makeTransport(fetchMock, 10);
      const fired: number[] = [];
      const stop = t.addReconnectListener(() => {
        fired.push(FakeWebSocket.instances.length);
      });
      await t.subscribe("pty:data:tile-1", vi.fn());
      const first = FakeWebSocket.instances[0];
      first.open();
      expect(fired).toHaveLength(0);

      first.drop();
      vi.advanceTimersByTime(10);
      const second = FakeWebSocket.instances[1];
      second.open();
      expect(fired).toEqual([2]);

      stop();
      second.drop();
      vi.advanceTimersByTime(100);
      FakeWebSocket.instances[2].open();
      expect(fired).toEqual([2]);
      t.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("routes the ownership commands to the daemon twins", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const fetchMock = makeFetch(() => jsonResponse({ ok: true }));
    fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      calls.push({ url, body: init.body ? JSON.parse(init.body as string) : undefined });
      if (url.startsWith("/pty/owner")) return jsonResponse({ owner: null, epoch: 0, version: 1 });
      return jsonResponse({ ok: true, owner: "viewer-a", epoch: 1, version: 1 });
    });
    const t = makeTransport(fetchMock);
    const claimed = await t.call("pty_claim", {
      id: "tile-1",
      viewer: "viewer-a",
      version: 1,
      takeover: false,
    });
    expect(claimed).toMatchObject({ owner: "viewer-a", epoch: 1 });
    await expect(t.call("pty_release", { id: "tile-1", viewer: "viewer-a" })).resolves.toBeUndefined();
    const owner = await t.call("pty_owner", { id: "tile-1" });
    expect(owner).toMatchObject({ owner: null, version: 1 });
    t.dispose();
    expect(calls.map((c) => c.url)).toEqual(["/pty/claim", "/pty/release", "/pty/owner?id=tile-1"]);
    expect(calls[0].body).toEqual({ id: "tile-1", viewer: "viewer-a", version: 1, takeover: false });
  });
});

describe("WsHub — one quick reopen after a blip", () => {
  const BASE = 1_000;

  function makeHub(opts: { visible?: () => boolean; random?: () => number } = {}): WsHub {
    return new WsHub(
      "ws://localhost/termhost-ws",
      () => FakeWebSocket as never,
      BASE,
      opts.visible ?? (() => true),
      opts.random ?? (() => 0),
    );
  }

  /** A hub with one terminal subscribed and its first socket open for `openForMs`. */
  function hubWithOpenSocket(openForMs: number, opts: Parameters<typeof makeHub>[0] = {}): WsHub {
    const hub = makeHub(opts);
    hub.subscribe("pty:data:1", vi.fn());
    FakeWebSocket.instances[0].open();
    vi.advanceTimersByTime(openForMs);
    return hub;
  }

  /**
   * Drops the newest socket, then steps the clock one millisecond at a time and reports when each new
   * socket is made. `onSocket` plays the far end: refuse it, or accept it and drop it again.
   */
  function reopenTimes(forMs: number, onSocket: (ws: FakeWebSocket) => void): number[] {
    const times: number[] = [];
    let known = FakeWebSocket.instances.length;
    FakeWebSocket.instances.at(-1)!.drop();
    for (let ms = 1; ms <= forMs; ms++) {
      vi.advanceTimersByTime(1);
      while (FakeWebSocket.instances.length > known) {
        times.push(ms);
        onSocket(FakeWebSocket.instances[known++]);
      }
    }
    return times;
  }

  const refuse = (ws: FakeWebSocket) => ws.drop();

  beforeEach(() => {
    FakeWebSocket.reset();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps each tile's cursor through a quick reopen mid-flood and delivers every byte once", () => {
    const hub = makeHub();
    const busy = vi.fn();
    const quiet = vi.fn();
    hub.subscribe("pty:data:busy", busy);
    hub.subscribe("pty:data:quiet", quiet);
    const first = FakeWebSocket.instances[0];
    first.open();
    first.emit({ kind: "data", id: "busy", b64: "", end: 0, replay: true });
    first.emit({ kind: "data", id: "quiet", b64: btoa("ok"), end: 2, replay: true });
    vi.advanceTimersByTime(BACKOFF_STABLE_MS);

    const chunk = 4096;
    let stream = "";
    for (let i = 0; i < 64; i++) {
      const bytes = String.fromCharCode(128 + i).repeat(chunk);
      stream += bytes;
      first.emit({ kind: "data", id: "busy", b64: btoa(bytes), end: stream.length });
    }
    first.drop();
    vi.advanceTimersByTime(QUICK_RECONNECT_MS);
    const second = FakeWebSocket.instances[1];
    second.open();
    // The replay window rolled by one chunk while disconnected. Only its tail is new.
    const missing = "x".repeat(chunk);
    const end = stream.length + missing.length;
    second.emit({ kind: "data", id: "busy", b64: btoa(stream.slice(chunk) + missing), end, replay: true });
    second.emit({ kind: "data", id: "quiet", b64: btoa("ok"), end: 2, replay: true });
    second.emit({ kind: "data", id: "quiet", b64: btoa("!"), end: 3 });
    second.emit({ kind: "data", id: "busy", b64: btoa("."), end: end + 1 });

    expect(busy.mock.calls.map(([frame]) => atob(frame.b64)).join("")).toBe(stream + missing + ".");
    expect(quiet.mock.calls.map(([frame]) => atob(frame.b64)).join("")).toBe("ok!");
    hub.dispose();
  });

  it("posts input during the socket gap exactly once and never resends it on quick reopen", async () => {
    const fetchMock = makeFetch(() => jsonResponse({ ok: true }));
    const transport = makeTransport(fetchMock, BASE);
    await transport.subscribe("pty:data:tile", vi.fn());
    const first = FakeWebSocket.instances[0];
    first.open();
    vi.advanceTimersByTime(BACKOFF_STABLE_MS);
    first.drop();

    const writes = () => fetchMock.mock.calls.map(([url, init]) => {
      const { id, data } = JSON.parse(String(init.body));
      return [url, id, data];
    });
    await transport.call("pty_write", { id: "tile", data: "a" });
    expect(writes()).toEqual([["/pty/write", "tile", "a"]]);
    vi.advanceTimersByTime(QUICK_RECONNECT_MS + QUICK_RECONNECT_JITTER_MS);
    const second = FakeWebSocket.instances[1];
    await transport.call("pty_write", { id: "tile", data: "b" });
    second.open();
    second.emit({ kind: "data", id: "tile", b64: btoa("ab"), end: 2, replay: true });
    vi.advanceTimersByTime(BASE);
    expect(writes()).toEqual([["/pty/write", "tile", "a"], ["/pty/write", "tile", "b"]]);
    transport.dispose();
  });

  it("reopens a socket that had been healthy after the quick delay, and resubscribes as any reopen does", () => {
    const hub = hubWithOpenSocket(BACKOFF_STABLE_MS, { random: () => 0.5 });
    const reconnected = vi.fn();
    hub.addReconnectListener(reconnected);
    const delay = QUICK_RECONNECT_MS + QUICK_RECONNECT_JITTER_MS / 2;

    FakeWebSocket.instances[0].drop();
    vi.advanceTimersByTime(delay - 1);
    expect(FakeWebSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeWebSocket.instances).toHaveLength(2);
    // The quick reopen spends no backoff step: a failure after it starts from the first one.
    expect(hub.currentBackoff()).toBe(BASE);

    const second = FakeWebSocket.instances[1];
    second.open();
    expect(JSON.parse(second.sent[0])).toEqual({ kind: "sub", ids: ["1"], flowVersion: 1 });
    // Tiles are told to check who owns the terminal, exactly once, as after a backoff reopen.
    expect(reconnected).toHaveBeenCalledTimes(1);
    hub.dispose();
  });

  it("adds exactly one attempt when the far end stays down, then follows the backoff unchanged", () => {
    // Today's schedule: a socket that had not yet proved itself drops and every reopen is refused.
    const unproven = hubWithOpenSocket(BACKOFF_STABLE_MS - 1);
    const backoffOnly = reopenTimes(32_000, refuse);
    expect(backoffOnly).toEqual([1_000, 3_000, 7_000, 15_000, 31_000]);
    unproven.dispose();

    FakeWebSocket.reset();
    hubWithOpenSocket(BACKOFF_STABLE_MS);
    const withQuick = reopenTimes(32_000, refuse);
    expect(withQuick).toEqual([QUICK_RECONNECT_MS, ...backoffOnly.map((ms) => ms + QUICK_RECONNECT_MS)]);
  });

  it("gives no quick reopen to a socket that is accepted and dropped again", () => {
    // A Bridge whose Runtime is down accepts the socket and closes it at once.
    hubWithOpenSocket(BACKOFF_STABLE_MS);
    const acceptThenDrop = (ws: FakeWebSocket) => {
      ws.open();
      ws.drop();
    };
    const times = reopenTimes(32_000, acceptThenDrop);
    expect(times).toEqual([50, 1_050, 3_050, 7_050, 15_050, 31_050]);
  });

  it("is quick again only after the reopened socket has itself stayed open long enough", () => {
    const hub = hubWithOpenSocket(BACKOFF_STABLE_MS);
    const stay = (ws: FakeWebSocket) => ws.open();
    expect(reopenTimes(200, stay)).toEqual([QUICK_RECONNECT_MS]);

    // Dropped again inside the stable window: the backoff, one step at a time, as before.
    vi.advanceTimersByTime(BACKOFF_STABLE_MS - 201);
    expect(reopenTimes(1_500, stay)).toEqual([1_000]);
    expect(reopenTimes(2_500, stay)).toEqual([2_000]);

    // Open long enough: the backoff is back at its start and the next drop is quick.
    vi.advanceTimersByTime(BACKOFF_STABLE_MS);
    expect(hub.currentBackoff()).toBe(BASE);
    expect(reopenTimes(200, stay)).toEqual([QUICK_RECONNECT_MS]);
    hub.dispose();
  });

  it("leaves a hidden page on the backoff alone", () => {
    const hub = hubWithOpenSocket(BACKOFF_STABLE_MS, { visible: () => false });
    expect(reopenTimes(32_000, refuse)).toEqual([1_000, 3_000, 7_000, 15_000, 31_000]);
    // The person coming back still reopens at once, as before.
    const before = FakeWebSocket.instances.length;
    hub.wake();
    expect(FakeWebSocket.instances).toHaveLength(before + 1);
    hub.dispose();
  });

  it("spreads the quick reopen so tabs that lose one link do not reopen together", () => {
    const delays: number[] = [];
    for (let tab = 0; tab < 20; tab++) {
      FakeWebSocket.reset();
      const hub = hubWithOpenSocket(BACKOFF_STABLE_MS, { random: () => tab / 20 });
      delays.push(reopenTimes(200, (ws) => ws.open())[0]);
      hub.dispose();
    }
    expect(new Set(delays).size).toBe(20);
    expect(Math.min(...delays)).toBe(QUICK_RECONNECT_MS);
    expect(Math.max(...delays)).toBeLessThan(QUICK_RECONNECT_MS + QUICK_RECONNECT_JITTER_MS);

    // The real source of randomness stays inside the same window.
    for (let i = 0; i < 50; i++) {
      FakeWebSocket.reset();
      const hub = new WsHub("ws://localhost/termhost-ws", () => FakeWebSocket as never, BASE, () => true);
      hub.subscribe("pty:data:1", vi.fn());
      FakeWebSocket.instances[0].open();
      vi.advanceTimersByTime(BACKOFF_STABLE_MS);
      const [at] = reopenTimes(200, (ws) => ws.open());
      expect(at).toBeGreaterThanOrEqual(QUICK_RECONNECT_MS);
      expect(at).toBeLessThan(QUICK_RECONNECT_MS + QUICK_RECONNECT_JITTER_MS);
      hub.dispose();
    }
  });

  it("opens at once, and only once, when the person returns during the quick wait", () => {
    const hub = hubWithOpenSocket(BACKOFF_STABLE_MS, { random: () => 0.99 });
    FakeWebSocket.instances[0].drop();
    vi.advanceTimersByTime(10);
    hub.wake();
    expect(FakeWebSocket.instances).toHaveLength(2);
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(2);
    hub.dispose();
  });

  it("does not reopen a hub that was disposed while its socket was healthy", () => {
    const hub = hubWithOpenSocket(BACKOFF_STABLE_MS);
    hub.dispose();
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });
});
