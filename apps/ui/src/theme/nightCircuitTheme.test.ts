import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const nightCss = readFileSync(new URL("./nightCircuit.css", import.meta.url), "utf8");
const tokensCss = readFileSync(new URL("./tokens.css", import.meta.url), "utf8");
const designTokensCss = readFileSync(new URL("../designTokens.css", import.meta.url), "utf8");
function declarations(source: string) {
  return new Set(
    Array.from(source.matchAll(/(?:^|[;{])\s*(--[\w-]+)\s*:/gmu), (match) => match[1]),
  );
}

function references(source: string) {
  return new Set(
    Array.from(source.matchAll(/var\(\s*(--[\w-]+)/gmu), (match) => match[1]),
  );
}

const nightRoot = ':root[data-theme="night-circuit"]';

describe("Night Circuit theme authority", () => {

  it("overrides every shared and design token from the Celestial authorities", () => {
    const required = new Set([...declarations(tokensCss), ...declarations(designTokensCss)]);
    const defined = declarations(nightCss);
    const missing = [...required].filter((token) => !defined.has(token)).sort();

    expect(required.size).toBeGreaterThan(100);
    expect([...required].filter((token) => token.startsWith("--dt-")).length)
      .toBeGreaterThan(30);
    expect(missing).toEqual([]);
  });

  it("resolves every custom-property reference from a declared authority", () => {
    const defined = declarations(nightCss);
    const missing = [...references(nightCss)].filter((token) => !defined.has(token)).sort();

    expect(missing).toEqual([]);
  });

  it("has one root data-theme authority and no scoped class authority in the base tokens", () => {
    expect(nightCss).toContain(`${nightRoot} {`);
    expect(tokensCss.match(/(?:^|\n)\s*\.[\w-]+\s*\{/gu) ?? []).toEqual([]);
  });


  it("keeps the approved instrument-deck typography instead of inheriting Celestial", () => {
    const rootRule = nightCss.match(
      /:root\[data-theme="night-circuit"\]\s*\{([\s\S]*?)\n\}/u,
    )?.[1] ?? "";

    expect(rootRule).toMatch(/--font-display:\s*"Bahnschrift"/u);
    expect(rootRule).toMatch(/--font:\s*"Bahnschrift"/u);
    expect(rootRule).toMatch(/--font-mono:\s*"Cascadia Mono"/u);
    expect(rootRule).not.toContain('"Fraunces"');
    expect(rootRule).not.toContain('"Inter"');
  });



});
