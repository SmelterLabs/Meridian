import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { endpointPaths, isAllowedAddress, isLoopbackAddress, isPrivateAddress, mayCarryKey, normalizeBaseUrl } from "./address.js";
import { LOCAL_ENDPOINTS_FILE, LocalEndpointStore, LocalEndpointsInputError, parseEndpointsUpdate } from "./endpoints.js";
import { pinAddresses } from "./http.js";

describe("base URLs", () => {
  it("accepts plain HTTP(S) URLs and drops the trailing slash", () => {
    expect(normalizeBaseUrl("http://127.0.0.1:8000/v1/")).toBe("http://127.0.0.1:8000/v1");
    expect(normalizeBaseUrl(" https://models.example.test ")).toBe("https://models.example.test");
    expect(normalizeBaseUrl("http://[::1]:1234/v1")).toBe("http://[::1]:1234/v1");
    expect(normalizeBaseUrl("http://192.168.1.20:11434")).toBe("http://192.168.1.20:11434");
  });

  it.each([
    "http://user:pass@localhost/v1",
    "http://localhost/v1?key=x",
    "http://localhost/#x",
    "file:///tmp/file",
    "ftp://localhost/v1",
    "localhost:8000",
    "http://local host/v1",
    "http://localhost\\v1",
    "http://localhost:0/v1",
    "",
    "x".repeat(2100),
    // Addresses probes never contact.
    "http://169.254.169.254/v1",
    "http://[fe80::1]/v1",
    "http://[::ffff:169.254.169.254]/v1",
    "http://0.0.0.0:8000/v1",
    "http://[::]/v1",
    "http://224.0.0.1/v1",
    "http://255.255.255.255/v1",
  ])("refuses %s", (url) => {
    expect(() => normalizeBaseUrl(url)).toThrow();
  });

  it("classifies addresses", () => {
    for (const address of ["127.0.0.1", "10.0.0.5", "192.168.1.20", "::1", "2001:db8::1", "::ffff:10.0.0.5"]) {
      expect(isAllowedAddress(address), address).toBe(true);
    }
    for (const address of ["169.254.0.1", "fe80::1", "febf::1", "ff02::1", "::", "0.0.0.0", "240.0.0.1", "::ffff:a9fe:a9fe", "not-an-address"]) {
      expect(isAllowedAddress(address), address).toBe(false);
    }
    expect(isLoopbackAddress("127.5.5.5")).toBe(true);
    expect(isLoopbackAddress("::1")).toBe(true);
    expect(isLoopbackAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackAddress("192.168.1.20")).toBe(false);
  });

  it("knows the private ranges by their exact edges, in both address families", () => {
    for (const address of [
      "10.0.0.0", "10.255.255.255", "172.16.0.0", "172.31.255.255", "192.168.0.1", "100.64.0.0", "100.127.255.255",
      "fc00::1", "fd7a:115c:a1e0::1", "::ffff:10.0.0.5",
    ]) expect(isPrivateAddress(address), address).toBe(true);
    for (const address of [
      "9.255.255.255", "11.0.0.0", "172.15.255.255", "172.32.0.0", "192.167.1.1", "192.169.1.1", "100.63.255.255", "100.128.0.0",
      "203.0.113.5", "2001:db8::1", "fbff::1", "fe00::1", "::ffff:203.0.113.5", "fc00.example.test", "10.0.0.5.example.test",
    ]) expect(isPrivateAddress(address), address).toBe(false);
  });

  it("lets a key travel over HTTPS, or over HTTP inside this computer and private networks", () => {
    for (const url of [
      "https://models.example.test/v1", "https://203.0.113.5/v1", "http://localhost:8000", "http://127.0.0.1:1", "http://[::1]:1",
      "http://192.168.1.20:11434/v1", "http://100.100.1.2:1", "http://[fd7a:115c:a1e0::1]:1",
    ]) expect(mayCarryKey(new URL(url)), url).toBe(true);
    for (const url of ["http://203.0.113.5/v1", "http://[2001:db8::1]/v1", "http://models.example.test/v1", "http://tower/v1", "http://localhost.example.test/v1"]) {
      expect(mayCarryKey(new URL(url)), url).toBe(false);
    }
  });

  it("finds the server root and the OpenAI-compatible base", () => {
    expect(endpointPaths("http://127.0.0.1:8000")).toEqual({ root: "http://127.0.0.1:8000", openaiBase: "http://127.0.0.1:8000/v1" });
    expect(endpointPaths("http://127.0.0.1:8000/v1")).toEqual({ root: "http://127.0.0.1:8000", openaiBase: "http://127.0.0.1:8000/v1" });
    expect(endpointPaths("https://models.example.test/gateway/v1")).toEqual({
      root: "https://models.example.test/gateway", openaiBase: "https://models.example.test/gateway/v1",
    });
  });

  it("checks a literal address without a lookup and every address of a name", async () => {
    const neverResolve = async () => { throw new Error("no lookup expected"); };
    await expect(pinAddresses(new URL("http://127.0.0.1:1/"), { resolve: neverResolve })).resolves.toBeNull();
    await expect(pinAddresses(new URL("http://169.254.1.1/"), { resolve: neverResolve })).rejects.toThrow("not supported");
    await expect(pinAddresses(new URL("http://models.example.test/"), {
      resolve: async () => [{ address: "10.0.0.5", family: 4 }, { address: "fe80::1", family: 6 }],
    })).rejects.toThrow("not supported");
    await expect(pinAddresses(new URL("http://models.example.test/"), {
      resolve: async () => [{ address: "10.0.0.5", family: 4 }],
    })).resolves.toEqual([{ address: "10.0.0.5", family: 4 }]);
    await expect(pinAddresses(new URL("http://models.example.test/"), {
      resolve: () => new Promise(() => {}), timeoutMs: 30,
    })).rejects.toMatchObject({ code: "ETIMEDOUT" });
  });
});

describe("endpoint list", () => {
  const ids = () => {
    let next = 0;
    return () => `ep-${++next}`;
  };

  it("keeps given ids, numbers new rows and trims fields", () => {
    expect(parseEndpointsUpdate({
      endpoints: [
        { id: "ep-kept", name: "  Tower  ", baseUrl: "http://192.168.1.20:11434/v1/", apiKeyEnv: " MERIDIAN_LOCAL_MODEL_TOWER " },
        { name: "Laptop", baseUrl: "http://127.0.0.1:9000", apiKeyEnv: "" },
      ],
    }, ids())).toEqual([
      { id: "ep-kept", name: "Tower", baseUrl: "http://192.168.1.20:11434/v1", apiKeyEnv: "MERIDIAN_LOCAL_MODEL_TOWER" },
      { id: "ep-1", name: "Laptop", baseUrl: "http://127.0.0.1:9000", apiKeyEnv: null },
    ]);
  });

  it.each([
    ["not an object", null],
    ["no list", { endpoints: "none" }],
    ["an extra top-level field", { endpoints: [], apiKey: "x" }],
    ["a row that is not an object", { endpoints: ["http://127.0.0.1:1"] }],
    ["no name", { endpoints: [{ baseUrl: "http://127.0.0.1:1" }] }],
    ["a blank name", { endpoints: [{ name: "  ", baseUrl: "http://127.0.0.1:1" }] }],
    ["a bad URL", { endpoints: [{ name: "A", baseUrl: "http://user:pw@127.0.0.1:1" }] }],
    ["a link-local address", { endpoints: [{ name: "A", baseUrl: "http://169.254.169.254/v1" }] }],
    ["a key in place of a variable name", { endpoints: [{ name: "A", baseUrl: "http://127.0.0.1:1", apiKeyEnv: "sk-abc.def" }] }],
    ...["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GITHUB_TOKEN", "MERIDIAN_LOCAL_MODEL_", "MERIDIAN_LOCAL_MODEL_key", "MERIDIAN_LOCAL_MODEL_A-B",
      "MY_MERIDIAN_LOCAL_MODEL_A", "meridian_local_model_A", "MERIDIAN_LOCAL_MODEL_A}{env:PATH", `MERIDIAN_LOCAL_MODEL_${"A".repeat(108)}`, 7,
    ].map((apiKeyEnv): [string, unknown] => [`the key variable ${String(apiKeyEnv).slice(0, 40)}`, { endpoints: [{ name: "A", baseUrl: "http://127.0.0.1:1", apiKeyEnv }] }]),
    ["a key over plain HTTP to a public address", { endpoints: [{ name: "A", baseUrl: "http://203.0.113.5/v1", apiKeyEnv: "MERIDIAN_LOCAL_MODEL_A" }] }],
    ["a key over plain HTTP to a host name", { endpoints: [{ name: "A", baseUrl: "http://models.example.test/v1", apiKeyEnv: "MERIDIAN_LOCAL_MODEL_A" }] }],
    ["a key field", { endpoints: [{ name: "A", baseUrl: "http://127.0.0.1:1", apiKey: "secret" }] }],
    ["a bad id", { endpoints: [{ id: "../x", name: "A", baseUrl: "http://127.0.0.1:1" }] }],
    ["a repeated id", { endpoints: [{ id: "a", name: "A", baseUrl: "http://127.0.0.1:1" }, { id: "a", name: "B", baseUrl: "http://127.0.0.1:2" }] }],
    ["a repeated address", { endpoints: [{ name: "A", baseUrl: "http://127.0.0.1:1/v1" }, { name: "B", baseUrl: "http://127.0.0.1:1/v1/" }] }],
    ["too many rows", { endpoints: Array.from({ length: 33 }, (_, n) => ({ name: `E${n}`, baseUrl: `http://127.0.0.1:${n + 1}` })) }],
  ])("refuses %s", (_label, body) => {
    expect(() => parseEndpointsUpdate(body)).toThrow(LocalEndpointsInputError);
  });

  it("takes a public address with a key over HTTPS, and over HTTP without one", () => {
    const rows = [
      { id: "a", name: "A", baseUrl: "https://models.example.test/v1", apiKeyEnv: "MERIDIAN_LOCAL_MODEL_2" },
      { id: "b", name: "B", baseUrl: "http://models.example.test/v1", apiKeyEnv: null },
    ];
    expect(parseEndpointsUpdate({ endpoints: rows })).toEqual(rows);
  });

  it("says what a key variable must be called and when HTTPS is needed, without repeating what was typed", () => {
    const save = (baseUrl: string, apiKeyEnv: string) => () => parseEndpointsUpdate({ endpoints: [{ name: "A", baseUrl, apiKeyEnv }] });
    expect(save("http://127.0.0.1:1", "sk-abc.def")).toThrow(/^Endpoint 1: .*starts with MERIDIAN_LOCAL_MODEL_ /);
    expect(save("http://127.0.0.1:1", "sk-abc.def")).not.toThrow(/sk-abc/);
    expect(save("http://203.0.113.5", "MERIDIAN_LOCAL_MODEL_A")).toThrow(/^Endpoint 1: .*https:\/\//);
  });
});

describe("endpoint store", () => {
  let dir: string;
  let logged: string[];
  let store: LocalEndpointStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "meridian-local-endpoints-"));
    logged = [];
    store = new LocalEndpointStore(dir, { log: (message) => logged.push(message) });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("reads a missing file as an empty list", async () => {
    await expect(store.list()).resolves.toEqual([]);
    expect(logged).toEqual([]);
  });

  it("replaces the file whole and leaves no temporary file", async () => {
    const rows = [{ id: "ep-1", name: "Tower", baseUrl: "http://192.168.1.20:11434/v1", apiKeyEnv: "MERIDIAN_LOCAL_MODEL_TOWER" }];
    await store.replace(rows);
    await expect(store.list()).resolves.toEqual(rows);
    await store.replace([]);
    await expect(store.list()).resolves.toEqual([]);
    expect(await readdir(dir)).toEqual([LOCAL_ENDPOINTS_FILE]);
    expect(JSON.parse(await readFile(join(dir, LOCAL_ENDPOINTS_FILE), "utf8"))).toEqual({ version: 1, endpoints: [] });
  });

  it("skips a saved row that is no longer valid and keeps the rest", async () => {
    await writeFile(join(dir, LOCAL_ENDPOINTS_FILE), JSON.stringify({
      version: 1,
      endpoints: [
        { id: "ep-1", name: "Good", baseUrl: "http://127.0.0.1:9000/v1", apiKeyEnv: null },
        { id: "ep-2", name: "Bad", baseUrl: "http://169.254.169.254/v1", apiKeyEnv: null },
        { name: "No id", baseUrl: "http://127.0.0.1:9001/v1" },
      ],
    }));
    expect((await store.list()).map((row) => row.id)).toEqual(["ep-1"]);
    expect(logged).toHaveLength(2);
  });

  it("keeps a server saved with a key variable that is no longer allowed, without the key", async () => {
    const row = (id: string, baseUrl: string, apiKeyEnv: unknown) => ({ id, name: id, baseUrl, apiKeyEnv });
    await writeFile(join(dir, LOCAL_ENDPOINTS_FILE), JSON.stringify({
      version: 1,
      endpoints: [
        row("foreign", "http://127.0.0.1:9000/v1", "OPENAI_API_KEY"),
        row("plaintext", "http://models.example.test/v1", "MERIDIAN_LOCAL_MODEL_A"),
        row("fine", "http://127.0.0.1:9001/v1", "MERIDIAN_LOCAL_MODEL_A"),
      ],
    }));
    expect((await store.list()).map((saved) => [saved.id, saved.apiKeyEnv])).toEqual([
      ["foreign", null], ["plaintext", null], ["fine", "MERIDIAN_LOCAL_MODEL_A"],
    ]);
    expect(logged).toHaveLength(2);
    expect(logged.join()).not.toContain("OPENAI_API_KEY");
  });

  it("ignores a file that is not a list and keeps a copy of it when the list is next saved", async () => {
    await writeFile(join(dir, LOCAL_ENDPOINTS_FILE), "{ endpoints: oops");
    await expect(store.list()).resolves.toEqual([]);
    await store.replace([{ id: "ep-1", name: "New", baseUrl: "http://127.0.0.1:9000", apiKeyEnv: null }]);
    expect(await readFile(join(dir, `${LOCAL_ENDPOINTS_FILE}.bak`), "utf8")).toBe("{ endpoints: oops");
    expect((await store.list()).map((row) => row.name)).toEqual(["New"]);
  });

  it("keeps a backup even when saving over a damaged or partially invalid file without listing first", async () => {
    await writeFile(join(dir, LOCAL_ENDPOINTS_FILE), "{ broken");
    await store.replace([{ id: "ep-1", name: "Fresh", baseUrl: "http://127.0.0.1:9000", apiKeyEnv: null }]);
    expect(await readFile(join(dir, `${LOCAL_ENDPOINTS_FILE}.bak`), "utf8")).toBe("{ broken");

    const withBadRow = JSON.stringify({
      version: 1,
      endpoints: [
        { id: "ep-1", name: "Good", baseUrl: "http://127.0.0.1:9000/v1", apiKeyEnv: null },
        { id: "ep-2", name: "Bad", baseUrl: "http://169.254.169.254/v1", apiKeyEnv: null },
      ],
    });
    await writeFile(join(dir, LOCAL_ENDPOINTS_FILE), withBadRow);
    await store.replace([{ id: "ep-1", name: "Good", baseUrl: "http://127.0.0.1:9000/v1", apiKeyEnv: null }]);
    expect(await readFile(join(dir, `${LOCAL_ENDPOINTS_FILE}.bak`), "utf8")).toBe(withBadRow);
  });

  it("refuses to save over an endpoints path that cannot be read as a file", async () => {
    await mkdir(join(dir, LOCAL_ENDPOINTS_FILE));
    await expect(store.replace([{ id: "ep-1", name: "New", baseUrl: "http://127.0.0.1:9000", apiKeyEnv: null }])).rejects.toThrow(/could not read/i);
  });
});
