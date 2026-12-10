import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("Meridian install identity", () => {
  it("has a relative HTML entry for both `/` and `/chat/` mounts", () => {
    const html = readFileSync(join(root, "index.html"), "utf8");
    expect(html).toContain('<link rel="manifest" href="./manifest.json" />');
    expect(html).toContain("<title>Meridian</title>");
    expect(html).toContain('src="./src/main.tsx"');
    expect(html).toContain('href="./meridian-192.png?v=20260924"');
  });

  it("serves the Stage from the root, not a /builder/ subpath", () => {
    const html = readFileSync(join(root, "index.html"), "utf8");
    expect(html).not.toContain("/builder/");
  });

  it("uses a root-scoped Meridian manifest identity", () => {
    const m = JSON.parse(readFileSync(join(root, "public", "manifest.json"), "utf8"));
    expect(m).toMatchObject({
      id: "./",
      name: "Meridian",
      short_name: "Meridian",
      start_url: "./",
      scope: "./",
      display: "standalone",
    });
    expect(m.icons.map((i) => i.src)).toEqual([
      "./meridian-192.png?v=20260924",
      "./meridian-512.png?v=20260924",
    ]);
    for (const mount of ["/", "/chat/"]) {
      const manifestUrl = new URL(`${mount}manifest.json`, "https://meridian.test");
      expect(new URL(m.id, manifestUrl).pathname).toBe(mount);
      expect(new URL(m.start_url, manifestUrl).pathname).toBe(mount);
      expect(new URL(m.scope, manifestUrl).pathname).toBe(mount);
      for (const icon of m.icons) {
        expect(new URL(icon.src, manifestUrl).pathname.startsWith(mount)).toBe(true);
      }
    }
  });

  it("is a single-page build (no builder sub-entry)", () => {
    const cfg = readFileSync(join(root, "vite.config.ts"), "utf8");
    expect(cfg).not.toMatch(/builder\/index\.html/);
  });
});
