import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CHAT_TARGET_MARK, CHAT_TARGET_MARK_MS } from "./chatTarget";

const strip = (source: string) => source.replace(/\/\*[\s\S]*?\*\//gu, "");
const chatCss = strip(readFileSync(new URL("./projectChat.css", import.meta.url), "utf8"));
const themeCss = ["../theme/glass.css", "../theme/dusk.css", "../theme/nightCircuit.css"]
  .map((file) => strip(readFileSync(new URL(file, import.meta.url), "utf8")))
  .join("\n");

// Typing in the chat message box shows the cursor and
// nothing else. The rule lives in the chat's own stylesheet so it holds in
// every theme; a theme must not bring the highlight back.
describe("chat message box focus", () => {
  it("draws no ring on the message box, with a selector that outranks the panel-wide focus ring", () => {
    expect(chatCss).toMatch(/\.project-chat :focus-visible\s*\{[^}]*outline:\s*2px/u);
    expect(chatCss).toMatch(
      /\.project-chat \.project-chat-composer-card textarea:focus-visible\s*\{\s*outline:\s*none;\s*\}/u,
    );
  });

  it("marks the place a button took the person to, still where motion is reduced", () => {
    expect(chatCss).toMatch(/\.project-chat \[data-pointed-at="true"\]\s*\{\s*outline:\s*2px solid var\(--accent\);[^}]*animation:\s*chat-target-pointed-at 1\.8s/u);
    expect(CHAT_TARGET_MARK).toBe("data-pointed-at");
    expect(CHAT_TARGET_MARK_MS).toBe(1800);
    expect(chatCss).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.project-chat \[data-pointed-at="true"\]\s*\{\s*animation:\s*none;/u);
  });

  it("does not restyle the card while the message box has focus, in any theme", () => {
    expect(`${chatCss}\n${themeCss}`).not.toMatch(/project-chat-composer-card:focus/u);
  });
});
