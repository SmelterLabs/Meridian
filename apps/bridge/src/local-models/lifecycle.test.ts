import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { LocalModelPlan, LocalModelProgress } from "../../../../shared/contracts/local-model-lifecycle.js";
import { LLAMA_SERVER, VLLM, closeFakeServers, fakeServer } from "../tests/local-model-servers.js";
import { fakeLlamaRouter, fakeLmStudio, fakeOllama, type FakeRuntime } from "../tests/local-model-lifecycle-servers.js";
import { LocalModelLifecycle, LocalModelLifecycleError } from "./lifecycle.js";
import { LocalModelsService } from "./service.js";
import { LocalModelSettingsStore } from "./settings.js";

let dir: string;
let engines: LocalModelLifecycle[];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "meridian-local-lifecycle-"));
  engines = [];
});

afterEach(async () => {
  for (const engine of engines) engine.dispose();
  await closeFakeServers();
  await rm(dir, { recursive: true, force: true });
});

/** An engine over the given servers, each on a "default port", checking every 15 ms. */
function engine(ports: readonly number[], options: { budgetMs?: number } = {}) {
  const service = new LocalModelsService({
    appDataDir: dir, log: () => {}, env: {}, cacheMs: 0,
    defaultPorts: ports.map((port, index) => ({ label: `Server ${index + 1}`, port })),
  });
  const settings = new LocalModelSettingsStore(dir);
  const lifecycle = new LocalModelLifecycle({ service, settings, pollMs: 15, budgetMs: options.budgetMs ?? 3000 });
  engines.push(lifecycle);
  const phases: LocalModelProgress[] = [];
  lifecycle.subscribe((progress) => phases.push(progress));
  return { lifecycle, settings, phases, messages: () => phases.map((progress) => progress.message) };
}

async function refusal(work: Promise<unknown>): Promise<LocalModelLifecycleError> {
  const error = await work.then(() => null, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(LocalModelLifecycleError);
  return error as LocalModelLifecycleError;
}

function gate(): { promise: Promise<void>; open: () => void } {
  let open = (): void => {};
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("Ollama", () => {
  let ollama: FakeRuntime;
  beforeEach(async () => {
    ollama = await fakeOllama(["sparrow:7b", "heron:latest", "wren:3b"], ["sparrow:7b"]);
  });

  it("swaps: unloads what is loaded, loads the model and waits for the server to list it", async () => {
    const { lifecycle, messages } = engine([ollama.server.port]);
    const plan = await lifecycle.plan({ endpointId: ollama.id, model: "heron:latest" });
    expect(plan).toMatchObject({
      action: "swap", loaded: ["sparrow:7b"], unload: ["sparrow:7b"], load: "heron:latest",
      activeTurns: [], blocked: null, needsAllowActiveTurns: false, endpointName: "Ollama",
      message: "Ollama will unload sparrow:7b, then load heron:latest.",
    });
    expect(ollama.posts).toEqual([]);

    const result = await lifecycle.apply({ token: plan.token });
    expect(result).toEqual({ endpointId: ollama.id, model: "heron:latest", action: "swap", loaded: ["heron:latest"] });
    expect(ollama.posts).toEqual([
      ["/api/generate", { model: "sparrow:7b", keep_alive: 0, stream: false }],
      ["/api/generate", { model: "heron:latest", keep_alive: "30m", stream: false }],
    ]);
    expect(messages()).toEqual(["Unloading sparrow:7b", "Loading heron:latest", "Ready"]);
    expect((await lifecycle.status()).operations).toEqual([]);
  });

  it("only loads when one model per server is switched off", async () => {
    const { lifecycle, settings, messages } = engine([ollama.server.port]);
    await settings.write({ oneModelPerServer: false });
    const plan = await lifecycle.plan({ endpointId: ollama.id, model: "heron:latest" });
    expect(plan).toMatchObject({ action: "load", unload: [], load: "heron:latest" });
    const result = await lifecycle.apply({ token: plan.token });
    expect([...result.loaded].sort()).toEqual(["heron:latest", "sparrow:7b"]);
    expect(messages()).toEqual(["Loading heron:latest", "Ready"]);
  });

  it("unloads a model on request", async () => {
    const { lifecycle, messages } = engine([ollama.server.port]);
    const plan = await lifecycle.plan({ endpointId: ollama.id, model: "sparrow:7b", unload: true });
    expect(plan).toMatchObject({ action: "unload", unload: ["sparrow:7b"], load: null });
    expect((await lifecycle.apply({ token: plan.token })).loaded).toEqual([]);
    expect(messages()).toEqual(["Unloading sparrow:7b", "Ready"]);
    expect(await lifecycle.plan({ endpointId: ollama.id, model: "sparrow:7b", unload: true }))
      .toMatchObject({ action: "none", token: null, message: "sparrow:7b is not loaded." });
  });

  it("has nothing to do for a model that is already the only one loaded", async () => {
    const { lifecycle } = engine([ollama.server.port]);
    expect(await lifecycle.plan({ endpointId: ollama.id, model: "sparrow:7b" }))
      .toMatchObject({ action: "none", token: null, message: "sparrow:7b is already loaded." });
    expect(await lifecycle.plan({ endpointId: ollama.id, model: "absent:1b" }))
      .toMatchObject({ action: "unavailable", token: null, message: "Ollama has no model named absent:1b." });
  });

  it("refuses to apply when the server changed after the plan, and returns the new plan", async () => {
    const { lifecycle } = engine([ollama.server.port]);
    const plan = await lifecycle.plan({ endpointId: ollama.id, model: "heron:latest" });
    ollama.loaded.add("wren:3b");
    const error = await refusal(lifecycle.apply({ token: plan.token }));
    expect(error).toMatchObject({ status: 409, code: "state_changed" });
    const next = error.detail?.plan as LocalModelPlan;
    expect([...next.unload].sort()).toEqual(["sparrow:7b", "wren:3b"]);
    expect(ollama.posts).toEqual([]);
    // The new plan can be confirmed as it is.
    expect((await lifecycle.apply({ token: next.token })).loaded).toEqual(["heron:latest"]);
  });

  it("refuses a token it never issued, or one already used", async () => {
    const { lifecycle } = engine([ollama.server.port]);
    expect(await refusal(lifecycle.apply({ token: "not-a-token" }))).toMatchObject({ status: 409, code: "plan_expired" });
    const plan = await lifecycle.plan({ endpointId: ollama.id, model: "heron:latest" });
    await lifecycle.apply({ token: plan.token });
    expect(await refusal(lifecycle.apply({ token: plan.token }))).toMatchObject({ code: "plan_expired" });
    expect(await refusal(lifecycle.plan({ endpointId: "default:1", model: "x" }))).toMatchObject({ status: 404 });
    expect(await refusal(lifecycle.plan({ endpointId: ollama.id }))).toMatchObject({ status: 400 });
  });

  it("refuses a swap while a turn runs on the model it would unload, and names the turn", async () => {
    const { lifecycle } = engine([ollama.server.port]);
    const finish = await lifecycle.admitTurn({ endpointId: ollama.id, model: "sparrow:7b", label: "Tidy the nest" });
    expect((await lifecycle.status()).turns).toMatchObject([{ model: "sparrow:7b", label: "Tidy the nest" }]);

    const plan = await lifecycle.plan({ endpointId: ollama.id, model: "heron:latest" });
    expect(plan.activeTurns).toMatchObject([{ label: "Tidy the nest" }]);
    expect(plan.blocked?.code).toBe("turn_running");
    expect(await refusal(lifecycle.apply({ token: plan.token }))).toMatchObject({ status: 409, code: "turn_running" });

    // A second turn that would need the swap is not started, and is told which turn is in the way.
    const error = await refusal(lifecycle.admitTurn({ endpointId: ollama.id, model: "heron:latest", label: "Count eggs" }));
    expect(error.message).toBe(
      'Ollama cannot switch to heron:latest: "Tidy the nest" is running on sparrow:7b, which would be unloaded. ' +
      "Wait for it to finish or stop it, then try again.");
    expect(ollama.posts).toEqual([]);

    finish();
    const release = await lifecycle.admitTurn({ endpointId: ollama.id, model: "heron:latest", label: "Count eggs" });
    expect([...ollama.loaded]).toEqual(["heron:latest"]);
    release();
  });

  it("unloads under a running turn only when told to, and counts the turns first", async () => {
    const { lifecycle } = engine([ollama.server.port]);
    const idle = await lifecycle.plan({ endpointId: ollama.id, model: "sparrow:7b", unload: true });
    const finish = await lifecycle.admitTurn({ endpointId: ollama.id, model: "sparrow:7b", label: "Tidy the nest" });
    // The count rose after the plan: the user has not been told, so nothing is unloaded.
    expect(await refusal(lifecycle.apply({ token: idle.token, allowActiveTurns: true }))).toMatchObject({ code: "state_changed" });

    const plan = await lifecycle.plan({ endpointId: ollama.id, model: "sparrow:7b", unload: true });
    expect(plan).toMatchObject({ action: "unload", needsAllowActiveTurns: true, blocked: null });
    expect(plan.activeTurns).toHaveLength(1);
    const error = await refusal(lifecycle.apply({ token: plan.token }));
    expect(error).toMatchObject({ status: 409, code: "active_turns" });
    expect(error.message).toBe("1 turn is running on sparrow:7b. Unloading it stops it.");
    expect(ollama.loaded.has("sparrow:7b")).toBe(true);

    const again = await lifecycle.plan({ endpointId: ollama.id, model: "sparrow:7b", unload: true });
    expect((await lifecycle.apply({ token: again.token, allowActiveTurns: true })).loaded).toEqual([]);
    finish();
  });

  it("loads the model by itself when a turn starts on one that is not loaded", async () => {
    const { lifecycle } = engine([ollama.server.port]);
    const seen: string[] = [];
    const finish = await lifecycle.admitTurn({
      endpointId: ollama.id, model: "heron:latest", label: "Count eggs", onProgress: (progress) => seen.push(progress.message),
    });
    expect(seen).toEqual(["Unloading sparrow:7b", "Loading heron:latest", "Ready"]);
    expect([...ollama.loaded]).toEqual(["heron:latest"]);
    finish();
    expect((await lifecycle.status()).turns).toEqual([]);
  });

  it("makes a turn wait for a swap in progress instead of starting in the middle of it", async () => {
    const { lifecycle } = engine([ollama.server.port]);
    const hold = gate();
    ollama.holdLoads = hold.promise;
    const plan = await lifecycle.plan({ endpointId: ollama.id, model: "heron:latest" });
    const applying = lifecycle.apply({ token: plan.token });
    await pause(60);

    let waited = 0;
    let admitted = false;
    const turn = lifecycle.admitTurn({ endpointId: ollama.id, model: "heron:latest", label: "Count eggs", onWait: () => { waited += 1; } })
      .then((finish) => { admitted = true; return finish; });
    await pause(60);
    expect(waited).toBe(1);
    expect(admitted).toBe(false);
    // A second change on the same server is refused while this one runs.
    const other = await refusal(lifecycle.apply({ token: plan.token }));
    expect(["plan_expired", "operation_running"]).toContain(other.code);

    hold.open();
    await applying;
    (await turn)();
    expect(admitted).toBe(true);
    expect(ollama.posts.filter(([, body]) => body.keep_alive === "30m")).toHaveLength(1);
  });

  it("gives up when the model is not ready within the budget", async () => {
    const { lifecycle, messages, phases } = engine([ollama.server.port], { budgetMs: 150 });
    ollama.neverReady = true;
    const plan = await lifecycle.plan({ endpointId: ollama.id, model: "heron:latest" });
    const error = await refusal(lifecycle.apply({ token: plan.token }));
    expect(error.status === 504 || error.status === 502).toBe(true);
    expect(phases.at(-1)?.phase).toBe("failed");
    expect(messages().at(-1)).toMatch(/^Failed: /);
    expect((await lifecycle.status()).operations).toEqual([]);
  });

  it("can be cancelled while the model is loading", async () => {
    const { lifecycle, phases } = engine([ollama.server.port]);
    ollama.holdLoads = new Promise(() => {});
    const plan = await lifecycle.plan({ endpointId: ollama.id, model: "heron:latest" });
    const applying = refusal(lifecycle.apply({ token: plan.token }));
    await pause(60);
    expect((await lifecycle.status()).operations).toMatchObject([{ phase: "loading", model: "heron:latest" }]);
    expect(lifecycle.cancel(ollama.id)).toBe(true);
    expect(await applying).toMatchObject({ status: 409, code: "cancelled" });
    expect(phases.at(-1)).toMatchObject({ phase: "failed", cancelled: true, message: "Failed: Cancelled." });
    expect(lifecycle.cancel(ollama.id)).toBe(false);
  });

  it("ends a swap a turn started when that turn is stopped", async () => {
    const { lifecycle } = engine([ollama.server.port]);
    ollama.holdLoads = new Promise(() => {});
    const stop = new AbortController();
    const turn = refusal(lifecycle.admitTurn({ endpointId: ollama.id, model: "heron:latest", label: "Count eggs", signal: stop.signal }));
    await pause(60);
    stop.abort();
    expect(await turn).toMatchObject({ code: "cancelled" });
    expect((await lifecycle.status()).turns).toEqual([]);
  });

  it("fails when the server dies in the middle of a load", async () => {
    const { lifecycle, phases } = engine([ollama.server.port]);
    ollama.holdLoads = new Promise(() => {});
    const plan = await lifecycle.plan({ endpointId: ollama.id, model: "heron:latest" });
    const applying = refusal(lifecycle.apply({ token: plan.token }));
    await pause(60);
    await ollama.server.close();
    const error = await applying;
    expect(error.status).toBe(502);
    expect(error.message).toMatch(/stopped answering|connection to the server failed/);
    expect(phases.at(-1)?.phase).toBe("failed");
  });

  it("says so when the server is not running", async () => {
    const { lifecycle } = engine([ollama.server.port]);
    await ollama.server.close();
    const error = await refusal(lifecycle.admitTurn({ endpointId: ollama.id, model: "heron:latest", label: "Count eggs" }));
    expect(error).toMatchObject({ status: 409, code: "server_unavailable", message: "Server 1 is not running. Start it, then try again." });
  });
});

describe("other runtimes", () => {
  it("LM Studio: unloads by instance id and loads by model key", async () => {
    const studio = await fakeLmStudio(["aviary/kestrel-12b", "aviary/wren-3b"], ["aviary/kestrel-12b"]);
    const { lifecycle, messages } = engine([studio.server.port]);
    const plan = await lifecycle.plan({ endpointId: studio.id, model: "aviary/wren-3b" });
    expect(plan).toMatchObject({ action: "swap", unload: ["aviary/kestrel-12b"], load: "aviary/wren-3b" });
    expect((await lifecycle.apply({ token: plan.token })).loaded).toEqual(["aviary/wren-3b"]);
    expect(studio.posts).toEqual([
      ["/api/v1/models/unload", { instance_id: "aviary/kestrel-12b#1" }],
      ["/api/v1/models/load", { model: "aviary/wren-3b" }],
    ]);
    expect(messages()).toEqual(["Unloading aviary/kestrel-12b", "Loading aviary/wren-3b", "Ready"]);
  });

  it("llama.cpp router: asks for the load and waits until the model's status is loaded", async () => {
    const router = await fakeLlamaRouter(["nest/osprey-9b:Q4", "nest/pipit-2b:Q8"], ["nest/osprey-9b:Q4"]);
    const { lifecycle } = engine([router.server.port]);
    const plan = await lifecycle.plan({ endpointId: router.id, model: "nest/pipit-2b:Q8" });
    expect(plan).toMatchObject({ action: "swap", unload: ["nest/osprey-9b:Q4"], load: "nest/pipit-2b:Q8" });
    expect((await lifecycle.apply({ token: plan.token })).loaded).toEqual(["nest/pipit-2b:Q8"]);
    expect(router.posts).toEqual([
      ["/models/unload?wait=1", { model: "nest/osprey-9b:Q4" }],
      ["/models/load", { model: "nest/pipit-2b:Q8" }],
    ]);
  });

  it("llama.cpp router: times out when the model never reports loaded", async () => {
    const router = await fakeLlamaRouter(["nest/pipit-2b:Q8"]);
    router.neverReady = true;
    const { lifecycle, messages } = engine([router.server.port], { budgetMs: 120 });
    const plan = await lifecycle.plan({ endpointId: router.id, model: "nest/pipit-2b:Q8" });
    expect(await refusal(lifecycle.apply({ token: plan.token }))).toMatchObject({ status: 504, code: "timeout" });
    expect(messages().at(-1)).toBe("Failed: llama.cpp was still loading nest/pipit-2b:Q8 after 1 minutes.");
  });

  it("llama.cpp router: a sleeping model is ready without a load request", async () => {
    const router = await fakeLlamaRouter(["nest/sleepy-5b:Q4"], [], ["nest/sleepy-5b:Q4"]);
    const { lifecycle } = engine([router.server.port]);
    (await lifecycle.admitTurn({ endpointId: router.id, model: "nest/sleepy-5b:Q4", label: "Count eggs" }))();
    expect(router.posts).toEqual([]);
  });

  it("a server that serves one model cannot be changed, and says so", async () => {
    const plain = await fakeServer(LLAMA_SERVER);
    const vllm = await fakeServer(VLLM);
    const { lifecycle } = engine([plain.port, vllm.port]);
    const served = await lifecycle.plan({ endpointId: `default:${plain.port}`, model: "osprey-9b-q4" });
    expect(served).toMatchObject({
      action: "none", token: null, message: "osprey-9b-q4 is served by this server; it cannot be changed from Meridian.",
    });
    expect(await lifecycle.plan({ endpointId: `default:${plain.port}`, model: "osprey-9b-q4", unload: true }))
      .toMatchObject({ action: "unavailable", token: null });
    expect(await lifecycle.plan({ endpointId: `default:${vllm.port}`, model: "nest/other-1b" })).toMatchObject({
      action: "unavailable", message: "vLLM is not serving nest/other-1b. What it serves cannot be changed from Meridian.",
    });

    // A turn on the served model starts; one on any other model fails with the same words.
    (await lifecycle.admitTurn({ endpointId: `default:${vllm.port}`, model: "nest/falcon-20b", label: "Count eggs" }))();
    const error = await refusal(lifecycle.admitTurn({ endpointId: `default:${vllm.port}`, model: "nest/other-1b", label: "Count eggs" }));
    expect(error.message).toBe("vLLM is not serving nest/other-1b. What it serves cannot be changed from Meridian.");
    expect(plain.requests.concat(vllm.requests).some((line) => line.startsWith("POST"))).toBe(false);
  });

  it("keeps two servers apart: a slow load on one does not hold up the other", async () => {
    const slow = await fakeOllama(["sparrow:7b", "heron:latest"], ["sparrow:7b"]);
    const quick = await fakeLmStudio(["aviary/kestrel-12b", "aviary/wren-3b"], ["aviary/kestrel-12b"]);
    const { lifecycle } = engine([slow.server.port, quick.server.port]);
    const hold = gate();
    slow.holdLoads = hold.promise;
    const slowPlan = await lifecycle.plan({ endpointId: slow.id, model: "heron:latest" });
    const slowApply = lifecycle.apply({ token: slowPlan.token });
    await pause(40);

    const quickPlan = await lifecycle.plan({ endpointId: quick.id, model: "aviary/wren-3b" });
    expect((await lifecycle.apply({ token: quickPlan.token })).loaded).toEqual(["aviary/wren-3b"]);
    (await lifecycle.admitTurn({ endpointId: quick.id, model: "aviary/wren-3b", label: "Count eggs" }))();
    expect((await lifecycle.status()).operations).toMatchObject([{ endpointId: slow.id, phase: "loading" }]);
    // A turn on the quick server's model is no reason to refuse the slow one's swap.
    hold.open();
    expect((await slowApply).loaded).toEqual(["heron:latest"]);
  });
});
