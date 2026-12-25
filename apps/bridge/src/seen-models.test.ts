import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AccountStore, DurableAccountManager } from "./account-store.js";
import { MODEL_DEFAULTS_HARNESSES } from "./model-defaults-policy.js";
import type { FleetInventory, ModelFleetSnapshot } from "./model-fleet-types.js";
import type { ModelFleet } from "./model-fleet.js";
import { ModelsCatalog } from "./models-catalog.js";
import { ProfilesStore } from "./profiles.js";
import { MAX_SEEN_REQUEST, SeenModelsError, SeenModelsStore, checkSeenRequest } from "./seen-models.js";
import { createBridgeServer, type BridgeServer } from "./server.js";
import { UsageRosterService } from "./usage/roster.js";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "meridian-seen-models-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A reading of every CLI's list: one model each unless named otherwise. */
function inventory(models: Partial<Record<(typeof MODEL_DEFAULTS_HARNESSES)[number], string[]>> = {}): FleetInventory {
  const harnesses = {} as Record<string, unknown>;
  for (const provider of MODEL_DEFAULTS_HARNESSES) {
    harnesses[provider] = {
      source: "live", error: null,
      models: (models[provider] ?? [`${provider}-one`]).map((id) => ({ id, label: id.toUpperCase(), efforts: null })),
    };
  }
  return harnesses as FleetInventory;
}

describe("the models marked seen", () => {
  const file = () => join(root, "seen-models.json");

  it("takes the first reading of each CLI's list as seen, so an install announces nothing it already had", async () => {
    const store = new SeenModelsStore(root);
    expect(existsSync(file())).toBe(false);
    expect(store.reconcile(inventory({ claude: ["opus", "sonnet"] }), "2026-12-01T00:00:00.000Z")).toEqual([]);
    const saved = JSON.parse(await readFile(file(), "utf8"));
    expect(saved.seededProviders).toEqual([...MODEL_DEFAULTS_HARNESSES]);
    expect(saved.seen["claude:opus"]).toBe("2026-12-01T00:00:00.000Z");
    expect(saved.seen["claude:sonnet"]).toBe("2026-12-01T00:00:00.000Z");
  });

  it("announces a model a CLI starts to offer, to every reader, until it is marked seen", () => {
    const pc = new SeenModelsStore(root);
    pc.reconcile(inventory());
    const next = inventory({ claude: ["claude-one", "claude-two"], codex: ["codex-one", "codex-two"] });
    const fresh = [
      { provider: "claude", id: "claude-two", label: "CLAUDE-TWO" },
      { provider: "codex", id: "codex-two", label: "CODEX-TWO" },
    ];
    expect(pc.reconcile(next)).toEqual(fresh);
    // Another device reads the same file: the same two, and reading marks nothing.
    const phone = new SeenModelsStore(root);
    expect(phone.reconcile(next)).toEqual(fresh);
    expect(phone.reconcile(next)).toEqual(fresh);

    phone.markSeen([{ provider: "claude", id: "claude-two" }]);
    expect(pc.reconcile(next)).toEqual([fresh[1]]);
    pc.markSeen([{ provider: "codex", id: "codex-two" }]);
    expect(phone.reconcile(next)).toEqual([]);
    // Marked once is marked for good, also when the CLI stops and starts offering it again.
    expect(phone.reconcile(inventory())).toEqual([]);
    expect(phone.reconcile(next)).toEqual([]);
  });

  it("does not count an empty list or a failed reading as the first reading", () => {
    const store = new SeenModelsStore(root);
    const first = inventory();
    (first as unknown as Record<string, unknown>).codex = { source: "static", error: "CLI timed out", models: [{ id: "built-in", label: "Built in", efforts: null }] };
    (first as unknown as Record<string, unknown>).grok = { source: "live", error: null, models: [] };
    expect(store.reconcile(first)).toEqual([]);
    // Codex and Grok answer later with their real lists: taken as seen whole, not announced as new.
    expect(store.reconcile(inventory({ codex: ["gpt-a", "gpt-b"], grok: ["grok-a"] }))).toEqual([]);
    expect(store.reconcile(inventory({ codex: ["gpt-a", "gpt-b", "gpt-c"], grok: ["grok-a"] }))).toEqual([
      { provider: "codex", id: "gpt-c", label: "GPT-C" },
    ]);
    // A failed reading afterwards announces nothing either.
    expect(store.reconcile(first)).toEqual([]);
  });

  it("reads a damaged file as nothing saved and fills it in quietly", async () => {
    const store = new SeenModelsStore(root);
    store.reconcile(inventory());
    await writeFile(file(), "{ not json");
    expect(store.reconcile(inventory({ claude: ["claude-one", "claude-two"] }))).toEqual([]);
    expect(JSON.parse(await readFile(file(), "utf8")).seen).toHaveProperty("claude:claude-two");
  });

  it("refuses a request that is not a list of models", () => {
    const tooMany = Array.from({ length: MAX_SEEN_REQUEST + 1 }, (_, n) => ({ provider: "claude", id: `m${n}` }));
    for (const bad of [null, [], {}, { models: "claude" }, { models: [{ provider: "nobody", id: "x" }] }, { models: [{ provider: "claude" }] },
      { models: [{ provider: "claude", id: "" }] }, { models: [null] }, { models: tooMany }]) {
      expect(() => checkSeenRequest(bad), JSON.stringify(bad)?.slice(0, 80)).toThrow(SeenModelsError);
    }
    expect(checkSeenRequest({ models: [{ provider: "muse", id: "spark", label: "ignored" }] })).toEqual([{ provider: "muse", id: "spark" }]);
  });
});

describe("GET /models/new and POST /models/new/seen", () => {
  const headers = { Authorization: "Bearer seen-token", "Content-Type": "application/json" };
  let bridge: BridgeServer;
  let base: string;
  let listed: FleetInventory;

  async function start(modelFleet: ModelFleet | null) {
    bridge = createBridgeServer({
      config: { host: "127.0.0.1", port: 0, appDataDir: root, tokenFile: join(root, "unused"), maxBodyBytes: 65536, taskHome: join(root, "tasks") },
      token: "seen-token",
      accountManager: new DurableAccountManager(new AccountStore(root)),
      profilesStore: new ProfilesStore(root),
      usageRoster: new UsageRosterService({ fetch: async () => new Response("{}") }),
      modelsCatalog: new ModelsCatalog(root),
      modelFleet,
      uiDir: root,
      termhostOrigin: "http://127.0.0.1:1",
    });
    await new Promise<void>((done) => bridge.server.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(bridge.server.address() as AddressInfo).port}`;
  }

  const fleet = (): ModelFleet => ({
    snapshot: async () => ({ schema: "meridian-model-fleet/v1", refreshedAt: null, harnesses: listed, defaults: {}, lastChanges: [] }) as unknown as ModelFleetSnapshot,
  }) as unknown as ModelFleet;

  afterEach(async () => {
    await bridge.close();
  });

  const read = async () => (await fetch(base + "/models/new", { headers })).json();
  const mark = (body: unknown) => fetch(base + "/models/new/seen", { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });

  it("gives two browsers the same new models, and a model marked from one is gone from the other", async () => {
    listed = inventory();
    await start(fleet());
    expect(await read()).toEqual({ models: [] });
    listed = inventory({ claude: ["claude-one", "claude-two"], grok: ["grok-one", "grok-two"] });
    const both = { models: [
      { provider: "claude", id: "claude-two", label: "CLAUDE-TWO" },
      { provider: "grok", id: "grok-two", label: "GROK-TWO" },
    ] };
    expect(await read()).toEqual(both);
    expect(await read()).toEqual(both);

    const marked = await mark({ models: [{ provider: "claude", id: "claude-two" }] });
    expect(marked.status).toBe(200);
    expect(await marked.json()).toEqual({ models: [both.models[1]] });
    expect(await read()).toEqual({ models: [both.models[1]] });
    // Kept in the data folder: a Bridge restart reads the same list.
    expect(new SeenModelsStore(root).reconcile(listed)).toEqual([both.models[1]]);
  });

  it("refuses what it does not understand, needs the token, and changes nothing then", async () => {
    listed = inventory();
    await start(fleet());
    await read();
    listed = inventory({ codex: ["codex-one", "codex-two"] });
    expect((await mark("{ not json")).status).toBe(400);
    const bad = await mark({ models: [{ provider: "nobody", id: "x" }] });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toBe("Each model needs a provider Meridian knows and the model's id.");
    expect((await fetch(base + "/models/new")).status).toBe(401);
    expect((await fetch(base + "/models/new/seen", { method: "POST", body: "{}" })).status).toBe(401);
    expect((await fetch(base + "/models/new", { method: "POST", headers, body: "{}" })).status).toBe(405);
    expect((await fetch(base + "/models/new/seen", { headers })).status).toBe(405);
    expect(await read()).toEqual({ models: [{ provider: "codex", id: "codex-two", label: "CODEX-TWO" }] });
  });

  it("answers 503 without a model inventory", async () => {
    await start(null);
    expect((await fetch(base + "/models/new", { headers })).status).toBe(503);
    expect((await mark({ models: [] })).status).toBe(503);
  });
});
