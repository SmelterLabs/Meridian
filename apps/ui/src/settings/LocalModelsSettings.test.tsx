import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LocalModelsSnapshot } from "../../../../shared/contracts/local-models";
import { TestDocument, TestNode, findAll, findOne, findOptional, installTestDom } from "../chat/testDom";
import { ModelOptions } from "../models/ModelOptions";
import { NEST, SHED, SNAPSHOT, plan } from "../models/localModels.fixture";
import { resetLocalModelsForTesting } from "../models/localModels";
import * as transport from "../transport/localModels";
import { LocalModelsError } from "../transport/localModels";
import { LOCAL_RUNTIME_PRESETS, LocalModelsSection } from "./LocalModelsSettings";

let doc: TestDocument;
let container: TestNode;
let root: Root | null = null;

const byTestId = (id: string, within: TestNode = doc.body) => findOne(within, (node) => node.getAttribute("data-testid") === id);
const maybe = (id: string) => findOptional(doc.body, (node) => node.getAttribute("data-testid") === id);
const button = (label: string, within: TestNode = doc.body) =>
  findOne(within, (node) => node.tagName === "BUTTON" && (node.textContent === label || node.getAttribute("aria-label") === label));
const text = () => doc.body.textContent;

type Handlers = Record<"onChange" | "onSubmit", (event: Record<string, unknown>) => void>;
function reactProps(node: TestNode): Handlers {
  const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"))!;
  return (node as unknown as Record<string, Handlers>)[key]!;
}

async function flush(ticks = 8) {
  for (let i = 0; i < ticks; i++) await act(async () => { await Promise.resolve(); });
}

function click(node: TestNode) {
  act(() => { node.dispatchEvent(new Event("click", { bubbles: true, cancelable: true })); });
}

function type(input: TestNode, value: string) {
  input.value = value;
  act(() => reactProps(input).onChange({ target: input, currentTarget: input }));
}

/** The form's three fields, in order: name, address, key variable. */
const fields = () => findAll(byTestId("local-endpoint-form"), (node) => node.tagName === "INPUT");

async function submit() {
  await act(async () => { reactProps(byTestId("local-endpoint-form")).onSubmit({ preventDefault: () => {} }); await Promise.resolve(); });
  await flush();
}

async function mount(snapshot: LocalModelsSnapshot = SNAPSHOT) {
  vi.spyOn(transport, "fetchLocalModels").mockResolvedValue(snapshot);
  vi.spyOn(transport, "fetchLocalModelOperations").mockResolvedValue({ operations: [], turns: [], settings: { oneModelPerServer: true } });
  vi.spyOn(transport, "fetchLocalModelCommands").mockResolvedValue({ editable: true, commands: [] });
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

it("lists each server with its kind, address and status, and each model with its state", async () => {
  await mount();
  // Read again every time the section is opened.
  expect(transport.fetchLocalModels).toHaveBeenCalledWith({ refresh: true });
  const nest = byTestId("local-server-default:11434");
  expect(nest.textContent).toContain("Ollama");
  expect(nest.textContent).toContain("Running");
  expect(nest.textContent).toContain("Ollama 9.8.7 · http://127.0.0.1:11434/v1");
  expect(byTestId("local-model-default:11434-sparrow:7b").textContent).toContain("loaded");
  expect(byTestId("local-model-default:11434-sparrow:7b").textContent).toContain("8K context");
  expect(byTestId("local-model-default:11434-heron:latest").textContent).toContain("not loaded");
  // Unload is offered for a loaded model on a server that can unload, and nowhere else.
  expect(findAll(doc.body, (node) => node.tagName === "BUTTON" && node.textContent === "Unload")).toHaveLength(1);

  const shed = byTestId("local-server-ep-0a1b2c3d");
  expect(shed.textContent).toContain("OpenAI-compatible · http://192.168.1.20:9000/v1");
  expect(byTestId("local-model-ep-0a1b2c3d-magpie-large").textContent).toContain("cannot swap");
  // A default port with nothing on it is not listed as a server.
  expect(maybe("local-server-default:1234")).toBeUndefined();
  expect(maybe("local-empty")).toBeUndefined();
});

it("explains what to start when no server is found, without naming a model", async () => {
  await mount({ ...SNAPSHOT, runtimes: SNAPSHOT.runtimes.filter((runtime) => runtime.status === "not_running"), endpoints: [] });
  expect(byTestId("local-empty").textContent).toBe(
    "No model server is running on this computer. Install and start Ollama, LM Studio, llama.cpp or vLLM with a model " +
    "of your choice, then choose Rescan, or add a server at another address with Add endpoint.",
  );
});

it("shows a saved server that is not answering, so it can be edited or removed", async () => {
  const offline = { ...SHED, status: "unreachable" as const, kind: null, runtime: null, models: [], error: { code: "unreachable", message: "The server did not answer in time." } };
  await mount({ ...SNAPSHOT, runtimes: [offline] });
  const row = byTestId("local-server-ep-0a1b2c3d");
  expect(row.textContent).toContain("Not answering");
  expect(row.textContent).toContain("The server did not answer in time.");
  expect(button("Edit Shed server", row)).toBeDefined();
});

it("rescans on request", async () => {
  await mount();
  vi.mocked(transport.fetchLocalModels).mockClear();
  click(byTestId("local-rescan"));
  await flush();
  expect(transport.fetchLocalModels).toHaveBeenCalledWith({ refresh: true });
});

it("adds a server from a preset suggestion, keeping the saved ones", async () => {
  const added = { id: "ep-new", name: "Workshop", baseUrl: "http://192.168.1.30:1234/v1", apiKeyEnv: "MERIDIAN_LOCAL_MODEL_WORKSHOP", hasApiKey: true };
  const save = vi.spyOn(transport, "saveLocalEndpoints").mockResolvedValue({ ...SNAPSHOT, endpoints: [...SNAPSHOT.endpoints, added] });
  await mount();
  click(byTestId("local-add"));
  // One click fills the runtime's usual address; the name and host are then edited.
  expect(LOCAL_RUNTIME_PRESETS.map((preset) => preset.name)).toEqual(["Ollama", "LM Studio", "llama.cpp", "vLLM"]);
  click(button("LM Studio", byTestId("local-endpoint-form")));
  expect(fields().map((input) => input.value)).toEqual(["LM Studio", "http://127.0.0.1:1234/v1", ""]);
  type(fields()[0]!, "Workshop");
  type(fields()[1]!, " http://192.168.1.30:1234/v1 ");
  type(fields()[2]!, "MERIDIAN_LOCAL_MODEL_WORKSHOP");
  await submit();
  expect(save).toHaveBeenCalledWith([
    { id: "ep-0a1b2c3d", name: "Shed server", baseUrl: "http://192.168.1.20:9000/v1", apiKeyEnv: null },
    { name: "Workshop", baseUrl: "http://192.168.1.30:1234/v1", apiKeyEnv: "MERIDIAN_LOCAL_MODEL_WORKSHOP" },
  ]);
  expect(maybe("local-endpoint-form")).toBeUndefined();
});

it("keeps the form open with the Bridge's reason when a server cannot be saved", async () => {
  vi.spyOn(transport, "saveLocalEndpoints").mockRejectedValue(new LocalModelsError("Endpoint 2: Endpoint address is not supported.", 400, "bad_request"));
  await mount();
  click(byTestId("local-add"));
  type(fields()[0]!, "Metadata");
  type(fields()[1]!, "http://169.254.169.254/v1");
  await submit();
  expect(byTestId("local-endpoint-form").textContent).toContain("Endpoint 2: Endpoint address is not supported.");
  expect(fields()[1]!.value).toBe("http://169.254.169.254/v1");
});

const LOCAL_ONLY = "Model servers can be added, changed or removed only from a browser on the computer Meridian runs on.";

it("names the variable a key is read from in the form", async () => {
  await mount();
  click(byTestId("local-add"));
  expect(fields()[2]!.getAttribute("placeholder")).toBe("MERIDIAN_LOCAL_MODEL_KEY");
  expect(byTestId("local-endpoint-form").textContent).toContain("It starts with MERIDIAN_LOCAL_MODEL_, then capital letters");
});

it.each(["add", "remove"])("puts the reason in place of the form and its buttons when another device may not %s a server", async (action) => {
  vi.spyOn(transport, "saveLocalEndpoints").mockRejectedValue(new LocalModelsError(LOCAL_ONLY, 403, "endpoints_local_only"));
  await mount();
  if (action === "add") {
    click(byTestId("local-add"));
    type(fields()[0]!, "Workshop");
    type(fields()[1]!, "http://192.168.1.30:1234/v1");
    await submit();
  } else {
    click(button("Remove Shed server"));
    click(button("Remove", findOne(doc.body, (node) => node.getAttribute("role") === "alertdialog")));
    await flush();
  }
  expect(byTestId("local-endpoints-readonly").textContent).toContain(LOCAL_ONLY);
  expect(text().split(LOCAL_ONLY)).toHaveLength(2);
  expect(maybe("local-endpoint-form")).toBeUndefined();
  expect(maybe("local-add")).toBeUndefined();
  expect(findOptional(doc.body, (node) => node.getAttribute("aria-label") === "Edit Shed server")).toBeUndefined();
  // The servers and what may still be done with them stay.
  expect(byTestId("local-server-ep-0a1b2c3d").textContent).toContain("Shed server");
  expect(button("Unload sparrow:7b")).toBeDefined();
});

it("edits a saved server in place", async () => {
  const save = vi.spyOn(transport, "saveLocalEndpoints").mockResolvedValue(SNAPSHOT);
  await mount();
  click(button("Edit Shed server"));
  expect(fields().map((input) => input.value)).toEqual(["Shed server", "http://192.168.1.20:9000/v1", ""]);
  // Presets are a way to start a new row, not to overwrite a saved one.
  expect(findOptional(byTestId("local-endpoint-form"), (node) => node.getAttribute("class") === "settings-local-presets")).toBeUndefined();
  type(fields()[0]!, "Garden shed");
  await submit();
  expect(save).toHaveBeenCalledWith([{ id: "ep-0a1b2c3d", name: "Garden shed", baseUrl: "http://192.168.1.20:9000/v1", apiKeyEnv: null }]);
});

it("removes a saved server only after a yes", async () => {
  const save = vi.spyOn(transport, "saveLocalEndpoints").mockResolvedValue({ ...SNAPSHOT, endpoints: [] });
  await mount();
  click(button("Remove Shed server"));
  const dialog = findOne(doc.body, (node) => node.getAttribute("role") === "alertdialog");
  expect(dialog.textContent).toContain("Remove Shed server?");
  click(button("Cancel", dialog));
  await flush();
  expect(save).not.toHaveBeenCalled();
  click(button("Remove Shed server"));
  click(button("Remove", findOne(doc.body, (node) => node.getAttribute("role") === "alertdialog")));
  await flush();
  expect(save).toHaveBeenCalledWith([]);
});

it("asks before unloading, names the turns it would stop, and says why when it is refused", async () => {
  const turn = { id: "t1", endpointId: "default:11434", model: "sparrow:7b", label: "Tidy the nest" };
  vi.spyOn(transport, "planLocalModel").mockResolvedValue(plan({
    action: "unload", model: "sparrow:7b", unload: ["sparrow:7b"], load: null, activeTurns: [turn], needsAllowActiveTurns: true,
  }));
  const applied = vi.spyOn(transport, "applyLocalModel").mockRejectedValue(new LocalModelsError("Ollama did not unload sparrow:7b.", 502, "failed"));
  await mount();
  click(button("Unload sparrow:7b"));
  await flush();
  expect(transport.planLocalModel).toHaveBeenCalledWith("default:11434", "sparrow:7b", true);
  const dialog = findOne(doc.body, (node) => node.getAttribute("role") === "alertdialog");
  expect(dialog.textContent).toContain("Unload sparrow:7b?");
  expect(dialog.textContent).toContain("This stops what is running on it:");
  expect(dialog.textContent).toContain("Tidy the nest");
  expect(applied).not.toHaveBeenCalled();
  click(button("Unload", dialog));
  await flush();
  expect(applied).toHaveBeenCalledWith("token-1", true, false);
  expect(byTestId("local-server-default:11434").textContent).toContain("Ollama did not unload sparrow:7b.");
});

it("saves the one-model switch, and puts it back when the save is refused", async () => {
  const save = vi.spyOn(transport, "saveLocalModelSettings").mockResolvedValue({ oneModelPerServer: false });
  await mount();
  const toggle = byTestId("local-one-model");
  expect(toggle.checked).toBe(true);
  toggle.checked = false;
  act(() => reactProps(toggle).onChange({ target: toggle, currentTarget: toggle }));
  await flush();
  expect(save).toHaveBeenCalledWith({ oneModelPerServer: false });
  expect(byTestId("local-one-model").checked).toBe(false);

  save.mockRejectedValue(new LocalModelsError("The setting could not be saved.", 503, "file_in_use"));
  toggle.checked = true;
  act(() => reactProps(toggle).onChange({ target: toggle, currentTarget: toggle }));
  await flush();
  expect(byTestId("local-one-model").checked).toBe(false);
  expect(text()).toContain("The setting could not be saved.");
});

it("groups local models under their server in a model select, with their state", async () => {
  resetLocalModelsForTesting({ snapshot: { ...SNAPSHOT, runtimes: [NEST] }, settings: { oneModelPerServer: true } });
  root = createRoot(container as unknown as Element);
  act(() => root!.render(
    <select>
      <ModelOptions options={[
        { id: "zai/glm-5.3", label: "GLM 5.3" },
        { id: "ollama/sparrow:7b", label: "Sparrow 7B" },
        { id: "ollama/heron:latest", label: "Heron" },
        { id: "lmstudio/aviary/wren-3b", label: "Wren 3B" },
      ]} />
    </select>,
  ));
  const select = findOne(container, (node) => node.tagName === "SELECT");
  expect(select.children.map((node) => [node.tagName, node.getAttribute("label") ?? node.textContent])).toEqual([
    ["OPTION", "GLM 5.3"],
    ["OPTGROUP", "Local · Ollama"],
    ["OPTGROUP", "Local · LM Studio · server offline"],
  ]);
  expect(findAll(select, (node) => node.tagName === "OPTION").map((node) => [node.getAttribute("value"), node.textContent])).toEqual([
    ["zai/glm-5.3", "GLM 5.3"],
    ["ollama/sparrow:7b", "Sparrow 7B · loaded"],
    ["ollama/heron:latest", "Heron · not loaded"],
    ["lmstudio/aviary/wren-3b", "Wren 3B"],
  ]);
});
