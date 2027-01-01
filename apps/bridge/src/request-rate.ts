import type { ServerResponse } from "node:http";
import { sendJson } from "./http-util.js";

/** How many requests of one kind that start a CLI are taken in a minute. */
export const REQUESTS_PER_MINUTE = 60;
const WINDOW_MS = 60_000;

/**
 * Holds back a script or a client that repeats a request without end. Each kind of request is counted apart,
 * over the minute that has just passed. A refused request is not counted, so a caller that keeps trying is
 * let in again as soon as an earlier request is a minute old.
 */
export class RequestRate {
  private readonly taken = new Map<string, number[]>();

  constructor(private readonly limit = REQUESTS_PER_MINUTE, private readonly now: () => number = () => performance.now()) {}

  /** Counts the request and answers 0, or answers how many milliseconds are left until one is taken again. */
  take(kind: string): number {
    const at = this.now();
    const recent = (this.taken.get(kind) ?? []).filter((time) => at - time < WINDOW_MS);
    this.taken.set(kind, recent);
    if (recent.length >= this.limit) return recent[0]! + WINDOW_MS - at;
    recent.push(at);
    return 0;
  }

  /** True when the request was one too many and has been answered with a 429. */
  refuses(res: ServerResponse, kind: string): boolean {
    const wait = Math.ceil(this.take(kind) / 1000);
    if (wait === 0) return false;
    res.setHeader("Retry-After", String(wait));
    sendJson(res, 429, {
      error: `Meridian got ${this.limit} of these requests in the last minute, so it did not carry this one out. Try again in ${wait} second${wait === 1 ? "" : "s"}.`,
    });
    return true;
  }
}
