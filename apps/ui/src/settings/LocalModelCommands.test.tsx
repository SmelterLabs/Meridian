import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalModelCommand, LocalModelsSnapshot, LocalRuntime } from "../../../../shared/contracts/local-models";
import { formatCommandArgs, parseCommandArgs } from "../../../../shared/command-args.js";
import { TestDocument, TestNode, findAll, findOne, findOptional, installTestDom } from "../chat/testDom";
import { NEST, plan } from "../models/localModels.fixture";
import { changeLocalModel, localModelView, resetLocalModelsForTesting, withLocalModelOptions } from "../models/localModels";
import * as transport from "../transport/localModels";
import { LocalModelsError } from "../transport/localModels";
import { commandFromDraft, draftFor } from "./LocalModelCommandEditor";
import { LocalModelsSection } from "./LocalModelsSettings";

/** A plain llama.cpp server on this computer, running one model per process; the second is started by command. */
const RUNNER = process.platform === "win32" ? "C:\\Tools\\model-runner.exe" : "/opt/tools/model-runner";
const managed = (canStop = true) => ({ group: "gpu-0", canStart: true, canStop, conflictPort: null });
const OSPREY: LocalRuntime = {
  id: "ep-osprey", source: "endpoint", providerSlug: "local-ep-osprey", name: "Osprey box", runtime: "llama.cpp", kind: "llamacpp",
  baseUrl: "http://127.0.0.1:8081/v1", loopback: true, status: "running", version: "b1234", error: null,
  capabilities: { canLoad: false, canUnload: false, loadsOnRequest: false },
  models: [{ id: "osprey-9b", name: "osprey-9b", contextWindow: 4096, state: "loaded", managed: managed() }],
};
const PIPIT: LocalRuntime = {
  ...OSPREY, id: "ep-pipit", providerSlug: "local-ep-pipit", name: "Pipit box", baseUrl: "http://127.0.0.1:8082/v1",
  status: "not_running", kind: null, runtime: null, version: null,
  models: [{ id: "pipit-2b", name: "pipit-2b", contextWindow: null, state: "not_loaded", managed: managed() }],
};
const PLAIN: LocalRuntime = { ...OSPREY, id: "ep-plain", providerSlug: "local-ep-plain", name: "Plain box", baseUrl: "http://127.0.0.1:8083/v1",
  models: [{ id: "magpie-large", name: "magpie-large", contextWindow: null, state: "loaded" }] };
const SNAPSHOT: LocalModelsSnapshot = {
  checkedAt: "2030-01-01T00:00:00.000Z",
  runtimes: [NEST, OSPREY, PIPIT, PLAIN],
  endpoints: ["ep-osprey", "ep-pipit", "ep-plain"].map((id) => ({ id, name: id, baseUrl: "http://127.0.0.1:1/v1", apiKeyEnv: null, hasApiKey: false })),
};
const SAVED: LocalModelCommand = {
  endpointId: "ep-pipit", model: "pipit-2b", group: "gpu-0", conflictPort: 7777,
  start: { executable: RUNNER, args: ["-m", "C:\\Models\\pipit 2b.gguf", "--port", "8082"] },
  stop: { executable: RUNNER, args: ["--stop", "8082"] },
};

describe("arguments typed in one field", () => {
  it("reads a plain line with quotes, and a JSON array", () => {
    expect(parseCommandArgs('-m "C:\\Models\\pipit 2b.gguf" --port 8082')).toEqual(["-m", "C:\\Models\\pipit 2b.gguf", "--port", "8082"]);
    expect(parseCommandArgs("--alias 'a b' x")).toEqual(["--alias", "a b", "x"]);
    expect(parseCommandArgs('["--stop", "8082"]')).toEqual(["--stop", "8082"]);
    expect(parseCommandArgs('"say \\"hi\\""')).toEqual(['say "hi"']);
    expect(parseCommandArgs("  ")).toEqual([]);
    expect(() => parseCommandArgs('"open')).toThrow("opening quote");
    expect(() => parseCommandArgs("[1, 2]")).toThrow("JSON array of strings");
  });

  it("writes arguments back as a line that reads the same", () => {
    for (const args of [
      ["-m", "C:\\Models\\pipit 2b.gguf"], ['say "hi"'], [""], ["[not json]"], ["trailing\\"],
      // Adjacent quotes, and quotes after backslashes: each one is escaped, none is skipped.
      ['--json={"a":""}'], ['x""y'], ['""""'], ['a\\"b'], ['a\\\\"b c'],
    ]) {
      expect(parseCommandArgs(formatCommandArgs(args)), JSON.stringify(args)).toEqual(args);
    }
  });

  it("turns the form into what the Bridge takes", () => {
    const draft = draftFor("pipit-2b", SAVED);
    expect(draft).toMatchObject({ startProgram: RUNNER, stopArgs: "--stop 8082", group: "gpu-0", conflictPort: "7777" });
    expect(commandFromDraft(draft)).toEqual({ start: SAVED.start, stop: SAVED.stop, group: "gpu-0", conflictPort: 7777 });
    expect(commandFromDraft({ ...draft, stopProgram: "", stopArgs: "", conflictPort: "" })).toMatchObject({ stop: null, conflictPort: null });
    expect(() => commandFromDraft({ ...draft, stopProgram: "" })).toThrow("arguments but no program");
    expect(() => commandFromDraft({ ...draft, conflictPort: "port" })).toThrow("whole number");
  });
});

describe("a model started by commands, in the picker", () => {
  const state = { snapshot: SNAPSHOT, settings: { oneModelPerServer: true } };

  it("reads not loaded while its server is off, and says it stops the group's running model first", () => {
    expect(localModelView("opencode:local-ep-pipit/pipit-2b", state)).toMatchObject({
      serverId: "ep-pipit", serverName: "Pipit box", word: "not loaded", swap: "Stops osprey-9b, starts pipit-2b",
    });
    expect(localModelView("local-ep-osprey/osprey-9b", state)).toMatchObject({ word: "loaded", swap: null });
    const alone = { ...state, snapshot: { ...SNAPSHOT, runtimes: [PIPIT] } };
    expect(localModelView("local-ep-pipit/pipit-2b", alone)).toMatchObject({ word: "not loaded", swap: "Starts pipit-2b" });
    // A model on such a server without commands is what the server serves, and nothing else.
    expect(localModelView("local-ep-plain/magpie-large", state)).toMatchObject({ word: "loaded" });
  });

  it("is offered in a list of options while its server is off", () => {
    const offline: LocalRuntime = { ...PLAIN, id: "ep-off", providerSlug: "local-ep-off", status: "not_running" };
    const options = withLocalModelOptions([], { snapshot: { ...SNAPSHOT, runtimes: [PIPIT, offline] } });
    // An off server without commands offers nothing; one with commands offers what they start.
    expect(options.map((option) => option.id)).toEqual(["local-ep-pipit/pipit-2b"]);
  });

  it("asks before starting beside a program on the conflict port, and passes the yes on", async () => {
    resetLocalModelsForTesting(state);
    vi.spyOn(transport, "fetchLocalModels").mockResolvedValue(SNAPSHOT);
    vi.spyOn(transport, "fetchLocalModelOperations").mockResolvedValue({ operations: [], turns: [], settings: { oneModelPerServer: true } });
    const conflicted = plan({ endpointId: "ep-pipit", model: "pipit-2b", conflictPort: 7777, message: "Meridian will stop osprey-9b, then start pipit-2b." });
    vi.spyOn(transport, "planLocalModel").mockResolvedValue(conflicted);
    const applied = vi.spyOn(transport, "applyLocalModel").mockResolvedValue({ endpointId: "ep-pipit", model: "pipit-2b", action: "swap", loaded: ["pipit-2b"] });
    await expect(changeLocalModel("ep-pipit", "pipit-2b", { confirm: async () => false })).resolves.toEqual({ outcome: "declined" });
    expect(applied).not.toHaveBeenCalled();
    await expect(changeLocalModel("ep-pipit", "pipit-2b")).resolves.toMatchObject({ outcome: "refused" });
    await expect(changeLocalModel("ep-pipit", "pipit-2b", { confirm: async () => true })).resolves.toEqual({ outcome: "done" });
    expect(applied).toHaveBeenCalledWith("token-1", false, true);
    vi.restoreAllMocks();
  });
});

describe("the command editor in Settings", () => {
  let doc: TestDocument;
  let container: TestNode;
  let root: Root | null = null;

  const byTestId = (id: string) => findOne(doc.body, (node) => node.getAttribute("data-testid") === id);
  const maybe = (id: string) => findOptional(doc.body, (node) => node.getAttribute("data-testid") === id);
  const form = () => byTestId("local-command-form");
  const inputs = () => findAll(form(), (node) => node.tagName === "INPUT");
  const button = (label: string, within: TestNode = doc.body) => findOne(within, (node) => node.tagName === "BUTTON" && node.textContent === label);
  type Handlers = Record<"onChange" | "onSubmit", (event: Record<string, unknown>) => void>;
  const props = (node: TestNode): Handlers => {
    const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"))!;
    return (node as unknown as Record<string, Handlers>)[key]!;
  };
  const flush = async (ticks = 8) => { for (let i = 0; i < ticks; i++) await act(async () => { await Promise.resolve(); }); };
  const click = (node: TestNode) => act(() => { node.dispatchEvent(new Event("click", { bubbles: true, cancelable: true })); });
  const type = (input: TestNode, value: string) => {
    input.value = value;
    act(() => props(input).onChange({ target: input, currentTarget: input }));
  };
  const submit = async () => {
    await act(async () => { props(form()).onSubmit({ preventDefault: () => {} }); await Promise.resolve(); });
    await flush();
  };

  async function mount(editable = true, commands: LocalModelCommand[] = [SAVED]) {
    vi.spyOn(transport, "fetchLocalModels").mockResolvedValue(SNAPSHOT);
    vi.spyOn(transport, "fetchLocalModelOperations").mockResolvedValue({ operations: [], turns: [], settings: { oneModelPerServer: true } });
    vi.spyOn(transport, "fetchLocalModelCommands").mockResolvedValue({ editable, commands });
    root = createRoot(container as unknown as Element);
    act(() => root!.render(<LocalModelsSection />));
    await flush();
  }

  beforeEach(() => {
    ({ doc, container } = installTestDom(new Map()));
    resetLocalModelsForTesting();
  });

  afterEach(async () => {
    if (root) act(() => root?.unmount());
    root = null;
    await flush(2);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("is offered only on servers that cannot change models through their API", async () => {
    await mount();
    expect(maybe("local-add-command-ep-osprey")).toBeDefined();
    expect(maybe("local-add-command-ep-pipit")).toBeDefined();
    expect(maybe("local-commands-ep-plain-magpie-large")).toBeDefined();
    // Ollama loads and unloads by itself.
    expect(maybe("local-add-command-default:11434")).toBeUndefined();
    expect(maybe("local-commands-default:11434-sparrow:7b")).toBeUndefined();
    // A server that is off but has commands is listed, and its model can be started from the picker.
    expect(byTestId("local-server-ep-pipit").textContent).toContain("group gpu-0");
    expect(byTestId("local-model-ep-pipit-pipit-2b").textContent).toContain("not loaded");
  });

  it("opens a model's saved commands as they were written, and saves the edit", async () => {
    const save = vi.spyOn(transport, "saveLocalModelCommand").mockResolvedValue({ editable: true, commands: [SAVED] });
    await mount();
    click(byTestId("local-commands-ep-pipit-pipit-2b"));
    await flush();
    expect(inputs().map((input) => input.value)).toEqual([
      RUNNER, '-m "C:\\Models\\pipit 2b.gguf" --port 8082', RUNNER, "--stop 8082", "gpu-0", "7777",
    ]);
    type(inputs()[3]!, '["--stop", "8082", "--wait"]');
    type(inputs()[5]!, "");
    await submit();
    expect(save).toHaveBeenCalledWith({
      endpointId: "ep-pipit", model: "pipit-2b",
      command: { start: SAVED.start, stop: { executable: RUNNER, args: ["--stop", "8082", "--wait"] }, group: "gpu-0", conflictPort: null },
    });
    expect(maybe("local-command-form")).toBeUndefined();
  });

  /** The saved commands answer only when told to: the editor can be opened before they have. */
  async function mountWaiting() {
    await mount();
    const answers: { resolve: (next: { editable: boolean; commands: LocalModelCommand[] }) => void; reject: (error: Error) => void }[] = [];
    vi.spyOn(transport, "fetchLocalModelCommands").mockImplementation(() => new Promise((resolve, reject) => { answers.push({ resolve, reject }); }));
    act(() => root!.unmount());
    root = createRoot(container as unknown as Element);
    act(() => root!.render(<LocalModelsSection />));
    await flush();
    return answers;
  }

  it("opened before the saved commands have been read, waits for them and never shows a blank to save", async () => {
    const save = vi.spyOn(transport, "saveLocalModelCommand");
    const answers = await mountWaiting();
    click(byTestId("local-commands-ep-pipit-pipit-2b"));
    await flush();
    expect(maybe("local-command-form")).toBeUndefined();
    expect(byTestId("local-command-loading").textContent).toContain("Reading the saved commands");
    await act(async () => { for (const answer of answers) answer.resolve({ editable: true, commands: [SAVED] }); await Promise.resolve(); });
    await flush();
    expect(inputs().map((input) => input.value)).toEqual([
      RUNNER, '-m "C:\\Models\\pipit 2b.gguf" --port 8082', RUNNER, "--stop 8082", "gpu-0", "7777",
    ]);
    expect(maybe("local-command-readonly")).toBeUndefined();
    expect(save).not.toHaveBeenCalled();
  });

  it("says the saved commands could not be read, offers no Save, and reads them again when asked", async () => {
    const answers = await mountWaiting();
    click(byTestId("local-commands-ep-pipit-pipit-2b"));
    await act(async () => { for (const answer of answers) answer.reject(new LocalModelsError("The Bridge did not answer.", 502, "unavailable")); await Promise.resolve(); });
    await flush();
    expect(maybe("local-command-form")).toBeUndefined();
    const failed = byTestId("local-command-loading");
    expect(failed.textContent).toContain("The Bridge did not answer.");
    expect(findOptional(failed, (node) => node.tagName === "BUTTON" && node.textContent === "Save")).toBeUndefined();
    click(button("Try again", failed));
    await act(async () => { answers.at(-1)!.resolve({ editable: true, commands: [SAVED] }); await Promise.resolve(); });
    await flush();
    expect(inputs()[0]!.value).toBe(RUNNER);
  });

  it("does not save a new model over one that already has commands on that server", async () => {
    const save = vi.spyOn(transport, "saveLocalModelCommand");
    await mount();
    click(byTestId("local-add-command-ep-pipit"));
    await flush();
    const [model, startProgram, , , , group] = inputs();
    type(model!, " pipit-2b ");
    type(startProgram!, RUNNER);
    type(group!, "gpu-0");
    await submit();
    expect(save).not.toHaveBeenCalled();
    expect(form().textContent).toContain("pipit-2b already has commands on this server. Open them with its Commands button to change them.");
  });

  it("adds commands for a model the server does not list yet", async () => {
    const save = vi.spyOn(transport, "saveLocalModelCommand").mockResolvedValue({ editable: true, commands: [SAVED] });
    await mount();
    click(byTestId("local-add-command-ep-osprey"));
    await flush();
    const [model, startProgram, startArgs, , , group] = inputs();
    type(model!, "osprey-13b");
    type(startProgram!, RUNNER);
    type(startArgs!, "-m osprey-13b.gguf --port 8081");
    type(group!, "gpu-0");
    await submit();
    expect(save).toHaveBeenCalledWith({
      endpointId: "ep-osprey", model: "osprey-13b",
      command: { start: { executable: RUNNER, args: ["-m", "osprey-13b.gguf", "--port", "8081"] }, stop: null, group: "gpu-0", conflictPort: null },
    });
  });

  it("says what is wrong and keeps the form when the arguments or the save are refused", async () => {
    const save = vi.spyOn(transport, "saveLocalModelCommand")
      .mockRejectedValue(new LocalModelsError("The start command needs the full path of a program (an .exe) and its arguments, one by one.", 400, "bad_request"));
    await mount();
    click(byTestId("local-commands-ep-pipit-pipit-2b"));
    await flush();
    type(inputs()[1]!, '-m "unclosed');
    await submit();
    expect(form().textContent).toContain("Start arguments: An argument has an opening quote and no closing one.");
    expect(save).not.toHaveBeenCalled();
    type(inputs()[1]!, "-m pipit.gguf");
    type(inputs()[0]!, "model-runner");
    await submit();
    expect(form().textContent).toContain("The start command needs the full path of a program");
  });

  it("removes a model's commands", async () => {
    const save = vi.spyOn(transport, "saveLocalModelCommand").mockResolvedValue({ editable: true, commands: [] });
    await mount();
    click(byTestId("local-commands-ep-pipit-pipit-2b"));
    await flush();
    click(button("Remove commands", form()));
    await flush();
    expect(save).toHaveBeenCalledWith({ endpointId: "ep-pipit", model: "pipit-2b", command: null });
  });

  it("is read-only on a browser that is not on the computer Meridian runs on, and says why", async () => {
    const save = vi.spyOn(transport, "saveLocalModelCommand");
    await mount(false);
    click(byTestId("local-commands-ep-pipit-pipit-2b"));
    await flush();
    expect(byTestId("local-command-readonly").textContent).toBe(
      "Commands can be changed only from a browser on the computer Meridian runs on. From here you can still pick the " +
      "model, and Meridian runs the commands saved for it.",
    );
    expect(inputs().every((input) => input.disabled)).toBe(true);
    expect(findOptional(form(), (node) => node.tagName === "BUTTON" && node.textContent === "Save")).toBeUndefined();
    expect(findOptional(form(), (node) => node.tagName === "BUTTON" && node.textContent === "Remove commands")).toBeUndefined();
    click(button("Close", form()));
    expect(maybe("local-command-form")).toBeUndefined();
    expect(save).not.toHaveBeenCalled();
  });

  it("stops a running model that has a stop command, after asking", async () => {
    vi.spyOn(transport, "planLocalModel").mockResolvedValue(plan({
      endpointId: "ep-osprey", model: "osprey-9b", action: "unload", unload: ["osprey-9b"], load: null,
    }));
    const applied = vi.spyOn(transport, "applyLocalModel").mockResolvedValue({ endpointId: "ep-osprey", model: "osprey-9b", action: "unload", loaded: [] });
    await mount();
    click(button("Unload", byTestId("local-model-ep-osprey-osprey-9b")));
    await flush();
    click(button("Unload", findOne(doc.body, (node) => node.getAttribute("role") === "alertdialog")));
    await flush();
    expect(transport.planLocalModel).toHaveBeenCalledWith("ep-osprey", "osprey-9b", true);
    expect(applied).toHaveBeenCalled();
  });
});
