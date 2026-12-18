import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CHAT_MODELS, SNAPSHOT, plan, progress } from "../models/localModels.fixture";
import { resetLocalModelsForTesting } from "../models/localModels";
import * as transport from "../transport/localModels";
import { LocalModelsError } from "../transport/localModels";
import { ChatModelPicker } from "./ChatModelPicker";
import { TestDocument, TestNode, findAll, findOne, findOptional, installTestDom } from "./testDom";

let doc: TestDocument;
let container: TestNode;
let root: Root | null = null;
let onSelect: ReturnType<typeof vi.fn<(id: string, effort?: string) => void>>;

const cls = (name: string) => (node: TestNode) => (node.getAttribute("class") ?? "").split(/\s+/).includes(name);
const popover = () => findOptional(doc.body, cls("chat-model-popover"));
const trigger = () => findOne(container, cls("chat-model-trigger"));
/** The row of a model, by the name it shows. */
function row(name: string): TestNode {
  return findOne(popover()!, (node) => cls("model-row")(node) && findAll(node, cls("model-main"))[0]?.children[1]?.textContent === name);
}
const main = (name: string) => findOne(row(name), cls("model-main"));
const swapLine = (name: string) => findOptional(row(name), (node) => node.getAttribute("data-testid") === "model-swap");

async function flush(ticks = 8) {
  for (let i = 0; i < ticks; i++) await act(async () => { await Promise.resolve(); });
}

function click(node: TestNode) {
  act(() => { node.dispatchEvent(new Event("click", { bubbles: true, cancelable: true })); });
}

function mount(model = "opencode:ollama/sparrow:7b") {
  root ??= createRoot(container as unknown as Element);
  act(() => root!.render(<ChatModelPicker models={CHAT_MODELS} model={model} disabled={false} onSelect={onSelect} />));
}

beforeEach(() => {
  ({ doc, container } = installTestDom(new Map()));
  resetLocalModelsForTesting({ snapshot: SNAPSHOT, settings: { oneModelPerServer: true } });
  vi.spyOn(transport, "fetchLocalModels").mockResolvedValue(SNAPSHOT);
  vi.spyOn(transport, "fetchLocalModelOperations").mockResolvedValue({ operations: [], turns: [], settings: { oneModelPerServer: true } });
  onSelect = vi.fn<(id: string, effort?: string) => void>();
});

afterEach(async () => {
  if (root) act(() => root?.unmount());
  root = null;
  await flush(2);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("marks a local model on the trigger", () => {
  mount();
  expect(trigger().textContent).toContain("Sparrow 7B");
  expect(findOne(trigger(), (node) => node.getAttribute("data-testid") === "model-local-chip").textContent).toBe("local");
  mount("opencode:zai/glm-5.3");
  expect(findOptional(trigger(), (node) => node.getAttribute("data-testid") === "model-local-chip")).toBeUndefined();
});

it("lists local models under OpenCode in a Local group, by server, each with its state word", () => {
  mount();
  click(trigger());
  const local = findOne(popover()!, cls("model-local"));
  expect(local.getAttribute("aria-label")).toBe("Local");
  // The Local group sits inside OpenCode's group, after OpenCode's own models.
  const group = local.parentNode!;
  expect(group.getAttribute("class")).toBe("model-group");
  expect(group.children.map((node) => node.getAttribute("class"))).toEqual(["model-row", "model-local"]);

  const servers = findAll(local, cls("model-local-server"));
  expect(servers.map((server) => server.children[0]!.textContent)).toEqual(["Ollama", "Shed server", "LM Studio · server offline"]);
  const words = (server: TestNode) => findAll(server, cls("model-state")).map((node) => node.textContent);
  expect(words(servers[0]!)).toEqual(["loaded", "not loaded"]);
  expect(words(servers[1]!)).toEqual(["cannot swap"]);
  // A model whose server is off is still listed, and marked.
  expect(words(servers[2]!)).toEqual(["server offline"]);
  expect(findAll(servers[2]!, cls("model-main"))[0]!.children[1]!.textContent).toBe("Wren 3B");
});

it("says what picking a model would do on its server, before it is picked", () => {
  mount();
  click(trigger());
  expect(swapLine("Heron")?.textContent).toBe("Unloads sparrow:7b, loads heron:latest");
  // Nothing would change for a model already loaded, or on a server that cannot be changed.
  expect(swapLine("Sparrow 7B")).toBeUndefined();
  expect(swapLine("Magpie Large")).toBeUndefined();
});

it("swaps on click, shows the phases inline, and selects the model once it is ready", async () => {
  vi.spyOn(transport, "planLocalModel").mockResolvedValue(plan());
  let finish!: () => void;
  vi.spyOn(transport, "applyLocalModel").mockReturnValue(new Promise((resolve) => {
    finish = () => resolve({ endpointId: "default:11434", model: "heron:latest", action: "swap", loaded: ["heron:latest"] });
  }));
  vi.mocked(transport.fetchLocalModelOperations).mockResolvedValue({
    operations: [progress("unloading", "sparrow:7b")], turns: [], settings: { oneModelPerServer: true },
  });
  mount();
  click(trigger());
  click(main("Heron"));
  await flush();
  expect(transport.planLocalModel).toHaveBeenCalledWith("default:11434", "heron:latest", false);
  expect(swapLine("Heron")?.textContent).toBe("Unloading sparrow:7b…");
  expect(row("Heron").getAttribute("aria-busy")).toBe("true");
  // Nothing is selected, and the picker stays open, until the server has the model.
  expect(onSelect).not.toHaveBeenCalled();
  // The trigger says it too: the swap is on the selected model's server.
  expect(trigger().textContent).toContain("Unloading sparrow:7b…");

  await act(async () => { finish(); await Promise.resolve(); });
  await flush();
  expect(onSelect).toHaveBeenCalledWith("opencode:ollama/heron:latest", undefined);
  expect(popover()).toBeUndefined();
});

it("leaves the selection as it was when the swap is refused, and says why", async () => {
  const message = 'Ollama cannot switch to heron:latest: "Tidy the nest" is running on sparrow:7b, which would be unloaded.';
  vi.spyOn(transport, "planLocalModel").mockResolvedValue(plan({ blocked: { code: "turn_running", message } }));
  const applied = vi.spyOn(transport, "applyLocalModel");
  mount();
  click(trigger());
  click(main("Heron"));
  await flush();
  expect(applied).not.toHaveBeenCalled();
  expect(onSelect).not.toHaveBeenCalled();
  expect(popover()).toBeDefined();
  expect(swapLine("Heron")?.textContent).toBe(message);
  expect(swapLine("Heron")?.getAttribute("role")).toBe("alert");
  expect(row("Sparrow 7B").getAttribute("data-current")).toBe("true");
});

it("leaves the selection as it was when the load fails", async () => {
  vi.spyOn(transport, "planLocalModel").mockResolvedValue(plan());
  vi.spyOn(transport, "applyLocalModel").mockRejectedValue(new LocalModelsError("Ollama did not load heron:latest in time.", 504, "timeout"));
  mount();
  click(trigger());
  click(main("Heron"));
  await flush();
  expect(onSelect).not.toHaveBeenCalled();
  expect(swapLine("Heron")?.textContent).toBe("Ollama did not load heron:latest in time.");
});

it("selects a model that needs nothing from its server without asking the server", async () => {
  const planned = vi.spyOn(transport, "planLocalModel");
  mount("opencode:zai/glm-5.3");
  click(trigger());
  // Its server is off: still a valid choice. The turn will say to start the server.
  click(main("Wren 3B"));
  expect(onSelect).toHaveBeenCalledWith("opencode:lmstudio/aviary/wren-3b", undefined);
  mount("opencode:zai/glm-5.3");
  click(trigger());
  click(main("Sparrow 7B"));
  expect(onSelect).toHaveBeenLastCalledWith("opencode:ollama/sparrow:7b", undefined);
  expect(planned).not.toHaveBeenCalled();
});
