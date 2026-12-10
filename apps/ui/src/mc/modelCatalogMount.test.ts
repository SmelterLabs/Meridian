import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("react", async (importOriginal) => {
  const original = await importOriginal<typeof import("react")>();
  return {
    ...original,
    useState: (initial: () => unknown) => [initial(), vi.fn()],
    useEffect: (effect: () => unknown) => { effect(); },
  };
});

import { useModelCatalog } from "./harnesses";
import { fetchCatalog, resetCatalogForTesting } from "../models/catalogClient";

const catalog = { fetchedAt: "2026-09-25T12:00:00Z", providers: [] };

afterEach(() => {
  resetCatalogForTesting();
  vi.unstubAllGlobals();
});

describe("useModelCatalog", () => {
  it("revalidates the cached catalog on picker mount instead of trusting it forever", async () => {
    const fetcher = vi.fn(async () => ({ ok: true, json: async () => catalog }));
    await fetchCatalog({ fetchImpl: fetcher as unknown as typeof fetch, token: null });
    vi.stubGlobal("fetch", fetcher);

    expect(useModelCatalog()).toEqual(catalog);
    await Promise.resolve();
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(String((fetcher.mock.calls as unknown[][])[1]?.[0])).toContain("/models/catalog?refresh=1");
  });
});
