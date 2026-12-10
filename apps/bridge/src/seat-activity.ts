/**
 * Seat activity for the worker add/prepare/remove flow.
 *
 * A seat's only occupant is its terminal tile, and Windows refuses to delete a
 * folder while a process is running inside it. `ensureIdle` therefore closes
 * every live PTY whose working folder is the seat folder, then waits for the
 * runtime to report them gone, so `git worktree remove` does not fail with
 * "Permission denied" (seen 2026-09-23 removing Workers 1 and 5 with a tile open).
 *
 * The runtime refuses mutations without `X-Meridian-Client` (403), so every call
 * carries the same headers the HTTP proxy injects. A close that the runtime
 * refuses, or a tile that stays listed after the settle window, is an error:
 * proceeding would leave a half-deleted seat, which is the exact failure this
 * module exists to prevent.
 *
 * Idle is proven, not assumed (audit finding 8): a seat may be touched only on
 * a valid session snapshot showing no live tile. A runtime that ANSWERS with a
 * refusal, a server error, or a malformed payload proves nothing — and neither
 * does a transport failure: no network error, reset, refusal, or timeout
 * proves no worker is running. Every one of them fails closed as
 * SeatUnavailableError and no cleanup is authorized. The same standard applies
 * to every re-list during the settle window: a read failure after the close
 * never reads as "stopped". The request deadline covers headers, body and
 * payload validation, so a hung stream cannot hang removal either.
 */

export interface SeatActivityOptions {
  /** Runtime HTTP origin, e.g. http://127.0.0.1:8750. */
  termhostOrigin: string;
  /** Daemon token, sent as a bearer like the proxy does. */
  token: string;
  fetch?: typeof fetch;
  /** How long to wait for closed sessions to disappear. */
  settleMs?: number;
  /** Bound on any single runtime request, so removal can never hang on it. */
  fetchTimeoutMs?: number;
  log?: (line: string) => void;
}

interface SessionRow {
  id?: unknown;
  folder?: unknown;
}

export class SeatBusyError extends Error {
  readonly code = "seat_busy";
  constructor(message: string) {
    super(message);
    this.name = "SeatBusyError";
  }
}

/**
 * The runtime answered but said nothing trustworthy about the seat: a refused
 * request (403/500), a malformed payload, or a timeout. The seat must be
 * treated as neither idle nor closable — the caller refuses to proceed.
 */
export class SeatUnavailableError extends Error {
  readonly code = "seat_unavailable";
  constructor(message: string) {
    super(message);
    this.name = "SeatUnavailableError";
  }
}

export function normalizeSeatFolder(folder: string): string {
  return folder.replace(/\//g, "\\").replace(/[\\]+$/, "").toLowerCase();
}

export function createSeatActivity(options: SeatActivityOptions): {
  ensureIdle(folder: string, harness: string): Promise<void>;
} {
  const doFetch = options.fetch ?? fetch;
  const origin = options.termhostOrigin.replace(/\/+$/, "");
  const settleMs = options.settleMs ?? 5000;
  const fetchTimeoutMs = options.fetchTimeoutMs ?? 5000;
  const log = options.log ?? ((line) => console.log(line));
  const headers = {
    authorization: `Bearer ${options.token}`,
    origin,
    "x-meridian-client": "cockpit",
    "content-type": "application/json",
  };

  /**
   * A runtime request that cannot hang: headers, body read AND payload
   * validation all run under one deadline. The fetch is aborted at the bound,
   * a fetch that ignores the abort signal still loses a race against it, and
   * a body stream that never ends is raced the same way. A rejection caused
   * by OUR bound is a timeout — never anything else.
   */
  async function fetchBounded<T>(
    url: string,
    init: RequestInit,
    consume: (res: Response) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    const abortAt = setTimeout(() => controller.abort(), fetchTimeoutMs);
    let raceHandle: ReturnType<typeof setTimeout> | undefined;
    const timedOut = (): string =>
      `the runtime did not answer within ${fetchTimeoutMs}ms (${url})`;
    try {
      return await Promise.race([
        doFetch(url, { ...init, signal: controller.signal }).then(consume),
        new Promise<never>((_, reject) => {
          raceHandle = setTimeout(
            () => reject(new SeatUnavailableError(timedOut())),
            fetchTimeoutMs + 50,
          );
        }),
      ]);
    } catch (error) {
      if (
        controller.signal.aborted &&
        !(error instanceof SeatUnavailableError)
      ) {
        throw new SeatUnavailableError(timedOut());
      }
      throw error;
    } finally {
      clearTimeout(abortAt);
      if (raceHandle !== undefined) clearTimeout(raceHandle);
    }
  }

  async function liveSessionsIn(folder: string): Promise<string[]> {
    const rows = await fetchBounded(
      `${origin}/pty/list_sessions`,
      { headers },
      async (res): Promise<SessionRow[]> => {
        if (!res.ok) {
          throw new SeatUnavailableError(
            `list_sessions answered ${res.status}; the seat's idle state is not known`,
          );
        }
        let parsed: unknown;
        try {
          parsed = await res.json();
        } catch (error) {
          throw new SeatUnavailableError(
            `list_sessions returned a malformed payload (${error instanceof Error ? error.message : String(error)})`,
          );
        }
        if (!Array.isArray(parsed)) {
          throw new SeatUnavailableError(
            "list_sessions returned a non-array payload",
          );
        }
        for (const row of parsed) {
          if (
            row === null ||
            typeof row !== "object" ||
            typeof (row as SessionRow).id !== "string" ||
            typeof (row as SessionRow).folder !== "string"
          ) {
            throw new SeatUnavailableError(
              "list_sessions returned a malformed session row",
            );
          }
        }
        return parsed as SessionRow[];
      },
    );
    const target = normalizeSeatFolder(folder);
    return rows
      .filter((s) => normalizeSeatFolder(s.folder as string) === target)
      .map((s) => s.id as string);
  }

  return {
    async ensureIdle(folder: string): Promise<void> {
      let ids: string[];
      try {
        ids = await liveSessionsIn(folder);
      } catch (error) {
        // Nothing that failed here proves the seat idle — not a refused or
        // malformed answer, and not a transport failure either. Wrap every
        // shape so the caller sees one fail-closed code.
        const failure =
          error instanceof SeatUnavailableError
            ? error
            : new SeatUnavailableError(
                `the runtime could not confirm the seat is idle (${error instanceof Error ? error.message : String(error)})`,
              );
        log(`[bridge] seat activity: refusing to touch ${folder} — ${failure.message}`);
        throw failure;
      }
      if (ids.length === 0) return;
      log(`[bridge] seat activity: closing ${ids.length} live tile(s) in ${folder} before removal`);
      for (const id of ids) {
        let status = 0;
        let detail = "";
        try {
          const outcome = await fetchBounded(
            `${origin}/pty/close`,
            {
              method: "POST",
              headers,
              body: JSON.stringify({ id }),
            },
            async (res): Promise<{ status: number; detail: string }> => {
              if (res.ok) return { status: res.status, detail: "" };
              const text = (await res.text().catch(() => "")).slice(0, 200);
              return { status: res.status, detail: text };
            },
          );
          status = outcome.status;
          detail = outcome.detail;
        } catch (error) {
          detail = String(error);
        }
        if (status !== 200) {
          throw new SeatBusyError(
            `could not close the tile running in this seat (runtime answered ${status || "no response"}${detail ? `: ${detail}` : ""}); nothing was deleted`,
          );
        }
      }
      const deadline = Date.now() + settleMs;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 150));
        try {
          if ((await liveSessionsIn(folder)).length === 0) return;
        } catch {
          // A failed re-list proves nothing either way — a read failure after
          // the close never reads as "stopped". Keep polling; the deadline
          // below fails closed.
          continue;
        }
      }
      throw new SeatBusyError(
        `the tile in this seat could not be confirmed closed ${settleMs}ms after it was told to close; nothing was deleted, retry in a moment`,
      );
    },
  };
}
