import { PERIODIC_READ_TIMEOUT_MS, browserEndpoints, requestBridge } from "./http";

/** A browser or phone that is signed in to Meridian. */
export interface BrowserSession {
  readonly id: string;
  /** What the browser said it is, such as "Chrome on Windows (this computer)". */
  readonly label: string;
  /** When it signed in, and when it last used Meridian (ISO 8601). */
  readonly createdAt: string;
  readonly lastSeenAt: string;
  /** The browser that asked. */
  readonly current: boolean;
}

function url(path: string): string {
  return `${browserEndpoints().httpBase}/sessions${path}`;
}

function parse(body: unknown): BrowserSession[] {
  const rows = (body as { sessions?: unknown } | null)?.sessions;
  if (!Array.isArray(rows)) throw new Error("The Bridge did not return the signed-in devices.");
  return rows as BrowserSession[];
}

/** Every signed-in browser, the most recently used first. */
export async function getBrowserSessions(): Promise<BrowserSession[]> {
  const res = await requestBridge(url(""), { method: "GET" }, { timeoutMs: PERIODIC_READ_TIMEOUT_MS });
  return parse(await res.json());
}

/** Sign one browser out, or every one but this; answers with those that are left. Rejects with the Bridge's own sentence. */
export async function revokeBrowserSessions(target: { readonly id: string } | { readonly allOther: true }): Promise<BrowserSession[]> {
  const res = await requestBridge(url("/revoke"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(target),
  });
  return parse(await res.json());
}
