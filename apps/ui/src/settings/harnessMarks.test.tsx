import { describe, expect, it } from "vitest";
import { renderToString } from "react-dom/server";
import { HarnessMark } from "./harnessMarks";

describe("HarnessMark", () => {
  it.each(["zai/glm-5.3", "zai/glm-5.3-flash", "openrouter/z-ai/glm-5.3", "nous/z-ai/glm-5.3", "glm-4.7"])("uses the Z.AI mark for GLM model %s", (model) => {
    const html = renderToString(<HarnessMark harness="opencode" model={model} colored />);
    expect(html).toContain('data-harness-mark="zai"');
    expect(html).toContain('d="M12.105 2L9.927 4.953');
    expect(html).not.toContain('data-harness-mark="opencode"');
  });
  it("renders the colored Grok tile mark in white, not blue", () => {
    const html = renderToString(<HarnessMark harness="grok" size={28} colored />);
    expect(html).toContain('data-harness-mark="grok"');
    expect(html).toContain('d="M9.27 15.29l7.978-5.897');
    expect(html).not.toContain("M14.234 10.162 22.977");
    expect(html).toContain('style="color:#ffffff"');
    expect(html).not.toContain("#3b82f6");
  });

  it("uses the multicolor Gemini mark on colored Antigravity tiles only", () => {
    const html = renderToString(<HarnessMark harness="antigravity" size={28} colored />);
    for (const color of ["#3186FF", "#08B962", "#F94543", "#FABC12"]) expect(html).toContain(color);
    expect(html).toContain("<linearGradient");
    expect(renderToString(<HarnessMark harness="antigravity" />)).not.toContain("<linearGradient");
  });

  it("keeps Gemini gradient IDs unique when several tiles render together", () => {
    const html = renderToString(<><HarnessMark harness="antigravity" colored /><HarnessMark harness="antigravity" colored /></>);
    const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);
    expect(ids).toHaveLength(6);
    expect(new Set(ids).size).toBe(6);
    for (const match of html.matchAll(/url\(#([^)]+)\)/g)) expect(ids).toContain(match[1]);
  });

  it("uses Muse's real blue M logo for the native Muse CLI, not Meta's infinity mark", () => {
    const html = renderToString(<HarnessMark harness="muse" size={28} colored />);
    expect(html).toContain('data-harness-mark="muse"');
    expect(html).toContain('style="color:#0082fb"');
    expect(html).toContain('d="M5.91 3.869');
    for (const color of ["#0082FB", "#0064E0", "#0040DC"]) expect(html).toContain(color);
    expect(html).toContain("<linearGradient");
    expect(html).not.toContain('d="M6.915 4.03');
    expect(html).not.toContain("<circle");
    const compact = renderToString(<HarnessMark harness="muse" />);
    expect(compact).toContain('data-harness-mark="muse"');
    expect(compact).toContain('d="M5.91 3.869');
    expect(compact).not.toContain("<linearGradient");
  });

  it("keeps Muse gradient IDs unique when several tiles render together", () => {
    const html = renderToString(<><HarnessMark harness="muse" colored /><HarnessMark harness="muse" colored /></>);
    const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    for (const match of html.matchAll(/url\(#([^)]+)\)/g)) expect(ids).toContain(match[1]);
  });

  it.each([
    "example-local/qwen9.9-11b",
    "openrouter/qwen/qwen3.5-coder:free",
    "qwen3-coder",
    "  local/Qwen9.9-11B  ",
  ])("uses Qwen's purple logo on an OpenCode tile running %s", (model) => {
    const html = renderToString(<HarnessMark harness="opencode" model={model} size={28} colored />);
    expect(html).toContain('data-harness-mark="qwen"');
    expect(html).toContain('style="color:#615ced"');
    expect(html).toContain("<path");
    expect(html).not.toContain('data-harness-mark="opencode"');
  });

  it.each([undefined, "", "opencode/muse-spark-1.3-contributor-free", "openrouter/nvidia/nemotron-3.5-lightning:free", "local/not-qwen"])("keeps the OpenCode mark for non-Qwen model %s", (model) => {
    const html = renderToString(<HarnessMark harness="opencode" model={model} colored />);
    expect(html).toContain('data-harness-mark="opencode"');
  });

  it("does not replace a different CLI's mark just because its model contains Qwen", () => {
    expect(renderToString(<HarnessMark harness="muse" model="qwen9.9-11b" />))
      .toContain('data-harness-mark="muse"');
  });

  it.each(["claude", "codex", "grok", "antigravity", "opencode", "muse"])("gives %s a colored tile variant without changing compact marks", (harness) => {
    const html = renderToString(<HarnessMark harness={harness} size={28} colored />);
    expect(html).toContain('width="28"');
    expect(html).toContain('height="28"');
    expect(html).toMatch(/style="color:#[a-f0-9]{6}"/i);
    expect(renderToString(<HarnessMark harness={harness} />)).not.toContain('style="color:');
  });

  it.each([
    ["claude", "anthropic"],
    ["codex", "openai"],
    ["antigravity", "gemini"],
    ["grok", "grok"],
  ])("renders the %s mark as a currentColor path", (harness, mark) => {
    const html = renderToString(<HarnessMark harness={harness} />);

    expect(html).toContain(`data-harness-mark="${mark}"`);
    expect(html).toContain('viewBox="0 0 24 24"');
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain("<path");
    expect(html).toContain("currentColor");
  });

  it("renders a neutral fallback for an unknown harness", () => {
    const html = renderToString(<HarnessMark harness="future-model" />);

    expect(html).toContain('data-harness-mark="fallback"');
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain("currentColor");
  });

  it("renders the official OpenCode mark as a currentColor shape, not a text placeholder", () => {
    const html = renderToString(<HarnessMark harness="opencode" />);

    expect(html).toContain('data-harness-mark="opencode"');
    expect(html).toContain('viewBox="0 0 24 24"');
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain("<path");
    expect(html).toContain("currentColor");
    // Negative assertion: the letter placeholder is gone.
    expect(html).not.toContain("<text");
    expect(html).not.toContain(">O</text>");
  });
});
