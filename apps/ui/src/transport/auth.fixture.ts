import { expect, vi } from "vitest";

/** A client's request carries the browser's cookie and no credential of its own, and its 401 is the page's to act on. */
export async function expectCookieRequest(
  body: unknown,
  invoke: (options: { fetchImpl: typeof fetch }) => Promise<unknown>,
  expected: unknown = body,
): Promise<void> {
  vi.stubGlobal("location", { origin: "http://127.0.0.1:8740", pathname: "/" });
  try {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(body));
    await expect(invoke({ fetchImpl })).resolves.toEqual(expected);
    const [, init] = fetchImpl.mock.calls[0]!;
    expect(init?.credentials).toBe("same-origin");
    expect(new Headers(init?.headers).has("authorization")).toBe(false);

    const asked: string[] = [];
    await expect(invoke({ fetchImpl: async (url) => {
      asked.push(String(url));
      // The Bridge still takes this browser, so nobody is asked to sign in.
      return String(url) === "/sessions" ? Response.json({ sessions: [] }) : Response.json({ error: "Unauthorized" }, { status: 401 });
    } })).rejects.toThrow();
    await vi.waitFor(() => expect(asked.at(-1)).toBe("/sessions"));
  } finally {
    vi.unstubAllGlobals();
  }
}
