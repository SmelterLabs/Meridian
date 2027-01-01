import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BROWSER_SESSIONS_FILE, BrowserSessionStore, clearedSessionCookie, SESSION_COOKIE, SESSION_MAX_AGE_SECONDS, sessionCookie, sessionLabel,
  type BrowserSessionStoreOptions,
} from "./browser-sessions.js";

const LABEL = "Chrome on Windows (this computer)";
const START = Date.parse("2027-01-01T10:00:00.000Z");

let dir: string;
let file: string;
let now: number;
let logged: string[];
let stores: BrowserSessionStore[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "meridian-browser-sessions-"));
  file = join(dir, BROWSER_SESSIONS_FILE);
  now = START;
  logged = [];
  stores = [];
});
afterEach(async () => {
  for (const store of stores) await store.close();
  rmSync(dir, { recursive: true, force: true });
});

function open(options: BrowserSessionStoreOptions = {}): BrowserSessionStore {
  const store = new BrowserSessionStore(dir, { now: () => now, log: (line) => logged.push(line), ...options });
  stores.push(store);
  return store;
}
const cookie = (value: string) => `${SESSION_COOKIE}=${value}`;
const onDisk = () => JSON.parse(readFileSync(file, "utf8")) as { sessions: Array<Record<string, string>> };

describe("browser sessions", () => {
  it("keeps a hash of the secret, and shows neither", async () => {
    const store = open();
    const { session, cookieValue } = await store.create(LABEL);
    const [id, secret] = cookieValue.split(".") as [string, string];
    expect(session).toEqual({ id, label: LABEL, createdAt: new Date(START).toISOString(), lastSeenAt: new Date(START).toISOString() });
    const raw = Buffer.from(secret, "base64url");
    expect(raw).toHaveLength(32);
    const secretHash = createHash("sha256").update(raw).digest("hex");
    expect(onDisk().sessions).toEqual([{ ...session, secretHash }]);
    expect(readFileSync(file, "utf8")).not.toContain(secret);
    expect(JSON.stringify([session, store.list(), logged])).not.toMatch(new RegExp(`${secretHash}|${secret}`));
  });

  it("knows a browser again after a restart", async () => {
    const { session, cookieValue } = await open().create(LABEL);
    const next = open();
    expect(next.find(cookie(cookieValue))).toBe(session.id);
    expect(next.list()).toEqual([session]);
  });

  it("admits only the exact cookie", async () => {
    const store = open();
    const first = await store.create(LABEL);
    const second = await store.create("Safari on iPhone (remote)");
    const [id, secret] = first.cookieValue.split(".") as [string, string];
    for (const header of [
      undefined, "", "other=1", cookie(""), cookie(id), cookie(`${id}.`), cookie(`${id}.${secret}x`), cookie(secret),
      cookie(`${id}.${"A".repeat(43)}`), cookie(`${second.session.id}.${secret}`), `x${cookie(first.cookieValue)}`,
      cookie(`${id}.${onDisk().sessions[0]!.secretHash}`),
    ]) expect(store.find(header), String(header)).toBeNull();
    expect(store.find(`a=b; ${cookie(first.cookieValue)}; c=d`)).toBe(id);
    // Another local server can set a cookie of the same name, and it may come first.
    expect(store.find(`${cookie("planted")}; ${cookie(first.cookieValue)}`)).toBe(id);
  });

  it("ends one browser at once and for good, and leaves the others", async () => {
    const store = open();
    const [lost, kept] = [await store.create(LABEL), await store.create(LABEL)];
    expect(await store.revoke(lost.session.id)).toBe(true);
    expect(await store.revoke(lost.session.id)).toBe(false);
    for (const at of [store, open()]) {
      expect(at.find(cookie(lost.cookieValue))).toBeNull();
      expect(at.find(cookie(kept.cookieValue))).toBe(kept.session.id);
    }
  });

  it("ends every session but one, or all", async () => {
    const ended: string[] = [];
    const store = open({ onEnded: (id) => ended.push(id) });
    const [a, b, c] = [await store.create(LABEL), await store.create(LABEL), await store.create(LABEL)];
    expect(await store.revokeOthers(b.session.id)).toBe(2);
    expect(ended).toEqual([a.session.id, c.session.id]);
    expect(open().list().map(({ id }) => id)).toEqual([b.session.id]);
    expect(await store.revokeOthers(null)).toBe(1);
    expect(open().list()).toEqual([]);
  });

  it("keeps a session ended that could not be written, and writes it when asked again", async () => {
    const store = open();
    const { session, cookieValue } = await store.create(LABEL);
    const before = readFileSync(file, "utf8");
    // A folder in the file's place: no write can replace it.
    rmSync(file);
    mkdirSync(file);
    await expect(store.revoke(session.id)).rejects.toThrow();
    expect(store.find(cookie(cookieValue))).toBeNull();
    rmSync(file, { recursive: true });
    writeFileSync(file, before);
    expect(await store.revoke(session.id)).toBe(false);
    expect(onDisk().sessions).toEqual([]);
  });

  it("replaces the session of a browser that signs in again", async () => {
    const store = open();
    const old = await store.create(LABEL);
    const next = await store.create(LABEL, old.session.id);
    expect(store.list().map(({ id }) => id)).toEqual([next.session.id]);
    expect(store.find(cookie(old.cookieValue))).toBeNull();
  });

  it("says at once which session ended, revoked or replaced", async () => {
    const ended: string[] = [];
    const store = open({ onEnded: (id) => ended.push(id) });
    const [first, second] = [await store.create(LABEL), await store.create(LABEL)];
    const third = await store.create(LABEL, second.session.id);
    expect(ended.splice(0)).toEqual([second.session.id]);
    const revoked = store.revoke(first.session.id);
    // Before the file is written.
    expect(ended.splice(0)).toEqual([first.session.id]);
    await revoked;
    await store.revoke(first.session.id);
    expect(ended).toEqual([]);
    expect(store.list().map(({ id }) => id)).toEqual([third.session.id]);
  });

  it("ends with the cookie's own age", async () => {
    const store = open();
    const { session, cookieValue } = await store.create(LABEL);
    now += SESSION_MAX_AGE_SECONDS * 1000 - 1;
    expect(store.find(cookie(cookieValue))).toBe(session.id);
    now += 1;
    expect(store.find(cookie(cookieValue))).toBeNull();
    expect(store.list()).toEqual([]);
    expect(open().list()).toEqual([]);
  });

  it("writes the time of last use once for many uses", async () => {
    const store = open({ lastSeenWriteDelayMs: 150 });
    const { session } = await store.create(LABEL);
    const written = statSync(file).mtimeMs;
    for (let i = 1; i <= 50; i++) { now = START + i * 1000; store.seen(session.id); }
    expect(store.list()[0]!.lastSeenAt).toBe(new Date(now).toISOString());
    expect(statSync(file).mtimeMs).toBe(written);
    expect(onDisk().sessions[0]!.lastSeenAt).toBe(session.lastSeenAt);
    await expect.poll(() => onDisk().sessions[0]!.lastSeenAt, { timeout: 5000 }).toBe(new Date(now).toISOString());
  });

  it("writes a waiting time of last use when it closes", async () => {
    const store = open();
    const { session } = await store.create(LABEL);
    now += 60_000;
    store.seen(session.id);
    await store.close();
    expect(onDisk().sessions[0]!.lastSeenAt).toBe(new Date(now).toISOString());
  });

  it("starts empty from a damaged file, says so without quoting it, and skips damaged rows", async () => {
    const { session, cookieValue } = await open().create(LABEL);
    const good = onDisk().sessions[0]!;
    writeFileSync(file, JSON.stringify({ sessions: [null, { ...good, secretHash: "short" }, { ...good, createdAt: "never" }, good] }));
    expect(open().find(cookie(cookieValue))).toBe(session.id);
    expect(logged).toEqual([]);
    writeFileSync(file, `"${good.secretHash}" broken`);
    expect(open().list()).toEqual([]);
    expect(logged).toHaveLength(1);
    expect(logged[0]).not.toContain(good.secretHash!.slice(0, 8));
  });

  it("does not sign a browser in when the session cannot be saved", async () => {
    // A folder in the file's place: no write can replace it.
    mkdirSync(file);
    const store = open();
    await expect(store.create(LABEL)).rejects.toThrow();
    expect(store.list()).toEqual([]);
  });
});

describe("session cookie", () => {
  it("is out of reach of scripts and other sites, and Secure only over HTTPS", () => {
    const plain = `meridian_session=v; Path=/; Max-Age=${SESSION_MAX_AGE_SECONDS}; HttpOnly; SameSite=Strict`;
    expect(sessionCookie("v", false)).toBe(plain);
    expect(sessionCookie("v", true)).toBe(`${plain}; Secure`);
    expect(clearedSessionCookie(false)).toBe("meridian_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict");
    expect(clearedSessionCookie(true)).toBe("meridian_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict; Secure");
  });
});

describe("session label", () => {
  const chrome = "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0";
  it.each([
    [`Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${chrome} Safari/537.36`, "Chrome on Windows"],
    [`Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${chrome} Safari/537.36 Edg/143.0.0.0`, "Edge on Windows"],
    [`Mozilla/5.0 (Linux; Android 10; K) ${chrome} Mobile Safari/537.36`, "Chrome on Android"],
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1", "Safari on iPhone"],
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/143.0 Mobile/15E148 Safari/604.1", "Chrome on iPhone"],
    ["Mozilla/5.0 (X11; Linux x86_64; rv:145.0) Gecko/20100101 Firefox/145.0", "Firefox on Linux"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15", "Safari on macOS"],
    ["<script>alert(1)</script>", "Browser"],
    [undefined, "Browser"],
  ])("names %s", (userAgent, name) => {
    expect(sessionLabel(userAgent, true)).toBe(`${name} (this computer)`);
    expect(sessionLabel(userAgent, false)).toBe(`${name} (remote)`);
  });
});
