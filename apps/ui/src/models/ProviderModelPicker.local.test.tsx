import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ProviderModelPicker } from "./ProviderModelPicker";
import type { ModelOption } from "./registry";
import { SNAPSHOT } from "./localModels.fixture";
import { resetLocalModelsForTesting, withLocalModelOptions } from "./localModels";

const state = { snapshot: SNAPSHOT, settings: { oneModelPerServer: true } };

beforeEach(() => resetLocalModelsForTesting(state));
afterEach(() => resetLocalModelsForTesting());

it("lists local models in the New terminal picker's Local group, by server, with their state", () => {
  const options = withLocalModelOptions(
    [{ id: "zai/glm-5.3", label: "GLM 5.3", group: "zai-coding-plan" } as ModelOption], state,
    [{ id: "lmstudio/aviary/wren-3b", label: "Wren 3B" }],
  );
  const html = renderToStaticMarkup(
    <ProviderModelPicker value="ollama/sparrow:7b" onChange={() => {}} catalog={null} staticOptions={options} harness="opencode" />,
  );
  const local = html.slice(html.indexOf('id="mpk-local-body"'), html.indexOf("mpk-group-zai-coding-plan"));
  expect([...local.matchAll(/mpk-local-server-name">([^<]+)</g)].map((match) => match[1])).toEqual([
    "Ollama", "Shed server", "LM Studio · server offline",
  ]);
  expect([...local.matchAll(/mpk-option-label">([^<]+)</g)].map((match) => match[1])).toEqual([
    "sparrow:7b · loaded", "heron:latest · not loaded", "magpie-large · cannot swap", "Wren 3B",
  ]);
  expect(local).toContain('aria-checked="true" class="mpk-option" data-testid="mpk-option-ollama/sparrow:7b"');
  // Another provider's model is not drawn into the Local group.
  expect(local).not.toContain("GLM 5.3");
});
