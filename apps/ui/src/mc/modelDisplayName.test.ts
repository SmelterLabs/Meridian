import { describe, expect, it } from "vitest";
import {
  liveHarnessModel as liveModelOf,
  setLiveHarnessModels as setLiveModels,
  subscribeLiveHarnessModels,
} from "./modelDisplayName";

describe("subscribeLiveHarnessModels", () => {
  it("tells a drawn tile when the live models arrive, and only when they change", () => {
    setLiveModels({});
    let calls = 0;
    const stop = subscribeLiveHarnessModels(() => { calls += 1; });
    setLiveModels({ muse: "muse-wonder-1.0" });
    expect(calls).toBe(1);
    expect(liveModelOf("muse")).toBe("muse-wonder-1.0");
    setLiveModels({ muse: "muse-wonder-1.0" });
    expect(calls).toBe(1);
    stop();
    setLiveModels({});
    expect(calls).toBe(1);
  });
});

import {
  formatModelDisplayName,
  formatProviderModelLabel,
  harnessLabelIsAmbiguous,
  isHarnessShapedLabel,
  isRawModelIdLabel,
  modelDisplayName,
  modelFamilyName,
  profileDisplayLabel,
  providerDisplayName,
  setLiveHarnessModels,
} from "./modelDisplayName";

/**
 * Every id here is a REAL value out of the served roster (86akh8bq4), not a
 * friendly fixture. The previous pass on this card was validated against
 * labels like "Muse Spark" that already read well, which is exactly why a
 * 352px label in a 159px rail survived review.
 */
const MUSE = "opencode/muse-spark-1.3-contributor-free";
const MIMO = "opencode/mimo-v2.5-free";
const DEEPSEEK = "opencode/deepseek-v4-flash-free";
const QWEN = "example-local/qwen9.9-11b";

/** What makes "Opencode" unreadable: four profiles, one harness, four models. */
const ZEN_PEERS = [
  { harness: "opencode", model: MUSE },
  { harness: "opencode", model: MIMO },
  { harness: "opencode", model: DEEPSEEK },
  { harness: "opencode", model: QWEN },
];

describe("modelDisplayName", () => {
  it("reads the three real Zen ids as short human names", () => {
    expect(modelDisplayName(MUSE)).toBe("Muse Spark 1.3");
    expect(modelDisplayName(MIMO)).toBe("Mimo v2.5");
    expect(modelDisplayName(DEEPSEEK)).toBe("Deepseek v4 Flash");
    for (const id of [MUSE, MIMO, DEEPSEEK]) {
      const name = modelDisplayName(id) as string;
      // The rail is 159px; the raw MuseSpark id measured 352px in it. At the
      // rail's ~7px/char these all sit under 120px, leaving room for
      // the harness word ahead of them.
      expect(name.length).toBeLessThanOrEqual(17);
      expect(name.length).toBeLessThan(id.length);
      expect(name).not.toContain("/");
      expect(name).not.toMatch(/free|contributor/i);
    }
  });

  it("drops the provider prefix, whatever the provider is called", () => {
    expect(modelDisplayName(QWEN)).toBe("Qwen9.9 11B");
    expect(modelDisplayName("openrouter/vendor/thing-9-free")).toBe("Thing 9");
  });

  it("treats brackets as separators so a recorded Claude id has a name", () => {
    expect(modelDisplayName("opus[1m]")).toBe("Opus · 1M");
    expect(modelFamilyName("opus[1m]")).toBe("Opus");
  });

  it("strips tier words only from the tail", () => {
    // "free" leading is part of the name, not a price.
    expect(modelDisplayName("vendor/free-willy-3")).toBe("Free Willy 3");
    expect(modelDisplayName("vendor/atlas-preview-beta")).toBe("Atlas");
  });

  it("derives, rather than looking up: an id nobody has seen still reads", () => {
    expect(modelDisplayName("opencode/nimbus-writer-2.1-free")).toBe(
      "Nimbus Writer 2.1",
    );
    expect(modelDisplayName("opencode/kestrel-v9-turbo-contributor-free")).toBe(
      "Kestrel v9 Turbo",
    );
  });

  it("returns null when there is no name in the id to derive", () => {
    expect(modelDisplayName("opencode/free")).toBeNull();
    expect(modelDisplayName("opencode/")).toBeNull();
    expect(modelDisplayName("openrouter/2024-11-20")).toBeNull();
    expect(modelDisplayName(null)).toBeNull();
    expect(modelDisplayName(undefined)).toBeNull();
  });

  it("keeps a token's own capitalisation rather than re-spelling it", () => {
    expect(modelDisplayName("opencode/MiMo-v2.5-free")).toBe("MiMo v2.5");
  });

  it("reads Nous Portal ids, including ~ rolling aliases", () => {
    expect(modelDisplayName("nous/openai/gpt-sol")).toBe("GPT Sol");
    // The ~ is a rolling-alias marker, not a name: it is stripped, and the
    // trailing "latest" is part of what the alias tracks, so it stays.
    expect(modelDisplayName("nous/~openai/gpt-sol-latest")).toBe(
      "GPT Sol Latest",
    );
  });

  it("drops the :free suffix the same way it drops -free", () => {
    expect(
      modelDisplayName("openrouter/inclusionai/ling-3.0-flash-fin:free"),
    ).toBe("Ling 3.0 Flash Fin");
    expect(modelDisplayName("openrouter/vendor/thing:free")).toBe("Thing");
  });
});

describe("modelFamilyName", () => {
  it("stops at the first version or size token", () => {
    expect(modelFamilyName(MUSE)).toBe("Muse Spark");
    expect(modelFamilyName(MIMO)).toBe("Mimo");
    expect(modelFamilyName(DEEPSEEK)).toBe("Deepseek");
    expect(modelFamilyName(QWEN)).toBe("Qwen9.9");
  });

  it("keeps every token when the id opens with a version", () => {
    expect(modelFamilyName("vendor/3.5-sonnet")).toBe("3.5 Sonnet");
  });

  it("is null for the same unnameable ids as modelDisplayName", () => {
    expect(modelFamilyName("opencode/free")).toBeNull();
  });
});

describe("isRawModelIdLabel / isHarnessShapedLabel", () => {
  it("recognises the two shapes that fail the rail", () => {
    expect(isRawModelIdLabel(MUSE, MUSE)).toBe(true);
    expect(isRawModelIdLabel("Opencode", QWEN)).toBe(false);
    expect(isHarnessShapedLabel("Opencode", "opencode")).toBe(true);
    expect(isHarnessShapedLabel("OpenCode", "opencode")).toBe(true);
    expect(isHarnessShapedLabel("Local Qwen 9.9", "opencode")).toBe(false);
  });

  it("treats a slashless label identical to its model as raw", () => {
    expect(isRawModelIdLabel("grok-4.7", "grok-4.7")).toBe(true);
    expect(isRawModelIdLabel("Grok 4.7", "grok-4.7")).toBe(false);
  });
});

describe("Muse's label follows the model the Muse CLI is really set to", () => {
  it("names the live model, and only plain Muse when it is unknown", () => {
    setLiveHarnessModels({ muse: "muse-wonder-1.0" });
    expect(profileDisplayLabel("Muse", "muse", "subscription-default")).toBe("Muse Wonder 1.0");
    setLiveHarnessModels({ Muse: " muse-spark-1.3 " });
    expect(profileDisplayLabel("Muse", "muse", "subscription-default")).toBe("Muse Spark 1.3");
    for (const unknown of [undefined, null, [], { muse: 7 }, { muse: "  " }]) {
      setLiveHarnessModels(unknown);
      expect(profileDisplayLabel("Muse", "muse", "subscription-default")).toBe("Muse");
    }
  });
});

describe("profileDisplayLabel", () => {
  it.each([
    ["Antigravity", "antigravity", "gemini-3.8-flash-high", "Antigravity 3.8 Flash"],
    ["OpenCode", "opencode", "example-local/qwen9.9-11b", "Qwen9.9 11B"],
    ["OpenCode", "opencode", "opencode/nemotron-3.5-lightning-free", "Nemotron 3.5 Lightning"],
    ["Claude", "claude", "claude-opus-5-5", "Claude Opus 5.5"],
    ["Codex", "codex", "gpt-6-sol", "Codex GPT-6 Sol"],
    ["Grok", "grok", "grok-4.7", "Grok 4.7"],
  ])("shows the full model for %s (%s / %s)", (label, harness, model, expected) => {
    expect(profileDisplayLabel(label, harness, model)).toBe(expected);
  });

  it("does not relabel an older explicit model as the new default", () => {
    expect(profileDisplayLabel("Codex", "codex", "gpt-5.6-sol")).toBe("Codex GPT-5.6 Sol");
    expect(profileDisplayLabel("Claude", "claude", "claude-opus-5-4")).toBe("Claude Opus 5.4");
  });

  it("turns each real raw-id label into a readable name", () => {
    expect(profileDisplayLabel(MUSE, "opencode", MUSE)).toBe("Muse Spark 1.3");
    expect(profileDisplayLabel(MIMO, "opencode", MIMO)).toBe("Mimo v2.5");
    expect(profileDisplayLabel(DEEPSEEK, "opencode", DEEPSEEK)).toBe(
      "Deepseek v4 Flash",
    );
  });

  it("disambiguates a generic harness label with its model family", () => {
    expect(profileDisplayLabel("Opencode", "opencode", QWEN, ZEN_PEERS)).toBe(
      "Qwen9.9 11B",
    );
    expect(profileDisplayLabel("Opencode", "opencode", MUSE, ZEN_PEERS)).toBe(
      "Muse Spark 1.3",
    );
  });

  it("does not print the harness word twice when the model already contains it", () => {
    // Codex on gpt-5.3-codex-spark: start at the matching token so the rail
    // reads "Codex Spark", never "Codex · Codex" or "Codex · Gpt 5.3 Codex Spark".
    const codexPeers = [
      { harness: "codex", model: "gpt-5.3-codex-spark" },
      { harness: "codex", model: "gpt-5.3-codex-mini" },
    ];
    expect(
      profileDisplayLabel("Codex", "codex", "gpt-5.3-codex-spark", codexPeers),
    ).toBe("Codex Spark");
    expect(
      profileDisplayLabel("Codex", "codex", "gpt-5.3-codex-spark", codexPeers),
    ).not.toContain("Codex · Codex");
    // Grok 4.7 already leads with Grok — one phrase, not "Grok · Grok 4.7".
    expect(
      profileDisplayLabel("Grok", "grok", "grok-4.7", [
        { harness: "grok", model: "grok-4.7" },
        { harness: "grok", model: "grok-4.2" },
      ]),
    ).toBe("Grok 4.7");
    expect(
      profileDisplayLabel("Grok", "grok", "grok-4.7", [
        { harness: "grok", model: "grok-4.7" },
        { harness: "grok", model: "grok-4.2" },
      ]),
    ).not.toContain("Grok · Grok");
  });

  it("shows the model on a harness-shaped label even when it is the only profile", () => {
    // Sibling existence is not the trigger. A recorded model is enough.
    expect(
      profileDisplayLabel("Claude", "claude", "opus[1m]", [
        { harness: "claude", model: "opus[1m]" },
        ...ZEN_PEERS,
      ]),
    ).toBe("Claude · Opus");
    expect(
      profileDisplayLabel("Antigravity", "antigravity", "gemini-3.8-flash-high", ZEN_PEERS),
    ).toBe("Antigravity 3.8 Flash");
    expect(profileDisplayLabel("Opencode", "opencode", QWEN, undefined)).toBe(
      "Qwen9.9 11B",
    );
    expect(profileDisplayLabel("Grok", "grok", "grok-4.7")).toBe("Grok 4.7");
  });

  it("leaves a label a human actually chose completely alone", () => {
    expect(profileDisplayLabel("Local Qwen 9.9", "opencode", QWEN, ZEN_PEERS)).toBe(
      "Local Qwen 9.9",
    );
    expect(profileDisplayLabel("Muse Spark", "opencode", MUSE, ZEN_PEERS)).toBe(
      "Muse Spark",
    );
  });

  it("renders the six real models as distinct primary segments", () => {
    // Character-for-character the served roster (86akh6k6z). No friendly fixtures.
    expect(profileDisplayLabel("Claude", "claude", "opus[1m]")).toBe("Claude · Opus");
    expect(profileDisplayLabel("Grok", "grok", "grok-4.7")).toBe("Grok 4.7");
    expect(profileDisplayLabel("Codex", "codex", "gpt-5.3-codex-spark")).toBe(
      "Codex Spark",
    );
    expect(
      profileDisplayLabel("Antigravity", "antigravity", "gemini-3.8-flash-high"),
    ).toBe("Antigravity 3.8 Flash");
    expect(profileDisplayLabel(MUSE, "opencode", MUSE)).toBe("Muse Spark 1.3");
    expect(profileDisplayLabel("Opencode", "opencode", QWEN, ZEN_PEERS)).toBe(
      "Qwen9.9 11B",
    );
    for (const shown of [
      profileDisplayLabel("Claude", "claude", "opus[1m]"),
      profileDisplayLabel("Grok", "grok", "grok-4.7"),
      profileDisplayLabel("Codex", "codex", "gpt-5.3-codex-spark"),
      profileDisplayLabel("Antigravity", "antigravity", "gemini-3.8-flash-high"),
      profileDisplayLabel(MUSE, "opencode", MUSE),
      profileDisplayLabel("Opencode", "opencode", QWEN, ZEN_PEERS),
    ]) {
      expect(shown.toLowerCase()).not.toContain("codex · codex");
      expect(shown.toLowerCase()).not.toContain("grok · grok");
    }
  });

  it("renders an unparseable raw label unchanged rather than inventing one", () => {
    expect(profileDisplayLabel("opencode/free", "opencode", "opencode/free")).toBe(
      "opencode/free",
    );
    expect(
      profileDisplayLabel("openrouter/2024-11-20", "opencode", "openrouter/2024-11-20"),
    ).toBe("openrouter/2024-11-20");
    // A harness label whose model yields no name keeps the bare harness word.
    expect(
      profileDisplayLabel("Opencode", "opencode", "opencode/free", ZEN_PEERS),
    ).toBe("Opencode");
    expect(profileDisplayLabel("Opencode", "opencode", "", ZEN_PEERS)).toBe(
      "Opencode",
    );
  });
});

describe("formatModelDisplayName and formatProviderModelLabel", () => {
  it("formats known models across every provider with clean versions and context/effort suffixes", () => {
    expect(formatModelDisplayName("claude:claude-opus-5-5")).toBe("Claude Opus 5.5");
    expect(formatModelDisplayName("claude:claude-opus-5.5")).toBe("Claude Opus 5.5");
    expect(formatModelDisplayName("claude:opus[1m]")).toBe("Claude Opus 5.6 · 1M");
    expect(formatModelDisplayName("claude:claude-sonnet-5-5")).toBe("Claude Sonnet 5.5");
    expect(formatModelDisplayName("claude:claude-fable-5-2")).toBe("Claude Fable 5.2");
    expect(formatModelDisplayName("claude:claude-haiku-5-5")).toBe("Claude Haiku 5.5");
    expect(formatModelDisplayName("codex:gpt-6.2-sol")).toBe("GPT-6.2 Sol");
    expect(formatModelDisplayName("codex:gpt-6.2-sol-900k")).toBe("GPT-6.2 Sol · 900K");
    expect(formatModelDisplayName("antigravity:gemini-4-neon-medium")).toBe("Gemini 4 Neon (Medium)");
    expect(formatModelDisplayName("antigravity:gemini-4-hydrogen-xhigh")).toBe("Gemini 4 Hydrogen (XHigh)");
    expect(formatModelDisplayName("grok:grok-4.7")).toBe("Grok 4.7");
    expect(formatModelDisplayName("grok:grok-4.7-build-fast")).toBe("Grok 4.7 Build Fast");
    expect(formatModelDisplayName("opencode:example-local/qwen9.9-11b")).toBe("Qwen9.9 11B");
    expect(formatModelDisplayName("opencode:zai/glm-5.3")).toBe("GLM 5.3");
    expect(formatModelDisplayName("muse:muse-wonder-1.0")).toBe("Muse Wonder 1.0");
  });

  it("humanizes unseen future model IDs deterministically across providers", () => {
    expect(formatModelDisplayName("claude:claude-opus-6-0")).toBe("Claude Opus 6.0");
    expect(formatModelDisplayName("claude:claude-sonnet-6-1[1m]")).toBe("Claude Sonnet 6.1 · 1M");
    expect(formatModelDisplayName("codex:gpt-7.0-nova")).toBe("GPT-7.0 Nova");
    expect(formatModelDisplayName("codex:gpt-7.0-nova-900k")).toBe("GPT-7.0 Nova · 900K");
    expect(formatModelDisplayName("codex:gpt-6.2-sol-high")).toBe("GPT-6.2 Sol (High)");
    expect(formatModelDisplayName("codex:gpt-6.2-sol-medium")).toBe("GPT-6.2 Sol (Medium)");
    expect(formatModelDisplayName("antigravity:gemini-5-krypton-low")).toBe("Gemini 5 Krypton (Low)");
    expect(formatModelDisplayName("antigravity:gpt-oss-120b-medium")).toBe("GPT-OSS 120B (Medium)");
    expect(formatModelDisplayName("grok:grok-5.1-fast")).toBe("Grok 5.1 Fast");
    expect(formatModelDisplayName("opencode:openrouter/example/zephyr-4.2-free")).toBe("Zephyr 4.2");
  });

  it("formats Provider · Model labels without duplicating provider prefixes", () => {
    expect(formatProviderModelLabel("claude:claude-opus-5-5")).toBe("Claude · Opus 5.5");
    expect(formatProviderModelLabel("claude:claude-opus-6-0")).toBe("Claude · Opus 6.0");
    expect(formatProviderModelLabel("claude:opus[1m]")).toBe("Claude · Opus 5.6 · 1M");
    expect(formatProviderModelLabel("codex:gpt-6.2-sol")).toBe("Codex · GPT-6.2 Sol");
    expect(formatProviderModelLabel("codex:gpt-6.2-sol-900k")).toBe("Codex · GPT-6.2 Sol · 900K");
    expect(formatProviderModelLabel("antigravity:gemini-4-neon-medium")).toBe("Antigravity · Gemini 4 Neon (Medium)");
    expect(formatProviderModelLabel("antigravity:claude-opus-5-5-high")).toBe("Antigravity · Claude Opus 5.5 (High)");
    expect(formatProviderModelLabel("grok:grok-4.7")).toBe("Grok 4.7");
    expect(formatProviderModelLabel("grok:grok-4.7-build-fast")).toBe("Grok 4.7 Build Fast");
    expect(formatProviderModelLabel("opencode:zai/glm-5.3")).toBe("OpenCode · GLM 5.3");
    expect(formatProviderModelLabel("muse:muse-wonder-1.0")).toBe("Muse Wonder 1.0");
    expect(providerDisplayName("opencode:zai/glm-5.3")).toBe("OpenCode");
  });

  it("stays idempotent on off-catalogue 900K models, preserves legacy IDs as written, and handles prototype keys and name:tag IDs", () => {
    const first = formatProviderModelLabel("codex:gpt-7.0-nova-900k");
    expect(first).toBe("Codex · GPT-7.0 Nova · 900K");
    expect(formatProviderModelLabel("codex:gpt-7.0-nova-900k", { preferredLabel: first })).toBe(first);

    expect(formatModelDisplayName("grok-4.6", { provider: "grok" })).toBe("Grok 4.6");
    expect(formatProviderModelLabel("codex:gpt-5.6-terra-900k")).toBe("Codex · GPT-5.6 Terra · 900K");

    expect(() => formatProviderModelLabel("claude:constructor")).not.toThrow();
    expect(() => formatModelDisplayName("toString", { provider: "codex" })).not.toThrow();
    expect(() => formatProviderModelLabel("constructor:foo")).not.toThrow();

    expect(modelDisplayName("qwen3:8b")).toBe("Qwen3 8B");
    expect(modelDisplayName("mistral:latest")).toBe("Mistral");
    expect(modelDisplayName("mistral-medium-latest")).toBe("Mistral Medium");
    expect(modelDisplayName("openrouter/mistralai/mistral-medium")).toBe("Mistral Medium");
    expect(formatModelDisplayName("opencode:openrouter/microsoft/phi-4-medium")).toBe("Phi 4 Medium");
    expect(modelDisplayName("phi-4-medium")).toBe("Phi 4 Medium");
    expect(modelDisplayName("model-low")).toBe("Model Low");
    expect(formatModelDisplayName("grok:grok-5", { preferredLabel: "grok 5" })).toBe("Grok 5");
    expect(formatModelDisplayName("unknown:foo-bar")).toBe("Unknown Foo Bar");
    expect(formatProviderModelLabel("muse:subscription-default")).toBe("Muse");
    expect(providerDisplayName("gemini:foo")).toBe("gemini");
    expect(providerDisplayName("openai:bar")).toBe("openai");
    expect(formatModelDisplayName("claude:claude-opus-5-5[200k]")).toBe("Claude Opus 5.5 · 200K");
    expect(formatModelDisplayName("claude:opus[200k]")).toBe("Claude Opus 5.6 · 200K");
    expect(formatModelDisplayName("claude:claude-opus-6-0", { includeFamilyPrefix: false })).toBe("Opus 6.0");
    expect(modelDisplayName("llama-3-70")).toBe("Llama 3 70");
    expect(modelDisplayName("mistral-small-24-09")).toBe("Mistral Small 24 09");
    expect(formatModelDisplayName("opencode:vendor/foo-bar", { preferredLabel: "Foo / Bar 2" })).toBe("Foo / Bar 2");
    expect(formatProviderModelLabel("antigravity:gemini-4-neon-high")).toBe("Antigravity · Gemini 4 Neon (High)");
  });
});

describe("harnessLabelIsAmbiguous", () => {
  it("is true only when a sibling on the same harness runs a different model", () => {
    expect(harnessLabelIsAmbiguous("opencode", QWEN, ZEN_PEERS)).toBe(true);
    // The lone OpenCode profile: nothing to be confused with.
    expect(
      harnessLabelIsAmbiguous("opencode", QWEN, [
        { harness: "opencode", model: QWEN },
      ]),
    ).toBe(false);
    expect(harnessLabelIsAmbiguous("claude", "opus[1m]", ZEN_PEERS)).toBe(false);
    expect(harnessLabelIsAmbiguous("opencode", QWEN, [])).toBe(false);
    expect(harnessLabelIsAmbiguous("", QWEN, ZEN_PEERS)).toBe(false);
  });
});
