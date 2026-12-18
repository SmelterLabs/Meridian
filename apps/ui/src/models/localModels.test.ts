import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as transport from "../transport/localModels";
import { LocalModelsError } from "../transport/localModels";
import { CHAT_MODELS, NEST, SNAPSHOT, plan, progress } from "./localModels.fixture";
import {
  changeLocalModel,
  getLocalModelsState,
  groupLocalModels,
  isLocalModel,
  loadLocalModels,
  localModelView,
  opencodeModelId,
  progressText,
  resetLocalModelsForTesting,
  swapForecast,
  withLocalModelOptions,
} from "./localModels";

const state = { snapshot: SNAPSHOT, settings: { oneModelPerServer: true } };
const operations = (list: ReturnType<typeof progress>[] = []) => ({ operations: list, turns: [], settings: { oneModelPerServer: true } });

beforeEach(() => {
  resetLocalModelsForTesting(state);
  vi.spyOn(transport, "fetchLocalModels").mockResolvedValue(SNAPSHOT);
  vi.spyOn(transport, "fetchLocalModelOperations").mockResolvedValue(operations());
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("ids", () => {
  it("reads an OpenCode model id with or without its CLI prefix", () => {
    expect(opencodeModelId("opencode:ollama/sparrow:7b")).toBe("ollama/sparrow:7b");
    expect(opencodeModelId("ollama/sparrow:7b")).toBe("ollama/sparrow:7b");
    expect(opencodeModelId("lmstudio/aviary/wren-3b")).toBe("lmstudio/aviary/wren-3b");
    expect(opencodeModelId("claude:claude-opus-5-5")).toBeNull();
    expect(opencodeModelId("codex:gpt-6.2-sol")).toBeNull();
  });

  it("knows a local model from any other", () => {
    for (const id of ["opencode:ollama/sparrow:7b", "ollama/sparrow:7b", "opencode:local-ep-0a1b2c3d/magpie-large", "llamacpp/osprey-9b"]) {
      expect(isLocalModel(id), id).toBe(true);
    }
    for (const id of ["opencode:zai/glm-5.3", "zai/glm-5.3", "claude:claude-opus-5-5", "gpt-6.2-sol", "codex:ollama/sparrow:7b"]) {
      expect(isLocalModel(id), id).toBe(false);
    }
  });
});

describe("how a local model reads in a picker", () => {
  it("gives each model its server and one of four state words", () => {
    expect(localModelView("opencode:ollama/sparrow:7b", state)).toEqual({
      id: "ollama/sparrow:7b", serverId: "default:11434", serverName: "Ollama", model: "sparrow:7b",
      word: "loaded", swap: null, contextWindow: 8192,
    });
    expect(localModelView("ollama/heron:latest", state)).toMatchObject({
      word: "not loaded", swap: "Unloads sparrow:7b, loads heron:latest",
    });
    // A server that cannot load or unload: what it serves is what there is.
    expect(localModelView("opencode:local-ep-0a1b2c3d/magpie-large", state)).toMatchObject({
      serverName: "Shed server", word: "cannot swap", swap: null, contextWindow: 20000,
    });
    // Its server is off: still listed, under the name the chat list carries or the runtime's own.
    expect(localModelView("opencode:lmstudio/aviary/wren-3b", state)).toMatchObject({
      serverId: null, serverName: "LM Studio", word: "server offline", swap: null,
    });
    expect(localModelView("opencode:local-ep-9z/finch", state, "Attic box")).toMatchObject({ serverName: "Attic box", word: "server offline" });
    // A running server that no longer lists the model.
    expect(localModelView("ollama/never-pulled", state)).toMatchObject({ serverId: "default:11434", word: "cannot swap" });
    expect(localModelView("opencode:zai/glm-5.3", state)).toBeNull();
    expect(localModelView("claude:claude-opus-5-5", state)).toBeNull();
  });

  it("forecasts the swap from the server's state and the one-model setting", () => {
    expect(swapForecast(NEST, "heron:latest", { oneModelPerServer: true })).toBe("Unloads sparrow:7b, loads heron:latest");
    expect(swapForecast(NEST, "heron:latest", { oneModelPerServer: false })).toBe("Loads heron:latest");
    expect(swapForecast(NEST, "sparrow:7b", { oneModelPerServer: true })).toBeNull();
    const two = { ...NEST, models: [...NEST.models.map((model) => ({ ...model, state: "loaded" as const })), { id: "wren", name: "wren", contextWindow: null, state: "not_loaded" as const }] };
    expect(swapForecast(two, "wren", { oneModelPerServer: true })).toBe("Unloads sparrow:7b and heron:latest, loads wren");
    // A server that only loads on request is not told anything, so nothing is forecast.
    expect(swapForecast({ ...NEST, capabilities: { canLoad: false, canUnload: false, loadsOnRequest: true } }, "heron:latest", { oneModelPerServer: true })).toBeNull();
  });

  it("groups a model list into the rest and the local models by server", () => {
    const { other, local } = groupLocalModels(CHAT_MODELS, (model) => model.id, state, (model) => model.local?.endpointName);
    expect(other.map((model) => model.id)).toEqual(["claude:claude-opus-5-5", "opencode:zai/glm-5.3"]);
    expect(local.map((group) => [group.serverName, group.offline, group.items.map(({ view }) => `${view.model} ${view.word}`)])).toEqual([
      ["Ollama", false, ["sparrow:7b loaded", "heron:latest not loaded"]],
      ["Shed server", false, ["magpie-large cannot swap"]],
      ["LM Studio", true, ["aviary/wren-3b server offline"]],
    ]);
  });

  it("adds the servers' models, and the remembered ones, to a list of options", () => {
    const options = withLocalModelOptions(
      [{ id: "zai/glm-5.3", label: "GLM 5.3" }, { id: "ollama/sparrow:7b", label: "Already listed" }],
      state,
      [{ id: "lmstudio/aviary/wren-3b", label: "Wren 3B" }, { id: "zai/glm-5.3-flash", label: "not local" }],
    );
    expect(options.map((option) => option.id)).toEqual([
      "zai/glm-5.3", "ollama/sparrow:7b", "ollama/heron:latest", "local-ep-0a1b2c3d/magpie-large", "lmstudio/aviary/wren-3b",
    ]);
    expect(options[1]!.label).toBe("Already listed");
  });

  it("words each phase of a change", () => {
    expect(progressText(progress("unloading", "sparrow:7b"))).toBe("Unloading sparrow:7b…");
    expect(progressText(progress("loading", "heron:latest"))).toBe("Loading heron:latest…");
    expect(progressText(progress("ready", "heron:latest"))).toBe("Ready");
    expect(progressText(progress("failed", "heron:latest", "Ollama did not load heron:latest."))).toBe("Ollama did not load heron:latest.");
    expect(progressText({ ...progress("failed", null), cancelled: true })).toBe("Cancelled");
  });
});

describe("changing what a server has loaded", () => {
  it("plans, applies, follows the phases, and reads the servers again", async () => {
    vi.useFakeTimers();
    const planned = vi.spyOn(transport, "planLocalModel").mockResolvedValue(plan());
    let finish!: () => void;
    const applied = vi.spyOn(transport, "applyLocalModel").mockReturnValue(new Promise((resolve) => {
      finish = () => resolve({ endpointId: "default:11434", model: "heron:latest", action: "swap", loaded: ["heron:latest"] });
    }));
    vi.mocked(transport.fetchLocalModelOperations).mockResolvedValue(operations([progress("unloading", "sparrow:7b")]));

    const change = changeLocalModel("default:11434", "heron:latest");
    await vi.advanceTimersByTimeAsync(10);
    expect(planned).toHaveBeenCalledWith("default:11434", "heron:latest", false);
    expect(applied).toHaveBeenCalledWith("token-1", false, false);
    expect(getLocalModelsState().progress["default:11434"]?.phase).toBe("unloading");

    vi.mocked(transport.fetchLocalModelOperations).mockResolvedValue(operations([progress("loading", "heron:latest")]));
    await vi.advanceTimersByTimeAsync(800);
    expect(getLocalModelsState().progress["default:11434"]?.phase).toBe("loading");

    vi.mocked(transport.fetchLocalModelOperations).mockResolvedValue(operations());
    finish();
    await expect(change).resolves.toEqual({ outcome: "done" });
    await vi.advanceTimersByTimeAsync(10);
    expect(getLocalModelsState().progress).toEqual({});
    expect(transport.fetchLocalModels).toHaveBeenCalledWith({ refresh: true });
  });

  it("applies nothing when the server is already as asked", async () => {
    vi.spyOn(transport, "planLocalModel").mockResolvedValue(plan({ action: "none", token: null, unload: [], load: null }));
    const applied = vi.spyOn(transport, "applyLocalModel");
    await expect(changeLocalModel("default:11434", "sparrow:7b")).resolves.toEqual({ outcome: "done" });
    expect(applied).not.toHaveBeenCalled();
  });

  it.each([
    ["the server cannot serve the model", plan({ action: "unavailable", token: null, message: "Ollama has no model named heron:latest." }), "Ollama has no model named heron:latest."],
    ["a turn is running on the model it would unload", plan({ blocked: { code: "turn_running", message: 'Ollama cannot switch to heron:latest: "Tidy the nest" is running on sparrow:7b.' } }), 'Ollama cannot switch to heron:latest: "Tidy the nest" is running on sparrow:7b.'],
  ])("is refused in the Bridge's words when %s", async (_label, planned, message) => {
    vi.spyOn(transport, "planLocalModel").mockResolvedValue(planned);
    const applied = vi.spyOn(transport, "applyLocalModel");
    await expect(changeLocalModel("default:11434", "heron:latest")).resolves.toEqual({ outcome: "refused", message });
    expect(applied).not.toHaveBeenCalled();
  });

  it("asks before an unload, names what it would stop, and passes the yes on", async () => {
    const turn = { id: "t1", endpointId: "default:11434", model: "sparrow:7b", label: "Tidy the nest" };
    const unloading = plan({ action: "unload", unload: ["sparrow:7b"], load: null, model: "sparrow:7b", activeTurns: [turn], needsAllowActiveTurns: true });
    vi.spyOn(transport, "planLocalModel").mockResolvedValue(unloading);
    const applied = vi.spyOn(transport, "applyLocalModel").mockResolvedValue({ endpointId: "default:11434", model: "sparrow:7b", action: "unload", loaded: [] });

    const no = vi.fn(async () => false);
    await expect(changeLocalModel("default:11434", "sparrow:7b", { unload: true, confirm: no })).resolves.toEqual({ outcome: "declined" });
    expect(no).toHaveBeenCalledWith(unloading);
    expect(applied).not.toHaveBeenCalled();

    await expect(changeLocalModel("default:11434", "sparrow:7b", { unload: true, confirm: async () => true })).resolves.toEqual({ outcome: "done" });
    expect(transport.planLocalModel).toHaveBeenLastCalledWith("default:11434", "sparrow:7b", true);
    expect(applied).toHaveBeenCalledWith("token-1", true, false);

    // Nobody to ask: a change that would stop turns is not made.
    applied.mockClear();
    await expect(changeLocalModel("default:11434", "sparrow:7b", { unload: true })).resolves.toMatchObject({ outcome: "refused" });
    expect(applied).not.toHaveBeenCalled();
  });

  it("asks for an unload someone asked for even when nothing is running, and not for a plain load", async () => {
    vi.spyOn(transport, "planLocalModel").mockResolvedValue(plan({ action: "unload", unload: ["sparrow:7b"], load: null }));
    vi.spyOn(transport, "applyLocalModel").mockResolvedValue({ endpointId: "default:11434", model: "sparrow:7b", action: "unload", loaded: [] });
    const confirm = vi.fn(async () => true);
    await changeLocalModel("default:11434", "sparrow:7b", { unload: true, alwaysConfirm: true, confirm });
    expect(confirm).toHaveBeenCalledTimes(1);
    confirm.mockClear();
    vi.mocked(transport.planLocalModel).mockResolvedValue(plan());
    await changeLocalModel("default:11434", "heron:latest", { confirm });
    expect(confirm).not.toHaveBeenCalled();
  });

  it("reports a failed change in the Bridge's words and clears its progress", async () => {
    vi.spyOn(transport, "planLocalModel").mockResolvedValue(plan());
    vi.spyOn(transport, "applyLocalModel").mockRejectedValue(new LocalModelsError("Ollama did not load heron:latest in time.", 504, "timeout"));
    await expect(changeLocalModel("default:11434", "heron:latest")).resolves.toEqual({
      outcome: "refused", message: "Ollama did not load heron:latest in time.",
    });
    expect(getLocalModelsState().progress).toEqual({});
  });
});

describe("the store", () => {
  it("keeps the last look and says why when the servers cannot be read", async () => {
    vi.mocked(transport.fetchLocalModels).mockRejectedValue(new LocalModelsError("CLI update is in progress.", 503, "cli_update_in_progress"));
    await loadLocalModels({ refresh: true });
    expect(getLocalModelsState()).toMatchObject({ snapshot: SNAPSHOT, error: "CLI update is in progress.", loading: false });
    vi.mocked(transport.fetchLocalModels).mockResolvedValue({ ...SNAPSHOT, checkedAt: "2030-01-02T00:00:00.000Z" });
    vi.mocked(transport.fetchLocalModelOperations).mockResolvedValue({ operations: [], turns: [], settings: { oneModelPerServer: false } });
    await loadLocalModels();
    expect(getLocalModelsState()).toMatchObject({ error: null, settings: { oneModelPerServer: false } });
    expect(getLocalModelsState().snapshot?.checkedAt).toBe("2030-01-02T00:00:00.000Z");
  });
});
