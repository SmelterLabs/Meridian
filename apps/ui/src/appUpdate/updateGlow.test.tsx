import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TestNode, findOptional, installTestDom } from "../chat/testDom";
import { normalizeAppUpdateStatus, type AppUpdateStatus } from "../transport/appUpdate";
import { AppUpdateController } from "./controller";
import { AppUpdateTitlebarButton } from "./AppUpdatePanel";
import { announceUpdate, resetUpdateGlowForTests, updateIdentity, UPDATE_GLOW_KEY } from "./updateGlow";

/* The glow that draws the eye to "Update available": once per update, never with reduced motion. */

function offer(overrides: Partial<AppUpdateStatus> = {}): AppUpdateStatus {
  return {
    ...normalizeAppUpdateStatus({} as AppUpdateStatus), channel: "main", mainSha: "aaaa1111", targetSha: "aaaa1111", commitsBehindMain: 1,
    updateAvailable: true, checkedAt: "2026-01-01T00:00:00.000Z", ...overrides,
  };
}

let storage: Map<string, string>;
let container: TestNode;
let root: Root | null = null;
let controller: AppUpdateController;
let served: AppUpdateStatus;
let reduced: boolean;
let hidden: boolean;

const pill = () => findOptional(container, (node) => node.getAttribute("data-testid") === "meridian-app-update-pill");
const glowing = () => {
  const button = pill();
  if (!button) throw new Error("The update button is not shown.");
  return (button.getAttribute("class") ?? "").split(" ").includes("is-new");
};

/** Opens the page: a new document that keeps what the browser stored and nothing else. */
async function openPage() {
  if (root) act(() => root!.unmount());
  resetUpdateGlowForTests();
  const dom = installTestDom(storage);
  container = dom.container;
  Object.defineProperty(dom.doc, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
  const plain = window.matchMedia;
  window.matchMedia = ((query: string) => (query.includes("prefers-reduced-motion")
    ? { matches: reduced, addEventListener() {}, removeEventListener() {} } : plain(query))) as typeof window.matchMedia;
  const move = async () => ({ ok: true as const, beforeSha: "a", afterSha: "b", layers: [], status: served });
  const status = async () => served;
  controller = new AppUpdateController({ getStatus: status, check: status, setChannel: status, apply: move, switchBack: move });
  vi.spyOn(controller, "startPolling").mockImplementation(() => {});
  root = createRoot(container as unknown as Element);
  await act(async () => { root!.render(<AppUpdateTitlebarButton controller={controller} />); });
  await refresh();
}

/** What the five-minute check does: the Bridge's answer replaces the status. */
async function refresh(next: AppUpdateStatus = { ...served }) {
  served = next;
  await act(async () => { await controller.check(true); });
}

async function glowEnds() {
  await act(async () => { pill()!.dispatchEvent(new Event("animationend", { bubbles: true })); });
}

beforeEach(() => {
  storage = new Map();
  served = offer();
  reduced = false;
  hidden = false;
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("the update button's glow", () => {
  it("runs once for an update: not on the next check, and not on the next page load", async () => {
    await openPage();
    expect(glowing()).toBe(true);
    await glowEnds();
    expect(glowing()).toBe(false);
    await refresh();
    expect(glowing()).toBe(false);
    await openPage();
    expect(glowing()).toBe(false);
  });

  it("runs again for a newer update, once", async () => {
    await openPage();
    await glowEnds();
    await refresh(offer({ mainSha: "bbbb2222", targetSha: "bbbb2222", commitsBehindMain: 2 }));
    expect(glowing()).toBe(true);
    await glowEnds();
    await openPage();
    expect(glowing()).toBe(false);
  });

  it("does not repeat an update known on the other channel when the channel is switched back", async () => {
    await openPage();
    await glowEnds();
    await refresh(offer({ channel: "stable", latestStableTag: "v9.0.0" }));
    expect(glowing()).toBe(true);
    await glowEnds();
    await refresh(offer());
    expect(glowing()).toBe(false);
  });

  it("does not replay an older update in a page left open since, nor forget the newer one", async () => {
    await openPage();
    await glowEnds();
    // Another page of the same browser hears of the next update while this one still holds the last.
    const next = offer({ mainSha: "bbbb2222", targetSha: "bbbb2222", commitsBehindMain: 2, checkedAt: "2026-01-01T01:00:00.000Z" });
    resetUpdateGlowForTests();
    expect(announceUpdate("main", updateIdentity(next), next.checkedAt)).toBe(true);
    resetUpdateGlowForTests();
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(glowing()).toBe(false);
    // The newer one is still known, here and after a reload.
    await refresh(next);
    expect(glowing()).toBe(false);
    await openPage();
    expect(glowing()).toBe(false);
  });

  it("does not announce an update that was already replaced when its page was first looked at", async () => {
    hidden = true;
    await openPage();
    const next = offer({ mainSha: "bbbb2222", targetSha: "bbbb2222", checkedAt: "2026-01-01T01:00:00.000Z" });
    expect(announceUpdate("main", updateIdentity(next), next.checkedAt)).toBe(true);
    hidden = false;
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(glowing()).toBe(false);
  });

  it("knows an update announced before the time of the check was kept", async () => {
    storage.set(`${UPDATE_GLOW_KEY}.main`, "aaaa1111");
    await openPage();
    expect(glowing()).toBe(false);
  });

  it("does not run with reduced motion, and does not replay the update when motion is allowed again", async () => {
    reduced = true;
    await openPage();
    expect(glowing()).toBe(false);
    reduced = false;
    await openPage();
    expect(glowing()).toBe(false);
  });

  it("waits for a hidden page to be looked at", async () => {
    hidden = true;
    await openPage();
    expect(glowing()).toBe(false);
    hidden = false;
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(glowing()).toBe(true);
  });

  it("runs once per page where the browser refuses storage", async () => {
    await openPage();
    await glowEnds();
    storage.clear();
    const refuse = () => { throw new Error("denied"); };
    vi.stubGlobal("localStorage", { getItem: refuse, setItem: refuse });
    await refresh(offer({ mainSha: "cccc3333", targetSha: "cccc3333" }));
    expect(glowing()).toBe(true);
    await glowEnds();
    await refresh();
    expect(glowing()).toBe(false);
  });

  it("remembers nothing and shows nothing while there is no update", async () => {
    served = offer({ updateAvailable: false });
    await openPage();
    expect(pill()).toBeUndefined();
    expect([...storage.keys()].filter((key) => key.startsWith(UPDATE_GLOW_KEY))).toEqual([]);
  });
});
