import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const strip = (source: string) => source.replace(/\/\*[\s\S]*?\*\//gu, "");
const chatCss = strip(readFileSync(new URL("./projectChat.css", import.meta.url), "utf8"));
const themeCss = ["../theme/glass.css", "../theme/dusk.css", "../theme/nightCircuit.css"]
  .map((file) => strip(readFileSync(new URL(file, import.meta.url), "utf8")))
  .join("\n");

// the maintainer, 2026-12-05: typing in the chat message box shows the cursor and
// nothing else. The rule lives in the chat's own stylesheet so it holds in
// every theme; a theme must not bring the highlight back.
describe("chat message box focus", () => {
  it("draws no ring on the message box, with a selector that outranks the panel-wide focus ring", () => {
    expect(chatCss).toMatch(/\.project-chat :focus-visible\s*\{[^}]*outline:\s*2px/u);
    expect(chatCss).toMatch(
      /\.project-chat \.project-chat-composer-card textarea:focus-visible\s*\{\s*outline:\s*none;\s*\}/u,
    );
  });

  it("does not restyle the card while the message box has focus, in any theme", () => {
    expect(`${chatCss}\n${themeCss}`).not.toMatch(/project-chat-composer-card:focus/u);
  });
});
