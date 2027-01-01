import type { IncomingMessage, ServerResponse } from "node:http";
import type { RequestAdmission } from "../auth.js";
import { clearedSessionCookie, type BrowserSessionStore } from "../browser-sessions.js";
import { readBodyBuffer, sendJson } from "../http-util.js";
import type { FeatureContext, FeatureRoute } from "./context.js";

const MAX_BODY_BYTES = 1024;
const NOT_SAVED = "Signed out now, but Meridian could not save that, so it could be signed in again after a restart. Try again.";

/** Which session to end: one by its id, or every one but the caller's. Null when the request says neither, or both. */
function readTarget(body: Buffer): { readonly id: string } | "others" | null {
  let given: { id?: unknown; allOther?: unknown } | null;
  try { given = JSON.parse(body.toString("utf8")) as typeof given; } catch { return null; }
  if (typeof given !== "object" || given === null) return null;
  const { id, allOther } = given;
  if (allOther === true && id === undefined) return "others";
  return typeof id === "string" && id !== "" && allOther === undefined ? { id } : null;
}

/** The signed-in browsers: which there are, signing this one out, and ending the others (`/sessions`, `/sign-out`). */
export function createBrowserSessionsFeature(
  { log }: FeatureContext,
  store: BrowserSessionStore,
  /** Answers a request that may not use the API, like `requireAuth`, and says whose an admitted one is. */
  admit: (req: IncomingMessage, res: ServerResponse) => RequestAdmission,
  isHttps: (req: IncomingMessage) => boolean,
) {
  const list = (current: string | null) => store.list().map((session) => ({ ...session, current: session.id === current }));

  /** False when the session has ended but the file still has it; the answer has then been sent. */
  async function saved(res: ServerResponse, ending: Promise<unknown>): Promise<boolean> {
    try {
      await ending;
      return true;
    } catch (error) {
      log(`[bridge] a browser's sign-out was not saved: ${error instanceof Error ? error.message : String(error)}`);
      sendJson(res, 500, { error: NOT_SAVED });
      return false;
    }
  }

  return {
    async handle(req: IncomingMessage, res: ServerResponse, { method, path }: FeatureRoute): Promise<boolean> {
      const listing = method === "GET" && path === "/sessions";
      const signingOut = method === "POST" && path === "/sign-out";
      const revoking = method === "POST" && path === "/sessions/revoke";
      if (!listing && !signingOut && !revoking) return false;
      const who = admit(req, res);
      if (!who.ok) return true;
      // A page may send the daemon token as well as its cookie. It is that browser all the same.
      const current = who.sessionId ?? store.find(req.headers.cookie);

      if (listing) {
        sendJson(res, 200, { sessions: list(current) });
        return true;
      }

      if (signingOut) {
        // Cleared whatever becomes of the write: this browser asked to be signed out.
        res.setHeader("Set-Cookie", clearedSessionCookie(isHttps(req)));
        if (current === null || await saved(res, store.revoke(current))) sendJson(res, 200, { ok: true });
        return true;
      }

      const body = await readBodyBuffer(req, MAX_BODY_BYTES);
      if (!Buffer.isBuffer(body)) {
        sendJson(res, body.status, { error: body.message });
        return true;
      }
      const target = readTarget(body);
      if (target === null) {
        sendJson(res, 400, { error: "Give either the id of a session or allOther: true." });
        return true;
      }
      if (target !== "others" && target.id === current) res.setHeader("Set-Cookie", clearedSessionCookie(isHttps(req)));
      // A session that is already gone is no error: what was asked for is so, and the list shows it.
      if (await saved(res, target === "others" ? store.revokeOthers(current) : store.revoke(target.id))) {
        sendJson(res, 200, { sessions: list(current) });
      }
      return true;
    },
  };
}
