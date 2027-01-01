import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bootstrapSession, checkSession, isSignedOut, requestBridge, signInWithCode, subscribeSignedOut } from "./http";

const KEY = "meridian.daemon.token";
let stored: Record<string, string>;
let replaceState: ReturnType<typeof vi.fn>;
/** The Bridge: whether it takes this browser's cookie, and whether the browser keeps one it is given. */
let bridge: { signedIn: boolean; keepsCookie: boolean; asked: string[] };
const code = "ABCD-EFGH";
const at = (rest: { hash?: string; search?: string; pathname?: string } = {}) =>
  vi.stubGlobal("location", { origin: "http://127.0.0.1:8740", pathname: "/", search: "", hash: "", ...rest });
const fetchImpl = vi.fn<typeof fetch>();

beforeEach(async () => {
  stored = {};
  replaceState = vi.fn();
  bridge = { signedIn: true, keepsCookie: true, asked: [] };
  vi.stubGlobal("localStorage", { getItem: (key: string) => stored[key] ?? null, setItem: (key: string, value: string) => { stored[key] = value; }, removeItem: (key: string) => { delete stored[key]; } });
  vi.stubGlobal("history", { replaceState });
  at();
  fetchImpl.mockReset().mockImplementation(async (input, init) => {
    const path = String(input);
    bridge.asked.push(path);
    if (path.endsWith("/sign-in")) {
      if ((JSON.parse(String(init?.body)) as { code: string }).code !== code) return Response.json({ error: "That code is not right." }, { status: 403 });
      bridge.signedIn = bridge.keepsCookie;
      return Response.json({ ok: true, session: { id: "s1", label: "Chrome", createdAt: "2026-01-01T00:00:00.000Z" } });
    }
    return bridge.signedIn ? Response.json({ sessions: [] }) : Response.json({ error: "Unauthorized" }, { status: 401 });
  });
  await checkSession(fetchImpl);
  bridge.asked = [];
  fetchImpl.mockClear();
});
afterEach(() => vi.unstubAllGlobals());

describe("signing a browser in", () => {
  it("is asked for when the Bridge refuses this browser, and not when the Bridge is only unreachable", async () => {
    fetchImpl.mockRejectedValueOnce(new Error("down"));
    await bootstrapSession(fetchImpl);
    expect(isSignedOut()).toBe(false);
    bridge.signedIn = false;
    await bootstrapSession(fetchImpl);
    expect(isSignedOut()).toBe(true);
    expect(await signInWithCode(code, fetchImpl)).toBeNull();
    expect(fetchImpl).toHaveBeenCalledWith("/sign-in", {
      method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: '{"code":"ABCD-EFGH"}',
    });
    expect(isSignedOut()).toBe(false);
    // Nothing that could be stolen from the page is kept in it.
    expect(stored).toEqual({});
  });

  it("removes a credential an earlier version stored or put in the address, and asks once for the code", async () => {
    stored[KEY] = "old-token";
    at({ search: "?token=old-token&view=jobs", hash: "#main" });
    bridge.signedIn = false;
    await bootstrapSession(fetchImpl);
    expect(stored).toEqual({});
    expect(replaceState).toHaveBeenCalledWith(null, "", "/?view=jobs#main");
    expect(isSignedOut()).toBe(true);
    expect(JSON.stringify(fetchImpl.mock.calls)).not.toContain("old-token");

    stored[KEY] = "old-token";
    await signInWithCode(code, fetchImpl);
    expect(stored).toEqual({});
  });

  it("says what went wrong, and says so when the browser did not keep the cookie", async () => {
    bridge.signedIn = false;
    await checkSession(fetchImpl);
    expect(await signInWithCode("X", fetchImpl)).toBe("That code is not right.");
    bridge.keepsCookie = false;
    expect(await signInWithCode(code, fetchImpl)).toMatch(/store cookies/);
    expect(isSignedOut()).toBe(true);
    fetchImpl.mockRejectedValueOnce(new Error("down"));
    expect(await signInWithCode(code, fetchImpl)).toMatch(/did not answer/);
  });

  it("uses a code from the address only when it is needed, and takes it out of the address first", async () => {
    at({ hash: "#sign-in=ABCD-EFGH", pathname: "/chat/" });
    await bootstrapSession(fetchImpl);
    expect(replaceState).toHaveBeenCalledWith(null, "", "/chat/");
    // Signed in already: the code is left for the browser it was made for.
    expect(bridge.asked).toEqual(["/chat/sessions"]);

    bridge.signedIn = false;
    await bootstrapSession(fetchImpl);
    expect(bridge.asked.slice(1)).toEqual(["/chat/sessions", "/chat/sign-in", "/chat/sessions"]);
    expect(isSignedOut()).toBe(false);
  });
});

describe("a browser that is signed out while the page is open", () => {
  it("finds out from one refused request, with one question for many refusals", async () => {
    const changed = vi.fn();
    const off = subscribeSignedOut(changed);
    bridge.signedIn = false;
    const refused = [requestBridge("/projects", {}, { fetchImpl }), requestBridge("/usage", {}, { fetchImpl })];
    for (const request of refused) await expect(request).rejects.toMatchObject({ status: 401 });
    await vi.waitFor(() => expect(isSignedOut()).toBe(true));
    expect(bridge.asked).toEqual(["/projects", "/usage", "/sessions"]);
    // Polls go on being refused while the code is asked for. They ask nothing more.
    await expect(requestBridge("/projects", {}, { fetchImpl })).rejects.toMatchObject({ status: 401 });
    expect(bridge.asked).toHaveLength(4);
    expect(changed).toHaveBeenCalledTimes(1);
    await signInWithCode(code, fetchImpl);
    expect(changed).toHaveBeenCalledTimes(2);
    off();
  });

  it("stays signed in when the refusal was for a cookie another tab has replaced, or came from elsewhere", async () => {
    fetchImpl.mockResolvedValueOnce(Response.json({}, { status: 401 }));
    await expect(requestBridge("/projects", {}, { fetchImpl })).rejects.toMatchObject({ status: 401 });
    await vi.waitFor(() => expect(bridge.asked).toEqual(["/sessions"]));
    await checkSession(fetchImpl);
    expect(isSignedOut()).toBe(false);
    bridge.asked = [];
    bridge.signedIn = false;
    await expect(requestBridge("https://other.test/projects", {}, { fetchImpl })).rejects.toMatchObject({ status: 401 });
    expect(bridge.asked).toEqual(["https://other.test/projects"]);
  });

  it("does not let an answer from before the sign-in undo it", async () => {
    let answer!: (response: Response) => void;
    fetchImpl.mockReturnValueOnce(new Promise<Response>((resolve) => { answer = resolve; }));
    const old = checkSession(fetchImpl);
    await signInWithCode(code, fetchImpl);
    answer(Response.json({}, { status: 401 }));
    await old;
    expect(isSignedOut()).toBe(false);
  });
});
