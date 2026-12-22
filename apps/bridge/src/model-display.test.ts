import { describe, expect, it } from "vitest";
import {
  formatModelDisplayName,
  formatProviderModelLabel,
  humanizeModelId,
  parseCanonicalModelId,
  providerDisplayName,
} from "../../../shared/model-display.js";
import { SHARED_MODELS } from "./model-defaults-policy.js";

describe("shared/model-display", () => {
  it("parses canonical <provider>:<modelId> values without splitting :free suffixes", () => {
    expect(parseCanonicalModelId("claude:claude-opus-5-5")).toEqual({
      provider: "claude",
      modelId: "claude-opus-5-5",
    });
    expect(parseCanonicalModelId("opencode:openrouter/vendor/thing:free")).toEqual({
      provider: "opencode",
      modelId: "openrouter/vendor/thing:free",
    });
    expect(parseCanonicalModelId("openrouter/vendor/thing:free")).toEqual({
      provider: null,
      modelId: "openrouter/vendor/thing:free",
    });
    expect(providerDisplayName("opencode:zai/glm-5.3")).toBe("OpenCode");
  });

  it("formats catalog models and effort/context suffixes cleanly", () => {
    expect(formatModelDisplayName(SHARED_MODELS, "claude:claude-opus-5-5")).toBe("Claude Opus 5.5");
    expect(formatModelDisplayName(SHARED_MODELS, "claude:claude-opus-5.5")).toBe("Claude Opus 5.5");
    expect(formatModelDisplayName(SHARED_MODELS, "claude:opus[1m]")).toBe("Claude Opus 5.6 · 1M");
    expect(formatModelDisplayName(SHARED_MODELS, "claude:claude-sonnet-5-5")).toBe("Claude Sonnet 5.5");
    expect(formatModelDisplayName(SHARED_MODELS, "claude:claude-fable-5-2")).toBe("Claude Fable 5.2");
    expect(formatModelDisplayName(SHARED_MODELS, "codex:gpt-6.2-sol")).toBe("GPT-6.2 Sol");
    expect(formatModelDisplayName(SHARED_MODELS, "codex:gpt-6.2-sol-900k")).toBe("GPT-6.2 Sol · 900K");
    expect(formatModelDisplayName(SHARED_MODELS, "antigravity:gemini-4-neon-medium")).toBe("Gemini 4 Neon (Medium)");
    expect(formatModelDisplayName(SHARED_MODELS, "grok:grok-4.7")).toBe("Grok 4.7");
    expect(formatModelDisplayName(SHARED_MODELS, "opencode:example-local/qwen9.9-11b")).toBe("Qwen9.9 11B");
    expect(formatModelDisplayName(SHARED_MODELS, "opencode:zai/glm-5.3")).toBe("GLM 5.3");
  });

  it("formats Provider · Model labels without duplicating provider prefixes", () => {
    expect(formatProviderModelLabel(SHARED_MODELS, "claude:claude-opus-5-5")).toBe("Claude · Opus 5.5");
    expect(formatProviderModelLabel(SHARED_MODELS, "claude:claude-opus-6-0")).toBe("Claude · Opus 6.0");
    expect(formatProviderModelLabel(SHARED_MODELS, "codex:gpt-6.2-sol", { preferredLabel: "GPT-6.2-Sol" })).toBe("Codex · GPT-6.2 Sol");
    expect(formatProviderModelLabel(SHARED_MODELS, "antigravity:gemini-4-neon-high", { preferredLabel: "Gemini 4 Neon (High)" })).toBe("Antigravity · Gemini 4 Neon (High)");
    expect(formatProviderModelLabel(SHARED_MODELS, "grok:grok-4.7", { preferredLabel: "grok-4.7" })).toBe("Grok 4.7");
    expect(formatProviderModelLabel(SHARED_MODELS, "muse:muse-wonder-1.0")).toBe("Muse Wonder 1.0");
  });

  it("humanizes unseen dynamically discovered model IDs", () => {
    expect(humanizeModelId("claude-opus-6-2")).toBe("Claude Opus 6.2");
    expect(humanizeModelId("gpt-7.1-nova-high")).toBe("GPT-7.1 Nova (High)");
    expect(humanizeModelId("gpt-7.1-nova-900k")).toBe("GPT-7.1 Nova · 900K");
    expect(humanizeModelId("gemini-5-xenon-xhigh")).toBe("Gemini 5 Xenon (XHigh)");
    expect(humanizeModelId("grok-5.0-mini")).toBe("Grok 5.0 Mini");
    expect(humanizeModelId("opencode/free")).toBeNull();
  });

  it("is idempotent when re-formatting off-catalogue 900K labels across Bridge and UI", () => {
    const first = formatProviderModelLabel(SHARED_MODELS, "codex:gpt-7.0-nova-900k");
    expect(first).toBe("Codex · GPT-7.0 Nova · 900K");
    expect(formatProviderModelLabel(SHARED_MODELS, "codex:gpt-7.0-nova-900k", { preferredLabel: first })).toBe(first);
    expect(formatModelDisplayName(SHARED_MODELS, "codex:gpt-7.0-nova-900k", { preferredLabel: first })).toBe("GPT-7.0 Nova · 900K");
  });

  it("displays legacy IDs as written instead of their replacement model", () => {
    expect(formatModelDisplayName(SHARED_MODELS, "grok-4.6", { provider: "grok" })).toBe("Grok 4.6");
    expect(formatModelDisplayName(SHARED_MODELS, "gpt-5.6-terra-900k", { provider: "codex" })).toBe("GPT-5.6 Terra · 900K");
    expect(formatProviderModelLabel(SHARED_MODELS, "codex:gpt-5.6-terra-900k")).toBe("Codex · GPT-5.6 Terra · 900K");
    expect(formatModelDisplayName(SHARED_MODELS, "claude:claude-sonnet-5")).toBe("Claude Sonnet 5");
  });

  it("never throws on prototype-named provider or model keys and preserves bare name:tag IDs", () => {
    expect(() => formatProviderModelLabel(SHARED_MODELS, "claude:constructor")).not.toThrow();
    expect(() => formatModelDisplayName(SHARED_MODELS, "toString", { provider: "codex" })).not.toThrow();
    expect(() => formatProviderModelLabel(SHARED_MODELS, "constructor:foo")).not.toThrow();
    expect(() => formatProviderModelLabel(SHARED_MODELS, "__proto__:bar")).not.toThrow();
    expect(humanizeModelId("qwen3:8b")).toBe("Qwen3 8B");
    expect(humanizeModelId("mistral:latest")).toBe("Mistral");
    expect(humanizeModelId("mistral-medium-latest")).toBe("Mistral Medium");
    expect(humanizeModelId("openrouter/mistralai/mistral-medium")).toBe("Mistral Medium");
    expect(humanizeModelId("opencode:openrouter/microsoft/phi-4-medium")).toBe("Phi 4 Medium");
    expect(humanizeModelId("phi-4-medium")).toBe("Phi 4 Medium");
    expect(humanizeModelId("model-low")).toBe("Model Low");
    expect(formatModelDisplayName(SHARED_MODELS, "grok:grok-5", { preferredLabel: "grok 5" })).toBe("Grok 5");
    expect(formatModelDisplayName(SHARED_MODELS, "unknown:foo-bar")).toBe("Unknown Foo Bar");
    expect(formatProviderModelLabel(SHARED_MODELS, "muse:subscription-default")).toBe("Muse");
    expect(providerDisplayName("gemini:foo")).toBe("gemini");
    expect(providerDisplayName("openai:bar")).toBe("openai");
  });

  it("preserves explicit bracketed context and trailing effort suffixes on catalogue matches", () => {
    expect(formatModelDisplayName(SHARED_MODELS, "claude:claude-opus-5-5[200k]")).toBe("Claude Opus 5.5 · 200K");
    expect(formatModelDisplayName(SHARED_MODELS, "claude-opus-4-8[1m]")).toBe("Claude Opus 4.8 · 1M");
    expect(formatModelDisplayName(SHARED_MODELS, "claude:opus[200k]")).toBe("Claude Opus 5.6 · 200K");
    expect(formatModelDisplayName(SHARED_MODELS, "claude:claude-opus-6-0", { includeFamilyPrefix: false })).toBe("Opus 6.0");
    expect(humanizeModelId("llama-3-70")).toBe("Llama 3 70");
    expect(humanizeModelId("mistral-small-24-09")).toBe("Mistral Small 24 09");
    expect(formatModelDisplayName(SHARED_MODELS, "opencode:vendor/foo-bar", { preferredLabel: "Foo / Bar 2" })).toBe("Foo / Bar 2");
    expect(formatModelDisplayName(SHARED_MODELS, "antigravity:gemini-4-neon-high")).toBe("Gemini 4 Neon (High)");
    expect(formatProviderModelLabel(SHARED_MODELS, "antigravity:gemini-4-neon-high")).toBe("Antigravity · Gemini 4 Neon (High)");
  });
});
