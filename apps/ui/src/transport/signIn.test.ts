import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bootstrapDaemonToken, needsSignIn, signInWithCode } from "./http";

const KEY = "meridian.daemon.token";
let stored: Record<string, string>;
let replaceState: ReturnType<typeof vi.fn>;
const answer = (status: number, body: unknown) => ({ ok: status < 300, status, json: async () => body });
const at = (hash = "") => vi.stubGlobal("location", { hostname: "127.0.0.1", port: "8740", pathname: "/", search: "", hash });

beforeEach(() => {
  stored = {};
  replaceState = vi.fn();
  vi.stubGlobal("localStorage", { getItem: (key: string) => stored[key] ?? null, setItem: (key: string, value: string) => { stored[key] = value; }, removeItem: (key: string) => { delete stored[key]; } });
  vi.stubGlobal("history", { replaceState });
  at();
});
afterEach(() => vi.unstubAllGlobals());

describe("signing a browser in", () => {
  it("is asked for when the Bridge says so, and not when it is only unreachable", async () => {
    await bootstrapDaemonToken((async () => { throw new Error("down"); }) as unknown as typeof fetch);
    expect(needsSignIn()).toBe(false);
    await bootstrapDaemonToken((async () => answer(401, { signIn: true })) as unknown as typeof fetch);
    expect(needsSignIn()).toBe(true);
    const fetchMock = vi.fn(async () => answer(200, { token: "tok" }));
    expect(await signInWithCode("ABCD-EFGH", fetchMock as unknown as typeof fetch)).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith("/sign-in", { method: "POST", headers: { "content-type": "application/json" }, body: '{"code":"ABCD-EFGH"}' });
    expect(stored[KEY]).toBe("tok");
    expect(needsSignIn()).toBe(false);
  });

  it("says what went wrong", async () => {
    expect(await signInWithCode("X", (async () => answer(403, { error: "That code is not right." })) as unknown as typeof fetch)).toBe("That code is not right.");
    expect(await signInWithCode("X", (async () => { throw new Error("down"); }) as unknown as typeof fetch)).toMatch(/did not answer/);
    expect(stored[KEY]).toBeUndefined();
  });

  it("takes a code from the address, and takes it out of the address first", async () => {
    at("#sign-in=ABCD-EFGH");
    const fetchMock = vi.fn(async () => { expect(replaceState).toHaveBeenCalledWith(null, "", "/"); return answer(200, { token: "tok" }); });
    expect(await bootstrapDaemonToken(fetchMock as unknown as typeof fetch)).toBe("tok");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("leaves a browser that is signed in as it is", async () => {
    stored[KEY] = "mine";
    at("#sign-in=ABCD-EFGH");
    const fetchMock = vi.fn();
    expect(await bootstrapDaemonToken(fetchMock as unknown as typeof fetch)).toBe("mine");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(replaceState).toHaveBeenCalled();
  });
});
