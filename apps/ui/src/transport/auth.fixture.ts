import { expect, vi } from "vitest";

export async function expectBridgeRetry(
  body: unknown,
  invoke: (options: { fetchImpl: typeof fetch }) => Promise<unknown>,
  expected: unknown = body,
): Promise<void> {
  const storage = new Map([["meridian.daemon.token", "stale"]]);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal("location", { hostname: "127.0.0.1", origin: "http://127.0.0.1:8740", port: "8740", pathname: "/" });
  try {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ token: "fresh" }))
      .mockResolvedValueOnce(Response.json(body));
    await expect(invoke({ fetchImpl })).resolves.toEqual(expected);
    const [first, renew, retry] = fetchImpl.mock.calls;
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(String(renew[0])).toBe("/token-bootstrap");
    expect(new Headers(renew[1]?.headers).has("authorization")).toBe(false);
    expect(new Headers(first[1]?.headers).get("authorization")).toBe("Bearer stale");
    expect(new Headers(retry[1]?.headers).get("authorization")).toBe("Bearer fresh");
    expect(retry[0]).toEqual(first[0]);
    expect(retry[1]?.method).toBe(first[1]?.method);
    expect(retry[1]?.body).toBe(first[1]?.body);
    expect(storage.get("meridian.daemon.token")).toBe("fresh");
  } finally {
    vi.unstubAllGlobals();
  }
}
