import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isDocumentVisible, onPageResume, onVisibilityChange, type PageResume } from "./visibility";

describe("visibility", () => {
  let visibilityState: DocumentVisibilityState;

  beforeEach(() => {
    visibilityState = "visible";
    vi.stubGlobal("document", {
      get visibilityState() {
        return visibilityState;
      },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("isDocumentVisible reflects document.visibilityState", () => {
    visibilityState = "visible";
    expect(isDocumentVisible()).toBe(true);
    visibilityState = "hidden";
    expect(isDocumentVisible()).toBe(false);
  });

  it("onVisibilityChange registers and unregisters visibilitychange", () => {
    const cb = vi.fn();
    const unsub = onVisibilityChange(cb);
    expect(document.addEventListener).toHaveBeenCalledWith("visibilitychange", expect.any(Function));
    unsub();
    expect(document.removeEventListener).toHaveBeenCalledWith(
      "visibilitychange",
      expect.any(Function),
    );
  });
});

describe("page resume", () => {
  let visibilityState: DocumentVisibilityState;
  let page: EventTarget;
  let win: EventTarget;
  const seen: PageResume[] = [];
  const hide = () => { visibilityState = "hidden"; page.dispatchEvent(new Event("visibilitychange")); };
  const show = () => { visibilityState = "visible"; page.dispatchEvent(new Event("visibilitychange")); };

  beforeEach(() => {
    visibilityState = "visible";
    seen.length = 0;
    page = Object.defineProperty(new EventTarget(), "visibilityState", { get: () => visibilityState });
    win = new EventTarget();
    vi.stubGlobal("document", page);
    vi.stubGlobal("window", win);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("fires when the page is seen again, shown again, or back online", () => {
    const stop = onPageResume((resume) => seen.push(resume));
    hide();
    expect(seen).toEqual([]);
    show();
    expect(seen).toEqual([{ persisted: false, wasHidden: true }]);

    // A back/forward-cache restore says so; the page's own first `pageshow` does not.
    win.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    win.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: false }));
    win.dispatchEvent(new Event("online"));
    expect(seen.slice(1)).toEqual([
      { persisted: true, wasHidden: false },
      { persisted: false, wasHidden: false },
      { persisted: false, wasHidden: false, online: true },
    ]);

    stop();
    hide();
    show();
    win.dispatchEvent(new Event("online"));
    expect(seen).toHaveLength(4);
  });

  it("never fires behind a hidden page, and reports the hiding once the page is seen", () => {
    onPageResume((resume) => seen.push(resume));
    hide();
    win.dispatchEvent(new Event("online"));
    win.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    expect(seen).toEqual([]);
    show();
    show();
    expect(seen).toEqual([{ persisted: false, wasHidden: true }, { persisted: false, wasHidden: false }]);
  });

  it("is inert where there is no page", () => {
    vi.stubGlobal("document", undefined);
    expect(() => onPageResume(() => {})()).not.toThrow();
  });
});
