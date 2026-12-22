import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  isFreeModel,
  ModelsCatalog,
  MODELS_CATALOG_MIN_REFRESH_INTERVAL_MS,
  quotaGroupForCatalogModel,
  type Catalog,
  type OpencodeModelMeta,
} from "./models-catalog.js";

const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "meridian-models-catalog-"));
  dirs.push(dir);
  return dir;
}

const OPENROUTER_ENTRY_FREE_SUFFIX = {
  id: "vendor/suffix-model:free",
  name: "Suffix Model",
  description: "must be stripped",
  context_length: 128000,
  pricing: { prompt: "0", completion: "0" },
  supported_parameters: ["temperature"],
};

const OPENROUTER_ENTRY_ZERO_PRICING = {
  id: "vendor/zero-price",
  name: "Zero Price",
  context_length: 64000,
  pricing: { prompt: "0", completion: "0" },
  created: 1234567890,
};

const OPENROUTER_ENTRY_PAID = {
  id: "vendor/paid-model",
  name: "Paid Model",
  context_length: 32000,
  pricing: { prompt: "0", completion: "0.000002" },
  hugging_face_id: "vendor/paid",
};

function openRouterPayload(): unknown {
  return {
    data: [
      OPENROUTER_ENTRY_FREE_SUFFIX,
      OPENROUTER_ENTRY_ZERO_PRICING,
      OPENROUTER_ENTRY_PAID,
    ],
    extra_top_level: "stripped",
  };
}

function nousPayload(): unknown {
  return {
    data: [
      {
        id: "~openai/gpt-sol-latest",
        name: "GPT Sol Latest",
        context_length: 256000,
        pricing: { prompt: "0", completion: "0" },
        aliases: ["gpt-sol"],
        description: "must be stripped",
      },
      {
        id: "vendor/arbor-paid",
        name: "Arbor Paid",
        context_length: 128000,
        pricing: { prompt: "0.001", completion: "0.002" },
      },
    ],
  };
}

interface StubState {
  fetchCalls: { url: string; headers: Record<string, string> | undefined }[];
  openRouter: unknown;
  nous: unknown;
  failUrls: Set<string>;
  cliIds: string[];
  cliFails: boolean;
  meta: ReadonlyMap<string, OpencodeModelMeta>;
  nousKey: string | undefined;
}

function makeStubs(): StubState {
  return {
    fetchCalls: [],
    openRouter: openRouterPayload(),
    nous: nousPayload(),
    failUrls: new Set<string>(),
    cliIds: ["opencode/zulu-free", "opencode/alpha"],
    cliFails: false,
    meta: new Map<string, OpencodeModelMeta>([
      ["zulu-free", { label: "Zulu", contextLength: 1000000 }],
      ["alpha", { label: "Alpha" }],
    ]),
    nousKey: "nous-key-for-tests-only",
  };
}

async function makeCatalog(
  dir: string,
  stubs: StubState,
  now: () => number = () => Date.parse("2026-09-16T12:00:00.000Z"),
): Promise<ModelsCatalog> {
  return new ModelsCatalog(dir, {
    now,
    fetchJson: async (url, headers) => {
      stubs.fetchCalls.push({ url, headers });
      if (stubs.failUrls.has(url)) throw new Error("boom");
      if (url.includes("openrouter")) return stubs.openRouter;
      if (url.includes("nousresearch")) return stubs.nous;
      throw new Error(`unexpected url ${url}`);
    },
    listOpencodeModels: async () => {
      if (stubs.cliFails) throw new Error("opencode models failed");
      return stubs.cliIds;
    },
    readOpencodeModelMeta: async () => stubs.meta,
    readNousKey: async () => stubs.nousKey,
  });
}

function provider(catalog: Catalog, id: string) {
  const found = catalog.providers.find((p) => p.id === id);
  expect(found, `missing provider ${id}`).toBeDefined();
  return found!;
}

describe("isFreeModel", () => {
  it("treats an explicit nonzero price as paid even if an old id still says free", () => {
    const pricing = { prompt: 0.0000005, completion: 0.000001 };
    expect(isFreeModel("openrouter/vendor/old:free", pricing)).toBe(false);
    expect(quotaGroupForCatalogModel("openrouter/vendor/old:free", pricing)).toBeUndefined();
  });
  it("treats :free and -free suffixes as free", () => {
    expect(isFreeModel("openrouter/vendor/x:free")).toBe(true);
    expect(isFreeModel("opencode/x-free")).toBe(true);
    expect(isFreeModel("nous/x-free")).toBe(true);
  });

  it("treats $0/$0 pricing as free", () => {
    expect(isFreeModel("openrouter/vendor/x", { prompt: 0, completion: 0 })).toBe(
      true,
    );
  });

  it("treats $0 prompt with non-zero completion as paid", () => {
    expect(
      isFreeModel("openrouter/vendor/x", { prompt: 0, completion: 0.000002 }),
    ).toBe(false);
    expect(isFreeModel("openrouter/vendor/x")).toBe(false);
  });
});

describe("quotaGroupForCatalogModel", () => {
  it("derives all three provider groups for free ids, undefined for paid", () => {
    expect(quotaGroupForCatalogModel("opencode/mimo-v2.5-free")).toBe(
      "opencode-zen-free",
    );
    expect(quotaGroupForCatalogModel("openrouter/vendor/x:free")).toBe(
      "openrouter-free",
    );
    expect(quotaGroupForCatalogModel("nous/vendor/x:free")).toBe("nous-free");
    expect(quotaGroupForCatalogModel("openrouter/vendor/x-free")).toBe(
      "openrouter-free",
    );
    // Zero pricing derives quota group even without a free suffix.
    expect(
      quotaGroupForCatalogModel("nous/~openai/gpt-sol-latest", {
        prompt: 0,
        completion: 0,
      }),
    ).toBe("nous-free");
    expect(
      quotaGroupForCatalogModel("openrouter/vendor/zero-price", {
        prompt: 0,
        completion: 0,
      }),
    ).toBe("openrouter-free");
    // Without pricing (or with non-zero pricing), unsuffixed ids stay undefined.
    expect(quotaGroupForCatalogModel("nous/~openai/gpt-sol-latest")).toBeUndefined();
    expect(
      quotaGroupForCatalogModel("nous/~openai/gpt-sol-latest", {
        prompt: 0.001,
        completion: 0.002,
      }),
    ).toBeUndefined();
    expect(quotaGroupForCatalogModel("opencode/paid-thing")).toBeUndefined();
    expect(quotaGroupForCatalogModel("openrouter/vendor/paid")).toBeUndefined();
    expect(quotaGroupForCatalogModel("nous/vendor/paid")).toBeUndefined();
    expect(quotaGroupForCatalogModel("example-local/qwen9.9-11b")).toBeUndefined();
  });
});

describe("ModelsCatalog.getCatalog", () => {
  it("returns all three providers live with free/paid split and sorted ids", async () => {
    const stubs = makeStubs();
    const catalog = await (await makeCatalog(await makeDir(), stubs)).getCatalog();

    expect(catalog.fetchedAt).toBe("2026-09-16T12:00:00.000Z");
    expect(catalog.providers.map((p) => p.id)).toEqual([
      "opencode",
      "openrouter",
      "nous",
    ]);

    const zen = provider(catalog, "opencode");
    expect(zen.status).toBe("live");
    expect(zen.fetchedAt).toBe(catalog.fetchedAt);
    expect(zen.free.map((m) => m.id)).toEqual(["opencode/zulu-free"]);
    expect(zen.free[0]).toMatchObject({
      label: "Zulu",
      contextLength: 1000000,
    });
    expect(zen.paid.map((m) => m.id)).toEqual(["opencode/alpha"]);

    const or = provider(catalog, "openrouter");
    expect(or.status).toBe("live");
    expect(or.free.map((m) => m.id)).toEqual([
      "openrouter/vendor/suffix-model:free",
      "openrouter/vendor/zero-price",
    ]);
    expect(or.paid.map((m) => m.id)).toEqual(["openrouter/vendor/paid-model"]);

    const nous = provider(catalog, "nous");
    expect(nous.free.map((m) => m.id)).toEqual(["nous/~openai/gpt-sol-latest"]);
    expect(
      quotaGroupForCatalogModel(nous.free[0]!.id, nous.free[0]!.pricing),
    ).toBe("nous-free");
    expect(nous.paid.map((m) => m.id)).toEqual(["nous/vendor/arbor-paid"]);

    const zeroPrice = or.free.find(
      (m) => m.id === "openrouter/vendor/zero-price",
    )!;
    expect(quotaGroupForCatalogModel(zeroPrice.id, zeroPrice.pricing)).toBe(
      "openrouter-free",
    );
  });

  it("strips provider responses to the picker fields before returning", async () => {
    const stubs = makeStubs();
    const catalog = await (await makeCatalog(await makeDir(), stubs)).getCatalog();
    const or = provider(catalog, "openrouter");
    const suffix = or.free.find(
      (m) => m.id === "openrouter/vendor/suffix-model:free",
    )!;
    expect(suffix).toEqual({
      id: "openrouter/vendor/suffix-model:free",
      label: "Suffix Model",
      contextLength: 128000,
      pricing: { prompt: 0, completion: 0 },
    });
    const dump = JSON.stringify(catalog);
    expect(dump).not.toContain("must be stripped");
    expect(dump).not.toContain("supported_parameters");
    expect(dump).not.toContain("hugging_face_id");
    expect(dump).not.toContain("created");
    expect(dump).not.toContain("extra_top_level");
  });

  it("derives Zen Free from the stubbed CLI output, excluding cache-only ids", async () => {
    const stubs = makeStubs();
    stubs.cliIds = [
      "opencode/zulu-free",
      "openrouter/vendor/x:free",
      "opencode/alpha",
    ];
    stubs.meta = new Map([
      ["zulu-free", { label: "Zulu" }],
      ["ghost-free", { label: "Ghost", contextLength: 500 }],
    ]);
    const catalog = await (await makeCatalog(await makeDir(), stubs)).getCatalog();
    const zen = provider(catalog, "opencode");
    expect(zen.free.map((m) => m.id)).toEqual(["opencode/zulu-free"]);
    // The CLI's openrouter/* lines belong to the OpenRouter provider, not Zen.
    expect(zen.paid.map((m) => m.id)).toEqual(["opencode/alpha"]);
    expect(JSON.stringify(catalog)).not.toContain("ghost");
  });

  it("preserves Nous ~-prefixed ids byte-for-byte", async () => {
    const stubs = makeStubs();
    const catalog = await (await makeCatalog(await makeDir(), stubs)).getCatalog();
    const nous = provider(catalog, "nous");
    const rolling = nous.free.find(
      (m) => m.id === "nous/~openai/gpt-sol-latest",
    )!;
    expect(rolling.label).toBe("GPT Sol Latest");
    expect(rolling.aliases).toEqual(["gpt-sol"]);
    expect(rolling.contextLength).toBe(256000);
  });

  it("serves a stale provider with prior lists after a failure while others stay live", async () => {
    const dir = await makeDir();
    const stubs = makeStubs();
    const first = await (await makeCatalog(dir, stubs)).getCatalog();
    const firstOpenRouter = provider(first, "openrouter");
    expect(firstOpenRouter.status).toBe("live");

    stubs.failUrls.add("https://openrouter.ai/api/v1/models");
    const second = await (
      await makeCatalog(dir, stubs, () => Date.parse("2026-09-16T12:30:00.000Z"))
    ).getCatalog({ refresh: true });

    const or = provider(second, "openrouter");
    expect(or.status).toBe("stale");
    expect(or.fetchedAt).toBe(firstOpenRouter.fetchedAt);
    expect(or.free).toEqual(firstOpenRouter.free);
    expect(or.paid).toEqual(firstOpenRouter.paid);

    expect(provider(second, "opencode").status).toBe("live");
    expect(provider(second, "nous").status).toBe("live");
    expect(provider(second, "opencode").fetchedAt).toBe(second.fetchedAt);
  });

  it("keeps prior catalogs stale on empty or unusable responses, but accepts a paid-only list", async () => {
    const stubs = makeStubs();
    let nowMs = Date.parse("2026-09-16T12:00:00.000Z");
    const catalog = await makeCatalog(await makeDir(), stubs, () => nowMs);
    const first = await catalog.getCatalog();
    nowMs += MODELS_CATALOG_MIN_REFRESH_INTERVAL_MS + 1000;
    stubs.cliIds = ["example-local/qwen9.9-11b"];
    stubs.openRouter = { data: [] };
    stubs.nous = { data: [{}] };
    const stale = await catalog.getCatalog({ refresh: true });
    for (const id of ["opencode", "openrouter", "nous"]) {
      expect(provider(stale, id).status).toBe("stale");
      expect(provider(stale, id).free).toEqual(provider(first, id).free);
    }
    nowMs += MODELS_CATALOG_MIN_REFRESH_INTERVAL_MS + 1000;
    stubs.openRouter = { data: [OPENROUTER_ENTRY_PAID] };
    const paidOnly = await catalog.getCatalog({ refresh: true });
    expect(provider(paidOnly, "openrouter")).toMatchObject({
      status: "live",
      free: [],
      paid: [{ id: "openrouter/vendor/paid-model" }],
    });
  });

  it("never treats a runtime fallback HTTP 200 as live Zen", async () => {
    let live = true;
    let clock = 0;
    const runtimeFetch = vi.fn(async () => ({
      ok: true, json: async () => ({ live, fallback: !live, models: live ? ["opencode/test-free"] : ["example-local/qwen9.9-11b"] }),
    }));
    vi.stubGlobal("fetch", runtimeFetch);
    try {
      const catalog = new ModelsCatalog(await makeDir(), {
        runtime: { origin: "http://127.0.0.1:8750", token: "test-only" },
        fetchJson: async (url) => url.includes("openrouter") ? openRouterPayload() : nousPayload(),
        readNousKey: async () => "test-only",
        readOpencodeModelMeta: async () => new Map(),
        now: () => clock, minRefreshIntervalMs: 0,
      });
      const first = await catalog.getCatalog();
      expect(runtimeFetch).toHaveBeenCalledWith("http://127.0.0.1:8750/opencode/models", expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "X-Meridian-Client": "cockpit" }),
      }));
      live = false;
      clock += 10_000;
      const second = await catalog.getCatalog({ refresh: true });
      expect(provider(first, "opencode").status).toBe("live");
      expect(provider(second, "opencode").status).toBe("stale");
      expect(provider(second, "opencode").free).toEqual(provider(first, "opencode").free);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("marks a provider unavailable with empty lists when it never succeeded, and stays unavailable on second call", async () => {
    const dir = await makeDir();
    const stubs = makeStubs();
    stubs.cliFails = true;
    stubs.failUrls.add("https://openrouter.ai/api/v1/models");
    stubs.failUrls.add("https://inference-api.nousresearch.com/v1/models");
    let nowMs = Date.parse("2026-09-16T12:00:00.000Z");
    const catalogInstance = await makeCatalog(dir, stubs, () => nowMs);
    const catalog = await catalogInstance.getCatalog();

    for (const id of ["opencode", "openrouter", "nous"]) {
      const p = provider(catalog, id);
      expect(p.status).toBe("unavailable");
      expect(p.fetchedAt).toBeNull();
      expect(p.free).toEqual([]);
      expect(p.paid).toEqual([]);
    }

    // Call 2 against the same cache dir after the floor must stay unavailable,
    // not promote to "stale" (Finding 1 regression).
    nowMs += 30_000;
    const secondCatalog = await catalogInstance.getCatalog({ refresh: true });
    for (const id of ["opencode", "openrouter", "nous"]) {
      const p = provider(secondCatalog, id);
      expect(p.status).toBe("unavailable");
      expect(p.fetchedAt).toBeNull();
      expect(p.free).toEqual([]);
      expect(p.paid).toEqual([]);
    }

    // A fresh ModelsCatalog instance reading the persisted cache also stays unavailable.
    const thirdInstance = await makeCatalog(dir, stubs, () => nowMs + 30_000);
    const thirdCatalog = await thirdInstance.getCatalog({ refresh: true });
    for (const id of ["opencode", "openrouter", "nous"]) {
      const p = provider(thirdCatalog, id);
      expect(p.status).toBe("unavailable");
      expect(p.fetchedAt).toBeNull();
      expect(p.free).toEqual([]);
      expect(p.paid).toEqual([]);
    }
  });

  it("treats a missing nous auth entry as unavailable, not an error, and stays unavailable on refresh", async () => {
    const dir = await makeDir();
    const stubs = makeStubs();
    stubs.nousKey = undefined;
    let nowMs = Date.parse("2026-09-16T12:00:00.000Z");
    const catalogInstance = await makeCatalog(dir, stubs, () => nowMs);
    const catalog = await catalogInstance.getCatalog();
    const nous = provider(catalog, "nous");
    expect(nous.status).toBe("unavailable");
    expect(nous.free).toEqual([]);
    expect(provider(catalog, "openrouter").status).toBe("live");
    expect(provider(catalog, "opencode").status).toBe("live");
    expect(stubs.fetchCalls.some((c) => c.url.includes("nousresearch"))).toBe(
      false,
    );

    // Second call on the same dir must remain unavailable.
    nowMs += 30_000;
    const secondCatalog = await catalogInstance.getCatalog({ refresh: true });
    expect(provider(secondCatalog, "nous").status).toBe("unavailable");
    expect(provider(secondCatalog, "nous").fetchedAt).toBeNull();
    expect(provider(secondCatalog, "nous").free).toEqual([]);
  });

  it("serves the cache within the TTL without refetching, and refetches on refresh past the floor", async () => {
    const dir = await makeDir();
    const stubs = makeStubs();
    let nowMs = Date.parse("2026-09-16T12:00:00.000Z");
    const catalog = new ModelsCatalog(dir, {
      now: () => nowMs,
      fetchJson: async (url, headers) => {
        stubs.fetchCalls.push({ url, headers });
        if (url.includes("openrouter")) return stubs.openRouter;
        return stubs.nous;
      },
      listOpencodeModels: async () => stubs.cliIds,
      readOpencodeModelMeta: async () => stubs.meta,
      readNousKey: async () => stubs.nousKey,
    });
    await catalog.getCatalog();
    expect(stubs.fetchCalls.length).toBe(2);
    await catalog.getCatalog();
    expect(stubs.fetchCalls.length).toBe(2);
    // Advance past the minimum refresh floor
    nowMs += MODELS_CATALOG_MIN_REFRESH_INTERVAL_MS + 1000;
    await catalog.getCatalog({ refresh: true });
    expect(stubs.fetchCalls.length).toBe(4);
  });

  it("serves the cache when refresh=true is requested inside the minimum refresh floor", async () => {
    const dir = await makeDir();
    const stubs = makeStubs();
    let nowMs = Date.parse("2026-09-16T12:00:00.000Z");
    const catalog = new ModelsCatalog(dir, {
      now: () => nowMs,
      fetchJson: async (url, headers) => {
        stubs.fetchCalls.push({ url, headers });
        if (url.includes("openrouter")) return stubs.openRouter;
        return stubs.nous;
      },
      listOpencodeModels: async () => stubs.cliIds,
      readOpencodeModelMeta: async () => stubs.meta,
      readNousKey: async () => stubs.nousKey,
    });
    await catalog.getCatalog();
    expect(stubs.fetchCalls.length).toBe(2);

    // Immediate second call with refresh: true inside the floor: serves cached without refetching.
    nowMs += 1000;
    const floored = await catalog.getCatalog({ refresh: true });
    expect(stubs.fetchCalls.length).toBe(2);
    expect(floored.fetchedAt).toBe("2026-09-16T12:00:00.000Z");

    // Once now advances past the floor, refresh: true refetches.
    nowMs += MODELS_CATALOG_MIN_REFRESH_INTERVAL_MS;
    const refreshed = await catalog.getCatalog({ refresh: true });
    expect(stubs.fetchCalls.length).toBe(4);
    expect(refreshed.fetchedAt).toBe(new Date(nowMs).toISOString());
  });

  it("coalesces concurrent getCatalog calls onto a single in-flight fan-out", async () => {
    const dir = await makeDir();
    const stubs = makeStubs();
    const catalog = new ModelsCatalog(dir, {
      now: () => Date.parse("2026-09-16T12:00:00.000Z"),
      fetchJson: async (url, headers) => {
        stubs.fetchCalls.push({ url, headers });
        await new Promise((resolve) => setTimeout(resolve, 20));
        if (url.includes("openrouter")) return stubs.openRouter;
        return stubs.nous;
      },
      listOpencodeModels: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return stubs.cliIds;
      },
      readOpencodeModelMeta: async () => stubs.meta,
      readNousKey: async () => stubs.nousKey,
    });

    // 5 concurrent requests on a cold cache
    const results = await Promise.all([
      catalog.getCatalog(),
      catalog.getCatalog(),
      catalog.getCatalog({ refresh: true }),
      catalog.getCatalog(),
      catalog.getCatalog({ refresh: true }),
    ]);

    // Exactly one fan-out: 1 openrouter fetch + 1 nous fetch = 2 fetch calls
    expect(stubs.fetchCalls.length).toBe(2);
    expect(results).toHaveLength(5);
    for (const res of results) {
      expect(res).toBe(results[0]);
    }
  });

  it("never leaks the Nous key into the response, disk cache, logs, or errors", async () => {
    const dir = await makeDir();
    const stubs = makeStubs();
    const fakeKey = "nous-FAKE-KEY-9f8e7d6c5b4a-DO-NOT-LEAK";
    stubs.nousKey = fakeKey;
    const logs: string[] = [];
    const errors: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args) => {
      logs.push(args.map(String).join(" "));
    });
    const errSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
      errors.push(args.map(String).join(" "));
    });

    let catalog: Catalog;
    try {
      catalog = await (
        await makeCatalog(dir, stubs)
      ).getCatalog({ refresh: true });
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
    }

    const responseText = JSON.stringify(catalog!);
    expect(responseText).not.toContain(fakeKey);
    const diskText = await readFile(join(dir, "models-catalog.json"), "utf8");
    expect(diskText).not.toContain(fakeKey);
    // The key travels in exactly one Authorization header.
    const authHeaders = stubs.fetchCalls
      .map((c) => c.headers?.Authorization)
      .filter(Boolean);
    expect(authHeaders).toEqual([`Bearer ${fakeKey}`]);
    expect(logs.join("\n")).not.toContain(fakeKey);
    expect(errors.join("\n")).not.toContain(fakeKey);
  });
});
