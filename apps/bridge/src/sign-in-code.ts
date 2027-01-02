/**
 * The code a new browser signs in with. Any program on this computer, another Windows account's too, can reach
 * the Bridge's port and send whatever headers a browser would, so headers prove nothing. What only the person
 * has is this file in their own data folder, or a browser that is signed in already.
 *
 * A code works once. Then, and at every start of the Bridge, there is a new one.
 */
import { randomInt, timingSafeEqual } from "node:crypto";
import { writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import { fromThisComputer } from "./auth.js";

export const SIGN_IN_FILE = "sign-in-code.txt";
/** No letters or digits that are taken for one another. */
const LETTERS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const LENGTH = 8;
const TRIES = 10;
const TRIES_MS = 60_000;
/** How many people on other devices are counted apart at one time. */
export const SIGN_IN_PEOPLE = 64;
const LOGIN_LENGTH = 200;

/** Whose wrong codes are counted together: this computer's, a named person's on other devices, or everybody else's there. */
export type SignInBucket = "local" | "served" | `served:${string}`;

/** The bucket of a request. The name is the one Tailscale Serve puts on it, in place of any the client sent. */
export function signInBucket(req: IncomingMessage): SignInBucket {
  if (fromThisComputer(req)) return "local";
  const login = String(req.headers["tailscale-user-login"] ?? "").trim().toLowerCase().slice(0, LOGIN_LENGTH);
  return login ? `served:${login}` : "served";
}

const plain = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, "");

export type SignInClaim =
  | { readonly status: "ok"; commit(): void; release(): void }
  | { readonly status: "wrong" | "wait" };

export class SignInCode {
  private code = "";
  private claimed = false;
  /** When each bucket's wrong codes of the last minute came. */
  private readonly wrong = new Map<SignInBucket, number[]>();

  constructor(
    private readonly dataDir: string,
    private readonly now: () => number = Date.now,
    private readonly log: (message: string) => void = () => {},
  ) {
    this.renew();
  }

  private renew(): void {
    const letters = Array.from({ length: LENGTH }, () => LETTERS[randomInt(LETTERS.length)]!).join("");
    this.code = `${letters.slice(0, 4)}-${letters.slice(4)}`;
    try {
      writeFileSync(join(this.dataDir, SIGN_IN_FILE), `${this.code}\n\nType this code to sign a browser in to Meridian. It works once; this file then has a new one.\n`, { mode: 0o600 });
    } catch (error) {
      const detail = error && typeof error === "object" && "code" in error && typeof error.code === "string"
        ? error.code
        : "write failed";
      // Never log the code itself; a signed-in browser can still show it.
      this.log(`[bridge] ${SIGN_IN_FILE} could not be written (${detail}); a signed-in browser can still show the current code.`);
    }
  }

  current(): string {
    return this.code;
  }

  /**
   * Claims the current code for one sign-in attempt without replacing it yet.
   *
   * Call `commit()` once the new browser session is saved so the code rotates; call `release()` if saving fails so
   * the same code stays usable. While a claim is in flight, a second attempt with the same code is refused, so two
   * concurrent sign-ins yield at most one session.
   *
   * `wait`: too many wrong codes from this bucket in the last minute, so none of its codes is looked at now.
   *
   * A bucket is forgotten once its wrong codes are a minute old. While there are already as many as are kept,
   * a new name shares the nameless bucket: dropping a live one instead would hand its owner ten new tries, so
   * a program that makes up names could guess without end.
   */
  claim(given: string, bucket: SignInBucket = "local"): SignInClaim {
    const at = this.now();
    for (const [name, times] of this.wrong) {
      const recent = times.filter((time) => at - time < TRIES_MS);
      if (recent.length > 0) this.wrong.set(name, recent);
      else this.wrong.delete(name);
    }
    const counted = bucket.startsWith("served:") && !this.wrong.has(bucket) && this.wrong.size >= SIGN_IN_PEOPLE
      ? "served" : bucket;
    const wrong = this.wrong.get(counted) ?? [];
    if (wrong.length >= TRIES) return { status: "wait" };
    const [have, want] = [Buffer.from(plain(given).padEnd(LENGTH).slice(0, LENGTH + 1)), Buffer.from(plain(this.code))];
    const matched = have.length === want.length && timingSafeEqual(have, want);
    if (!matched || this.claimed) {
      this.wrong.set(counted, [...wrong, at]);
      return { status: "wrong" };
    }
    this.claimed = true;
    let settled = false;
    return {
      status: "ok",
      commit: () => {
        if (settled) return;
        settled = true;
        this.claimed = false;
        this.renew();
      },
      release: () => {
        if (settled) return;
        settled = true;
        this.claimed = false;
      },
    };
  }

  /** Claims and immediately replaces the code when it matches. */
  use(given: string, bucket: SignInBucket = "local"): "ok" | "wrong" | "wait" {
    const answer = this.claim(given, bucket);
    if (answer.status === "ok") answer.commit();
    return answer.status;
  }
}
