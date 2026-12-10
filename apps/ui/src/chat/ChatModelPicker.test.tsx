import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ChatModelPicker, ProviderIcon, groupChatModels } from "./ChatModelPicker";

const hooks = vi.hoisted(() => ({
  browsing: undefined as unknown,
  effects: [] as Array<() => void | (() => void)>,
}));

vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useId: () => "picker",
  useRef: () => ({ current: null }),
  useMemo: (make: () => unknown) => make(),
  useState: () => [hooks.browsing, (next: unknown) => { hooks.browsing = next; }],
  useEffect: (setup: () => void | (() => void)) => { hooks.effects.push(setup); },
}));

const models = [
  { id: "claude:sonnet", label: "Claude · Sonnet 5.5" },
  { id: "claude:opus", label: "Claude · Opus 5.5" },
  { id: "codex:gpt-6.2-sol-900k", label: "Codex · GPT-6.2-Sol 900K" },
  { id: "codex:gpt-6.2-sol", label: "Codex · GPT-6.2-Sol" },
  { id: "codex:terra", label: "Codex · GPT-5.6-Terra" },
  ...["High", "XHigh", "Low", "Medium"].map((effort) => ({
    id: `antigravity:neon-${effort.toLowerCase()}`, label: `Antigravity · Gemini 4 Neon (${effort})`,
  })),
  ...["Neon", "Carbon", "Argon"].map((variant) => ({
    id: `antigravity:orchestrator-${variant.toLowerCase()}`, label: `Antigravity · Orchestrator (${variant})`,
  })),
];

afterEach(() => {
  hooks.browsing = undefined;
  hooks.effects.length = 0;
  vi.unstubAllGlobals();
});

it("groups by provider and base model, sorts effort and context, and preserves other variant order", () => {
  const groups = groupChatModels(models).map(({ key, models }) => [
    key, models.map(({ name, variants }) => [name, variants.map(({ label }) => label)]),
  ]);
  expect(groups).toEqual([
    ["claude", [["Sonnet 5.5", [""]], ["Opus 5.5", [""]]]],
    ["codex", [["GPT-6.2 Sol", ["Standard", "900K"]], ["GPT-5.6 Terra", [""]]]],
    ["antigravity", [
      ["Gemini 4 Neon", ["Low", "Medium", "High", "XHigh"]],
      ["Orchestrator", ["Neon", "Carbon", "Argon"]],
    ]],
  ]);
});

it("recognizes 900K from an ID and humanizes raw slugs when the human label is absent", () => {
  expect(groupChatModels([
    { id: "codex:example", label: "" },
    { id: "codex:example-900k", label: "example-900k" },
  ])).toEqual([{ key: "codex", models: [{ name: "Example", variants: [
    { id: "codex:example", label: "Standard" },
    { id: "codex:example-900k", label: "900K" },
  ] }] }]);
});

it("renders human-readable trigger and option labels even when given raw model IDs, without duplicating provider prefixes", () => {
  const rawModels = [
    { id: "claude:claude-opus-5-5", label: "Claude · claude-opus-5-5" },
    { id: "claude:claude-fable-5-2", label: "" },
    { id: "codex:gpt-6.2-sol", label: "Codex · gpt-6.2-sol" },
    { id: "antigravity:gemini-4-neon-medium", label: "Antigravity · gemini-4-neon-medium" },
    { id: "grok:grok-4.7", label: "Grok · grok-4.7" },
  ];
  const claudeTrigger = setup("claude:claude-opus-5-5", false, rawModels).render().button("Model");
  expect(claudeTrigger?.props.title).toBe("Claude · Opus 5.5");
  expect(claudeTrigger?.props.title).not.toContain("claude-opus-5-5");

  const grokTrigger = setup("grok:grok-4.7", false, rawModels).render().button("Model");
  expect(grokTrigger?.props.title).toBe("Grok 4.7");
  expect(grokTrigger?.props.title).not.toContain("Grok · Grok");

  const agyTrigger = setup("antigravity:gemini-4-neon-medium", false, rawModels).render().button("Model");
  expect(agyTrigger?.props.title).toBe("Antigravity · Gemini 4 Neon (Medium)");
});

it("groups off-catalogue 900K models cleanly without doubling the separator", () => {
  const offCatalogue = [
    { id: "codex:gpt-7.0-nova", label: "Codex · GPT-7.0 Nova" },
    { id: "codex:gpt-7.0-nova-900k", label: "Codex · GPT-7.0 Nova · 900K" },
  ];
  expect(groupChatModels(offCatalogue)).toEqual([
    {
      key: "codex",
      models: [
        {
          name: "GPT-7.0 Nova",
          variants: [
            { id: "codex:gpt-7.0-nova", label: "Standard" },
            { id: "codex:gpt-7.0-nova-900k", label: "900K" },
          ],
        },
      ],
    },
  ]);
  const trigger = setup("codex:gpt-7.0-nova-900k", false, offCatalogue).render().button("Model");
  expect(trigger?.props.title).toBe("Codex · GPT-7.0 Nova · 900K");
});

type Element = ReactElement<{ children?: ReactNode; [prop: string]: unknown }>;

function descendants(node: ReactNode): Element[] {
  return Children.toArray(node).flatMap((child) =>
    isValidElement<Element["props"]>(child) ? [child, ...descendants(child.props.children)] : []);
}

function setup(model = "claude:sonnet", disabled = false, available = models) {
  const onSelect = vi.fn();
  function render() {
    hooks.effects.length = 0;
    const elements = descendants(ChatModelPicker({ model, models: available, disabled, onSelect }));
    const button = (name: string) => elements.find((node) =>
      node.type === "button" && (node.props["aria-label"] === name || Children.toArray(node.props.children)[0] === name));
    return {
      elements,
      button,
      dialog: elements.find(({ props }) => props.role === "dialog"),
      click: (name: string) => (button(name)!.props.onClick as () => void)(),
    };
  }
  return { onSelect, render };
}

it("opens on the active provider and immediately selects a single-variant model", () => {
  const { onSelect, render } = setup();
  render().click("Model");
  expect(render().button("Claude")?.props["aria-selected"]).toBe(true);
  render().click("Opus 5.5");
  expect(onSelect).toHaveBeenCalledExactlyOnceWith("claude:opus");
  expect(render().dialog).toBeUndefined();
});

it("shows the provider-change note while browsing and waits for a variant before selecting", () => {
  const { onSelect, render } = setup();
  render().click("Model");
  render().click("Antigravity");
  expect(render().elements.some(({ props }) => props.children === "Switching provider starts a new conversation.")).toBe(false);
  expect(onSelect).not.toHaveBeenCalled();
  expect(render().button("High")).toBeUndefined();
  render().click("Gemini 4 Neon");
  expect(render().button("High")?.props["aria-pressed"]).toBe(false);
  expect(onSelect).not.toHaveBeenCalled();
  render().click("High");
  expect(onSelect).toHaveBeenCalledExactlyOnceWith("antigravity:neon-high");
  expect(render().dialog).toBeUndefined();
});

it("shows the active variant and closes on Escape or an outside pointer press", () => {
  const doc = new EventTarget();
  vi.stubGlobal("document", doc);
  const { onSelect, render } = setup("antigravity:neon-medium");
  render().click("Model");
  expect(render().button("Medium")?.props["aria-pressed"]).toBe(true);
  const cleanups = hooks.effects.map((setup) => setup());
  doc.dispatchEvent(Object.assign(new Event("keydown"), { key: "Escape" }));
  expect(render().dialog).toBeUndefined();
  cleanups.forEach((cleanup) => cleanup?.());

  render().click("Model");
  expect(render().dialog).toBeDefined();
  const pointerCleanups = hooks.effects.map((setup) => setup());
  doc.dispatchEvent(new Event("pointerdown"));
  expect(render().dialog).toBeUndefined();
  pointerCleanups.forEach((cleanup) => cleanup?.());
  expect(onSelect).not.toHaveBeenCalled();
});

it("gives Muse its real icon, not the generic fallback", () => {
  const icon = ProviderIcon({ model: "muse:muse-wonder-1.0" }) as ReactElement<{ [prop: string]: unknown }>;
  expect(icon.props["data-provider"]).toBe("muse");
  expect(JSON.stringify(icon.props.style)).toContain("M5.91");
  expect(JSON.stringify(icon.props.style)).toContain("0082FB");
  const fallback = ProviderIcon({ model: "unknown:model" }) as ReactElement<{ [prop: string]: unknown }>;
  expect(fallback.props["data-provider"]).toBe("unknown");
});

it("disables the trigger during turns and when the catalog is empty", () => {
  expect(setup("claude:sonnet", true).render().button("Model")?.props.disabled).toBe(true);
  expect(setup("claude:sonnet", false, []).render().button("Model")?.props.disabled).toBe(true);
});
