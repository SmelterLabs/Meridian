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

  it("declares itself a standalone app to iOS and Android", () => {
    const html = readFileSync(join(root, "index.html"), "utf8");
    expect(html).toContain('<meta name="mobile-web-app-capable" content="yes" />');
    expect(html).toContain('<meta name="apple-mobile-web-app-capable" content="yes" />');
    expect(html).toContain('<meta name="apple-mobile-web-app-status-bar-style" content="default" />');
    expect(html).toContain('<meta name="apple-mobile-web-app-title" content="Meridian" />');
    // The layout pads only the composer for a safe area, so the page must not be drawn under a notch.
    expect(html).not.toContain("viewport-fit=cover");
  });

  it("ships a service worker beside the manifest, at the app root", () => {
    expect(readFileSync(join(root, "public", "sw.js"), "utf8")).toContain('addEventListener("fetch"');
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
      // Unlocked: a tablet held upright, or a phone, must not be forced sideways.
      orientation: "any",
    });
    // One purpose per entry, and a maskable icon at each size, so a launcher never crops the "any" icon.
    expect(m.icons.map((i) => [i.src, i.sizes, i.purpose])).toEqual([
      ["./meridian-192.png?v=20260924", "192x192", "any"],
      ["./meridian-192.png?v=20260924", "192x192", "maskable"],
      ["./meridian-512.png?v=20260924", "512x512", "any"],
      ["./meridian-512.png?v=20260924", "512x512", "maskable"],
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
