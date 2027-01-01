/**
 * The browsers that are signed in. Each has a session of its own, so one can be ended without touching the
 * others, and none of them ever holds the daemon token.
 *
 * The browser keeps `<session id>.<secret>` in a cookie that no script on the page can read. The file holds only
 * a hash of the secret, so reading it does not sign anybody in. Neither is ever logged or answered with.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { replaceFileAtomic } from "./atomic-file.js";

export const BROWSER_SESSIONS_FILE = "browser-sessions.json";
export const SESSION_COOKIE = "meridian_session";
/** The longest a browser may keep a cookie (Chrome's own limit). The session ends with it. */
export const SESSION_MAX_AGE_SECONDS = 400 * 24 * 60 * 60;
/** How long a new `lastSeenAt` may wait before it is written. An open page asks something every few seconds. */
export const LAST_SEEN_WRITE_DELAY_MS = 5 * 60_000;

const SECRET_BYTES = 32;
/** A cookie of ours: a UUID and 32 bytes in base64url. */
const COOKIE_VALUE = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.([A-Za-z0-9_-]{43})$/;
const SECRET_HASH = /^[0-9a-f]{64}$/;

/** What may be shown about a session. */
export interface BrowserSession {
  readonly id: string;
  readonly label: string;
  readonly createdAt: string;
  readonly lastSeenAt: string;
}

interface StoredSession extends BrowserSession {
  readonly secretHash: string;
}

export interface BrowserSessionStoreOptions {
  readonly log?: (message: string) => void;
  readonly now?: () => number;
  readonly lastSeenWriteDelayMs?: number;
  /** Called the moment a session ends by being revoked or replaced, so that what it has open can be closed. */
  readonly onEnded?: (id: string) => void;
}

const hashOf = (secret: Buffer): string => createHash("sha256").update(secret).digest("hex");

const shown = ({ id, label, createdAt, lastSeenAt }: StoredSession): BrowserSession => ({ id, label, createdAt, lastSeenAt });

function isStoredSession(value: unknown): value is StoredSession {
  const row = value as Partial<Record<keyof StoredSession, unknown>> | null;
  return typeof row === "object" && row !== null &&
    typeof row.id === "string" && typeof row.label === "string" &&
    typeof row.secretHash === "string" && SECRET_HASH.test(row.secretHash) &&
    typeof row.createdAt === "string" && Number.isFinite(Date.parse(row.createdAt)) &&
    typeof row.lastSeenAt === "string" && Number.isFinite(Date.parse(row.lastSeenAt));
}

export class BrowserSessionStore {
  private readonly file: string;
  private readonly log: (message: string) => void;
  private readonly now: () => number;
  private readonly lastSeenWriteDelayMs: number;
  private readonly onEnded: (id: string) => void;
  private readonly sessions = new Map<string, StoredSession>();
  /** Writes run one after another: they share a temp file, and the last one must hold the newest state. */
  private writing: Promise<void> = Promise.resolve();
  private unsaved = false;
  private timer: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(dataDir: string, options: BrowserSessionStoreOptions = {}) {
    this.file = join(dataDir, BROWSER_SESSIONS_FILE);
    this.log = options.log ?? (() => {});
    this.now = options.now ?? Date.now;
    this.lastSeenWriteDelayMs = options.lastSeenWriteDelayMs ?? LAST_SEEN_WRITE_DELAY_MS;
    this.onEnded = options.onEnded ?? (() => {});
    this.load();
  }

  private load(): void {
    let rows: unknown;
    try {
      rows = (JSON.parse(readFileSync(this.file, "utf8")) as { sessions?: unknown } | null)?.sessions;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    }
    if (!Array.isArray(rows)) {
      // The parser's own message quotes the file, so it is not repeated here.
      this.log(`[bridge] ${BROWSER_SESSIONS_FILE} could not be read; every browser has to sign in again.`);
      return;
    }
    for (const row of rows) {
      if (isStoredSession(row) && !this.hasEnded(row)) this.sessions.set(row.id, row);
    }
  }

  private hasEnded(session: StoredSession): boolean {
    return this.now() - Date.parse(session.createdAt) >= SESSION_MAX_AGE_SECONDS * 1000;
  }

  private save(): Promise<void> {
    const write = this.writing.then(async () => {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.unsaved = false;
      const sessions = [...this.sessions.values()].filter((session) => !this.hasEnded(session));
      await replaceFileAtomic(this.file, `${JSON.stringify({ version: 1, sessions }, null, 2)}\n`, {
        ensureDir: true, mode: 0o600, description: "The list of signed-in browsers",
      });
    });
    this.writing = write.catch(() => { this.unsaved = true; });
    return write;
  }

  /**
   * Signs a browser in. Resolves once the session is on disk, with the value for its cookie, which exists nowhere
   * else. `replaces` is the session the same browser already had: it ends, so a browser is listed once.
   */
  async create(label: string, replaces: string | null = null): Promise<{ session: BrowserSession; cookieValue: string }> {
    const secret = randomBytes(SECRET_BYTES);
    const at = new Date(this.now()).toISOString();
    const session: StoredSession = { id: randomUUID(), secretHash: hashOf(secret), label, createdAt: at, lastSeenAt: at };
    const replaced = replaces === null ? undefined : this.sessions.get(replaces);
    this.sessions.set(session.id, session);
    if (replaced) this.sessions.delete(replaced.id);
    try {
      await this.save();
    } catch (error) {
      this.sessions.delete(session.id);
      if (replaced) this.sessions.set(replaced.id, replaced);
      throw error;
    }
    if (replaced) this.onEnded(replaced.id);
    return { session: shown(session), cookieValue: `${session.id}.${secret.toString("base64url")}` };
  }

  /** The session a request's `Cookie` header proves, or null. */
  find(cookieHeader: string | undefined): string | null {
    for (const value of sessionCookies(cookieHeader)) {
      const [, id = "", secret = ""] = COOKIE_VALUE.exec(value) ?? [];
      const session = this.sessions.get(id);
      if (!session || this.hasEnded(session)) continue;
      const given = Buffer.from(hashOf(Buffer.from(secret, "base64url")), "hex");
      if (timingSafeEqual(given, Buffer.from(session.secretHash, "hex"))) return id;
    }
    return null;
  }

  /** The session was used just now. Written later, with whatever else has changed by then. */
  seen(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    this.sessions.set(id, { ...session, lastSeenAt: new Date(this.now()).toISOString() });
    this.unsaved = true;
    if (this.timer || this.closed) return;
    this.timer = setTimeout(() => {
      this.save().catch(() => this.log(`[bridge] ${BROWSER_SESSIONS_FILE} could not be written; trying again later.`));
    }, this.lastSeenWriteDelayMs);
    this.timer.unref();
  }

  /** Every signed-in browser, the one used last first. */
  list(): BrowserSession[] {
    return [...this.sessions.values()].filter((session) => !this.hasEnded(session)).map(shown)
      .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
  }

  /**
   * Ends a session at once. False when there is none with that id. A failed write is thrown, because the session
   * would be back after a restart; it stays ended meanwhile, and the next write carries it. Asking again is one.
   */
  async revoke(id: string): Promise<boolean> {
    return (await this.end([id])) > 0;
  }

  /** Ends every session but one, or all of them with null, as `revoke` does. Returns how many there were. */
  revokeOthers(keep: string | null): Promise<number> {
    return this.end([...this.sessions.keys()].filter((id) => id !== keep));
  }

  private async end(ids: readonly string[]): Promise<number> {
    const ended = ids.filter((id) => this.sessions.delete(id));
    for (const id of ended) this.onEnded(id);
    if (ended.length > 0 || this.unsaved) await this.save();
    return ended.length;
  }

  /** Writes what is still waiting. */
  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    await this.writing;
    if (this.unsaved) {
      await this.save().catch(() => this.log(`[bridge] ${BROWSER_SESSIONS_FILE} could not be written at the stop.`));
    }
  }
}

/** Every value sent under our cookie's name. Another program on this computer can set one of the same name
 *  (cookies are not kept apart by port), so the first is not always ours. */
function sessionCookies(header: string | undefined): string[] {
  return (header ?? "").split(";").map((part) => part.trim())
    .filter((part) => part.startsWith(`${SESSION_COOKIE}=`))
    .map((part) => part.slice(SESSION_COOKIE.length + 1));
}

/** True when a request carries a session cookie, valid or not. */
export const hasSessionCookie = (header: string | undefined): boolean => sessionCookies(header).length > 0;

/** The `Set-Cookie` value. `secure` only over HTTPS: on plain `http://127.0.0.1` some browsers drop such a cookie. */
export function sessionCookie(cookieValue: string, secure: boolean, maxAgeSeconds = SESSION_MAX_AGE_SECONDS): string {
  return `${SESSION_COOKIE}=${cookieValue}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}`;
}

/** The `Set-Cookie` value that removes the cookie, which no script on the page can do. */
export const clearedSessionCookie = (secure: boolean): string => sessionCookie("", secure, 0);

/** In this order: most browsers also name the ones they are built on. */
const BROWSERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bEdg(?:A|iOS)?\//, "Edge"],
  [/\bOPR\//, "Opera"],
  [/\bSamsungBrowser\//, "Samsung Internet"],
  [/\b(?:Firefox|FxiOS)\//, "Firefox"],
  [/(?:Chrome|CriOS|Chromium)\//, "Chrome"],
  [/\bSafari\//, "Safari"],
];

const SYSTEMS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\biPhone\b/, "iPhone"],
  [/\biPad\b/, "iPad"],
  [/\bAndroid\b/, "Android"],
  [/\bWindows\b/, "Windows"],
  [/\bCrOS\b/, "ChromeOS"],
  [/\bMac OS X\b|\bMacintosh\b/, "macOS"],
  [/\bLinux\b/, "Linux"],
];

/** "Chrome on Windows (this computer)". Made only of the names above, so nothing a client sends is kept or shown. */
export function sessionLabel(userAgent: string | undefined, local: boolean): string {
  const named = (table: ReadonlyArray<readonly [RegExp, string]>) => table.find(([pattern]) => pattern.test(userAgent ?? ""))?.[1];
  const system = named(SYSTEMS);
  return `${named(BROWSERS) ?? "Browser"}${system ? ` on ${system}` : ""} (${local ? "this computer" : "remote"})`;
}
