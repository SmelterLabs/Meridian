import { describe, expect, it, vi } from "vitest";
import { renderToString } from "react-dom/server";
import {
  STALE_BUNDLE_MESSAGE,
  bundleFileName,
  defaultStaleBundleCheck,
  detectStaleBundle,
  isStaleBundle,
  parseServedScriptHrefs,
  runningAppScriptHref,
  servedAppScriptHref,
} from "./staleBundle";
import { StaleBundleBannerView } from "./StaleBundleBanner";

describe("stale bundle detection", () => {
  const OLD_HTML =
    '<!doctype html><html><body><script type="module" src="/assets/index-OLDHASH.js"></script></body></html>';
  const NEW_HTML =
    '<!doctype html><html><body><script type="module" src="/assets/index-NEWHASH.js"></script></body></html>';

  it("parses the hashed app script out of a production index", () => {
    expect(parseServedScriptHrefs(NEW_HTML)).toEqual(["/assets/index-NEWHASH.js"]);
    expect(servedAppScriptHref(NEW_HTML)).toBe("/assets/index-NEWHASH.js");
    expect(servedAppScriptHref('<script src="/src/main.tsx"></script>')).toBe(
      "/src/main.tsx",
    );
    expect(bundleFileName("/assets/index-NEWHASH.js?v=1")).toBe("index-newhash.js");
  });

  it("running vs served: same file is current, a new hash is stale", () => {
    expect(
      isStaleBundle("/assets/index-OLDHASH.js", "/assets/index-OLDHASH.js"),
    ).toBe(false);
    expect(
      isStaleBundle(
        "http://127.0.0.1:8740/assets/index-OLDHASH.js",
        "/assets/index-NEWHASH.js",
      ),
    ).toBe(true);
    expect(isStaleBundle("/src/main.tsx", "/src/main.tsx")).toBe(false);
    expect(isStaleBundle(null, "/assets/index-NEWHASH.js")).toBe(false);
  });

  it("runningAppScriptHref prefers the hashed index entry", () => {
    expect(
      runningAppScriptHref([
        { src: "http://127.0.0.1:8740/assets/vendor-aaa.js" },
        { src: "http://127.0.0.1:8740/assets/index-OLDHASH.js" },
      ]),
    ).toBe("http://127.0.0.1:8740/assets/index-OLDHASH.js");
  });

  it("detectStaleBundle is true when the served index names a different bundle", async () => {
    await expect(
      detectStaleBundle({
        runningHref: "/assets/index-OLDHASH.js",
        fetchHtml: async () => NEW_HTML,
      }),
    ).resolves.toBe(true);
    await expect(
      detectStaleBundle({
        runningHref: "/assets/index-OLDHASH.js",
        fetchHtml: async () => OLD_HTML,
      }),
    ).resolves.toBe(false);
    await expect(
      detectStaleBundle({
        runningHref: "/assets/index-OLDHASH.js",
        fetchHtml: async () => {
          throw new Error("offline");
        },
      }),
    ).resolves.toBe(false);
  });
  it("checks index.html under the current `/chat/` mount", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      text: async () => OLD_HTML,
    });
    const check = defaultStaleBundleCheck(
      fetchMock as unknown as typeof fetch,
      "https://meridian.tailnet.ts.net/chat/",
      [
        {
          src: "https://meridian.tailnet.ts.net/chat/assets/index-OLDHASH.js",
        },
      ],
    );

    await expect(check()).resolves.toBe(false);
    expect(fetchMock.mock.calls[0]?.[0]).toMatch(
      /^https:\/\/meridian\.tailnet\.ts\.net\/chat\/index\.html\?t=\d+$/,
    );
  });
});

describe("StaleBundleBanner", () => {
  it("renders nothing while the running bundle still matches", () => {
    const html = renderToString(StaleBundleBannerView({ stale: false }));
    expect(html).toBe("");
  });

  it("announces a stale bundle and offers Reload instead of silently keeping old wiring", () => {
    const reload = vi.fn();
    const html = renderToString(
      StaleBundleBannerView({ stale: true, onReload: reload }),
    );
    expect(html).toContain("stale-bundle-banner");
    expect(html).toContain(STALE_BUNDLE_MESSAGE);
    expect(html).toContain("stale-bundle-reload");
    expect(html).toContain("Reload");
  });
});
