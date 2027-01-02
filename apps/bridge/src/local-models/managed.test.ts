import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { LocalModelProgress } from "../../../../shared/contracts/local-model-lifecycle.js";
import { FAKE_PROGRAM, OneModelServer, fakeProgram, fakeRunner, freePort, type FakeRunner } from "../tests/one-model-servers.js";
import { LocalModelCatalog } from "./catalog.js";
import { LocalModelCommandInputError, parseCommandFields, parseProgram } from "./commands.js";
import { LocalModelLifecycle, LocalModelLifecycleError } from "./lifecycle.js";
import { opencodeLocalProviders } from "./provider.js";
import { LocalModelsService } from "./service.js";
import { LocalModelSettingsStore } from "./settings.js";

let dir: string;
let osprey: OneModelServer;
let pipit: OneModelServer;
let service: LocalModelsService;
let runner: FakeRunner;
let conflict: boolean | null;
let progress: LocalModelProgress[];

/** A lifecycle engine over the real detection service, with a fake runner and short budgets. */
function engine(budgetMs = 2000): LocalModelLifecycle {
  const lifecycle = new LocalModelLifecycle({
    service,
    settings: new LocalModelSettingsStore(dir),
    commands: service.commands,
    runCommand: runner.run,
    portInUse: async () => conflict,
    budgetMs,
    pollMs: 20,
  });
  lifecycle.subscribe((step) => progress.push(step));
  return lifecycle;
}

/** Two one-model servers on two ports, both models in one group: one GPU, one model at a time. */
async function saveGroup(): Promise<void> {
  await service.replaceEndpoints({
    endpoints: [
      { id: "ep-osprey", name: "Osprey box", baseUrl: osprey.base },
      { id: "ep-pipit", name: "Pipit box", baseUrl: pipit.base },
    ],
  });
  await service.commands.set("ep-osprey", "osprey-9b", {
    start: fakeProgram("serve", String(osprey.port), "osprey-9b"), stop: fakeProgram("stop", String(osprey.port)), group: "gpu-0", conflictPort: null,
  });
  await service.commands.set("ep-pipit", "pipit-2b", {
    start: fakeProgram("serve", String(pipit.port), "pipit-2b"), stop: fakeProgram("stop", String(pipit.port)), group: "gpu-0", conflictPort: 7777,
  });
  service.invalidate();
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "meridian-local-managed-"));
  osprey = new OneModelServer(await freePort());
  pipit = new OneModelServer(await freePort());
  service = new LocalModelsService({ appDataDir: dir, defaultPorts: [], log: () => {}, env: {}, cacheMs: 0 });
  runner = fakeRunner([osprey, pipit]);
  conflict = false;
  progress = [];
  await saveGroup();
});

afterEach(async () => {
  await osprey.down();
  await pipit.down();
  await rm(dir, { recursive: true, force: true });
});

const planLoad = (lifecycle: LocalModelLifecycle, endpointId: string, model: string, unload = false) =>
  lifecycle.plan({ endpointId, model, ...(unload ? { unload: true } : {}) });

describe("what can be saved", () => {
  it("takes a full program path and its arguments one by one", () => {
    expect(parseProgram({ executable: ` ${FAKE_PROGRAM} `, args: ["-m", "models/a b.gguf", "--port", "8081"] }, "start"))
      .toEqual({ executable: FAKE_PROGRAM, args: ["-m", "models/a b.gguf", "--port", "8081"] });
    expect(parseProgram(null, "stop")).toBeNull();
  });

  it.each([
    ["a relative path", { executable: "model-runner.exe", args: [] }, "win32"],
    ["a name looked up on PATH", { executable: "model-runner", args: [] }, "linux"],
    ["a script on Windows", { executable: "C:\\Tools\\start.cmd", args: [] }, "win32"],
    ["arguments as one string", { executable: "C:\\Tools\\model-runner.exe", args: "-m a.gguf" }, "win32"],
    ["a NUL in an argument", { executable: "/opt/tools/model-runner", args: ["a\u0000b"] }, "linux"],
  ] as const)("refuses %s", (_label, program, platform) => {
    expect(() => parseProgram(program, "start", platform)).toThrow(LocalModelCommandInputError);
  });

  it("needs a command and a group, and a port from 1 to 65535", () => {
    const start = fakeProgram("serve", "1", "m");
    expect(parseCommandFields({ start, stop: null, group: " gpu-0 ", conflictPort: 7777 }))
      .toEqual({ start, stop: null, group: "gpu-0", conflictPort: 7777 });
    for (const bad of [
      { start: null, stop: null, group: "gpu-0" },
      { start, group: "" },
      { start, group: "gpu-0", conflictPort: 0 },
      { start, group: "gpu-0", conflictPort: 70000 },
      { start, group: "gpu-0", shell: "cmd" },
    ]) {
      expect(() => parseCommandFields(bad), JSON.stringify(bad)).toThrow(LocalModelCommandInputError);
    }
  });
});

describe("listing", () => {
  it("lists a model with commands under its server even while the server is off, with a stable provider id", async () => {
    const snapshot = await service.snapshot({ refresh: true });
    const row = snapshot.runtimes.find((runtime) => runtime.id === "ep-pipit")!;
    expect(row.status).toBe("not_running");
    expect(row.providerSlug).toBe("local-ep-pipit");
    expect(row.models).toEqual([{
      id: "pipit-2b", name: "pipit-2b", contextWindow: null, state: "not_loaded",
      managed: { group: "gpu-0", canStart: true, canStop: true, conflictPort: 7777 },
    }]);
    // OpenCode is told about the server while it is off: a turn starts it.
    expect(Object.keys(opencodeLocalProviders(snapshot.runtimes, snapshot.endpoints))).toEqual(["local-ep-osprey", "local-ep-pipit"]);
    const catalog = new LocalModelCatalog({ service, appDataDir: dir });
    expect((await catalog.list()).map((entry) => [entry.id, entry.available, entry.state])).toEqual([
      ["local-ep-osprey/osprey-9b", true, "not_loaded"],
      ["local-ep-pipit/pipit-2b", true, "not_loaded"],
    ]);
    await osprey.up("osprey-9b");
    const running = (await service.snapshot({ refresh: true })).runtimes.find((runtime) => runtime.id === "ep-osprey")!;
    expect(running.providerSlug).toBe("local-ep-osprey");
    expect(running.models).toMatchObject([{ id: "osprey-9b", state: "loaded" }]);
  });
});

describe("swapping inside a group", () => {
  it("stops the running model, waits for its port to close, starts the other and waits for exactly it", async () => {
    await osprey.up("osprey-9b");
    const lifecycle = engine();
    const plan = await planLoad(lifecycle, "ep-pipit", "pipit-2b");
    expect(plan).toMatchObject({
      action: "swap", endpointName: "Pipit box", loaded: ["osprey-9b"], unload: ["osprey-9b"], load: "pipit-2b",
      blocked: null, conflictPort: null, message: "Meridian will stop osprey-9b, then start pipit-2b.",
    });
    const result = await lifecycle.apply({ token: plan.token });
    expect(result).toEqual({ endpointId: "ep-pipit", model: "pipit-2b", action: "swap", loaded: ["pipit-2b"] });
    expect(runner.calls).toEqual([
      `${FAKE_PROGRAM} stop ${osprey.port}`,
      `${FAKE_PROGRAM} serve ${pipit.port} pipit-2b`,
    ]);
    expect(osprey.model).toBeNull();
    expect(pipit.model).toBe("pipit-2b");
    expect(progress.map((step) => [step.phase, step.model])).toEqual([["unloading", "osprey-9b"], ["loading", "pipit-2b"], ["ready", "pipit-2b"]]);
    // A started server is the model itself: it is not killed when its command has done its job.
    expect(runner.kills()).toBe(0);
    // Nothing more to do.
    expect((await planLoad(lifecycle, "ep-pipit", "pipit-2b")).action).toBe("none");
  });

  it("swaps two models saved on the same port", async () => {
    await service.commands.set("ep-osprey", "osprey-13b", {
      start: fakeProgram("serve", String(osprey.port), "osprey-13b"), stop: fakeProgram("stop", String(osprey.port)), group: "gpu-0", conflictPort: null,
    });
    await osprey.up("osprey-9b");
    const lifecycle = engine();
    const plan = await planLoad(lifecycle, "ep-osprey", "osprey-13b");
    expect(plan).toMatchObject({ action: "swap", unload: ["osprey-9b"], load: "osprey-13b" });
    await lifecycle.apply({ token: plan.token });
    expect(osprey.model).toBe("osprey-13b");
  });

  it("only starts when nothing of the group runs, and unloads with the stop command", async () => {
    const lifecycle = engine();
    const load = await planLoad(lifecycle, "ep-osprey", "osprey-9b");
    expect(load).toMatchObject({ action: "load", unload: [], load: "osprey-9b", message: "Meridian will start osprey-9b." });
    await lifecycle.apply({ token: load.token });
    expect(osprey.model).toBe("osprey-9b");
    const unload = await planLoad(lifecycle, "ep-osprey", "osprey-9b", true);
    expect(unload).toMatchObject({ action: "unload", unload: ["osprey-9b"], load: null });
    await lifecycle.apply({ token: unload.token });
    expect(osprey.model).toBeNull();
  });

  it("starts a model by itself when a turn needs it, and refuses a swap under a running turn", async () => {
    const lifecycle = engine();
    const release = await lifecycle.admitTurn({ endpointId: "ep-osprey", model: "osprey-9b", label: "Tidy the nest" });
    expect(osprey.model).toBe("osprey-9b");
    const plan = await planLoad(lifecycle, "ep-pipit", "pipit-2b");
    expect(plan.blocked).toEqual({
      code: "turn_running",
      message: 'Pipit box cannot switch to pipit-2b: "Tidy the nest" is running on osprey-9b, which would be stopped. Wait for it to finish or stop it, then try again.',
    });
    await expect(lifecycle.apply({ token: plan.token })).rejects.toMatchObject({ code: "turn_running" });
    release();
    expect((await planLoad(lifecycle, "ep-pipit", "pipit-2b")).blocked).toBeNull();
  });
});

describe("when it goes wrong", () => {
  it("does not start anything when the stop command fails", async () => {
    await service.commands.set("ep-osprey", "osprey-9b", {
      start: fakeProgram("serve", String(osprey.port), "osprey-9b"), stop: fakeProgram("exit", "3"), group: "gpu-0", conflictPort: null,
    });
    await osprey.up("osprey-9b");
    const lifecycle = engine();
    const plan = await planLoad(lifecycle, "ep-pipit", "pipit-2b");
    await expect(lifecycle.apply({ token: plan.token })).rejects.toMatchObject({
      status: 502, message: "The stop command for osprey-9b ended with exit code 3.",
    });
    expect(runner.calls).toEqual([`${FAKE_PROGRAM} exit 3`]);
    expect(pipit.model).toBeNull();
    expect(progress.at(-1)).toMatchObject({ phase: "failed", message: "Failed: The stop command for osprey-9b ended with exit code 3." });
  });

  it("does not start anything while the stopped model's port stays open", async () => {
    await service.commands.set("ep-osprey", "osprey-9b", {
      start: fakeProgram("serve", String(osprey.port), "osprey-9b"), stop: fakeProgram("stop-but-keep", String(osprey.port)), group: "gpu-0", conflictPort: null,
    });
    await osprey.up("osprey-9b");
    const lifecycle = engine(400);
    const plan = await planLoad(lifecycle, "ep-pipit", "pipit-2b");
    await expect(lifecycle.apply({ token: plan.token })).rejects.toMatchObject({
      status: 504, code: "timeout", message: "osprey-9b still answers after its stop command finished.",
    });
    expect(runner.calls).toHaveLength(1);
    expect(pipit.model).toBeNull();
  });

  it("fails a start that serves another model, and ends the process it started", async () => {
    await service.commands.set("ep-pipit", "pipit-2b", {
      start: fakeProgram("serve", String(pipit.port), "magpie-large"), stop: fakeProgram("stop", String(pipit.port)), group: "gpu-0", conflictPort: null,
    });
    const lifecycle = engine();
    const plan = await planLoad(lifecycle, "ep-pipit", "pipit-2b");
    await expect(lifecycle.apply({ token: plan.token })).rejects.toMatchObject({
      code: "wrong_model", message: "Pipit box started serving magpie-large, not pipit-2b. Check the start command.",
    });
    expect(runner.kills()).toBe(1);
  });

  it("fails a start command that ends with an error", async () => {
    await service.commands.set("ep-pipit", "pipit-2b", {
      start: fakeProgram("exit", "1"), stop: null, group: "gpu-0", conflictPort: null,
    });
    const lifecycle = engine();
    const plan = await planLoad(lifecycle, "ep-pipit", "pipit-2b");
    await expect(lifecycle.apply({ token: plan.token })).rejects.toMatchObject({ message: "The start command for pipit-2b ended with exit code 1." });
  });

  it("asks before starting a model beside a program on its conflict port, and a turn does not start it", async () => {
    conflict = true;
    const lifecycle = engine();
    const plan = await planLoad(lifecycle, "ep-pipit", "pipit-2b");
    expect(plan).toMatchObject({ conflictPort: 7777, message: "Meridian will start pipit-2b. Port 7777 is in use by another program." });
    await expect(lifecycle.apply({ token: plan.token })).rejects.toMatchObject({ code: "conflict_port" });
    await expect(lifecycle.admitTurn({ endpointId: "ep-pipit", model: "pipit-2b", label: "A task" })).rejects.toMatchObject({ code: "conflict_port" });
    expect(runner.calls).toEqual([]);
    await lifecycle.apply({ token: (await planLoad(lifecycle, "ep-pipit", "pipit-2b")).token, allowConflict: true });
    expect(pipit.model).toBe("pipit-2b");
  });

  it("refuses to plan when the group's state cannot be explained", async () => {
    const lifecycle = engine();
    await osprey.up("heron-1b");
    await expect(planLoad(lifecycle, "ep-pipit", "pipit-2b")).rejects.toMatchObject({
      code: "unknown_model_running",
      message: 'Osprey box is serving heron-1b, which has no commands saved in the group "gpu-0". Stop it, or save its commands, then try again.',
    });
    await osprey.up("osprey-9b");
    await pipit.up("pipit-2b");
    await expect(planLoad(lifecycle, "ep-pipit", "pipit-2b", true)).rejects.toMatchObject({ code: "group_conflict" });
  });

  it("says what is missing instead of running nothing", async () => {
    await service.commands.set("ep-osprey", "osprey-9b", {
      start: fakeProgram("serve", String(osprey.port), "osprey-9b"), stop: null, group: "gpu-0", conflictPort: null,
    });
    await osprey.up("osprey-9b");
    const lifecycle = engine();
    expect(await planLoad(lifecycle, "ep-pipit", "pipit-2b")).toMatchObject({
      action: "unavailable", token: null,
      message: "osprey-9b is running on Osprey box and has no stop command, so pipit-2b cannot be started.",
    });
    expect(await planLoad(lifecycle, "ep-osprey", "osprey-9b", true)).toMatchObject({
      action: "unavailable", message: "No stop command is saved for osprey-9b.",
    });
    expect(runner.calls).toEqual([]);
  });

  it("is stopped by cancel, which ends the start it ran", async () => {
    runner = fakeRunner([osprey, pipit], { delayMs: 5000 });
    const lifecycle = engine();
    const plan = await planLoad(lifecycle, "ep-pipit", "pipit-2b");
    const applying = lifecycle.apply({ token: plan.token });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(lifecycle.cancel("ep-pipit")).toBe(true);
    await expect(applying).rejects.toBeInstanceOf(LocalModelLifecycleError);
    await expect(applying).rejects.toMatchObject({ code: "cancelled" });
    expect(runner.kills()).toBe(1);
  });
});

describe("saved commands and server rows", () => {
  it("never writes back a list from before a save that lands while server rows are being removed", async () => {
    const saving = service.commands.set("ep-pipit", "pipit-4b", {
      start: fakeProgram("serve", String(pipit.port), "pipit-4b"), stop: null, group: "gpu-0", conflictPort: null,
    });
    const pruning = service.commands.prune(new Set(["ep-pipit"]));
    await Promise.all([saving, pruning]);
    expect((await service.commands.list()).map((entry) => entry.model).sort()).toEqual(["pipit-2b", "pipit-4b"]);
  });

  it("writes the settings file into a data folder that does not exist yet, and refuses to save over a damaged one", async () => {
    const fresh = join(dir, "not-yet", "made");
    const store = new LocalModelSettingsStore(fresh);
    await store.write({ oneModelPerServer: false });
    expect(await new LocalModelSettingsStore(fresh).read()).toEqual({ oneModelPerServer: false });

    const file = join(fresh, "local-model-settings.json");
    await writeFile(file, "{ damaged", "utf8");
    const damaged = new LocalModelSettingsStore(fresh);
    expect(await damaged.read()).toEqual({ oneModelPerServer: true });
    await expect(damaged.write({ oneModelPerServer: false })).rejects.toThrow(/local-model-settings\.json/);
    expect(await readFile(file, "utf8")).toBe("{ damaged");

    // Once fixed on disk, read() picks it up without a restart.
    await writeFile(file, JSON.stringify({ version: 1, oneModelPerServer: false }), "utf8");
    expect(await damaged.read()).toEqual({ oneModelPerServer: false });
  });

  it("forgets the commands of a server row that is removed", async () => {
    await service.replaceEndpoints({ endpoints: [{ id: "ep-pipit", name: "Pipit box", baseUrl: pipit.base }] });
    expect((await service.commands.list()).map((entry) => entry.model)).toEqual(["pipit-2b"]);
  });
});
