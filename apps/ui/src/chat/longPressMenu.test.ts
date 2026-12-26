import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PHONE_QUERY } from "../smallScreen";
import { installLongPressMenu, LONG_PRESS_MS } from "./longPressMenu";

/** The list the listeners are put on: it keeps them by event name and calls them when asked. */
function makeRoot() {
  const listeners = new Map<string, Set<(event: any) => void>>();
  return {
    addEventListener: (type: string, fn: (event: any) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: (event: any) => void) => listeners.get(type)?.delete(fn),
    fire: (type: string, event: any = {}) => {
      for (const fn of listeners.get(type) ?? []) fn(event);
      return event;
    },
    count: () => [...listeners.values()].reduce((sum, set) => sum + set.size, 0),
  };
}

/** What a finger rests on: it records the events sent to it. */
function makeTarget(field = false) {
  const sent: any[] = [];
  return { sent, dispatchEvent: (event: any) => sent.push(event), closest: (selector: string) => (field && selector.includes("input") ? {} : null) };
}

const touch = (target: unknown, x = 100, y = 200) => ({ target, touches: [{ clientX: x, clientY: y }] });

describe("a held finger in place of a right-click", () => {
  let phone = true;
  beforeEach(() => {
    phone = true;
    vi.useFakeTimers();
    vi.stubGlobal("window", { matchMedia: (query: string) => ({ matches: phone && query === PHONE_QUERY }) });
    vi.stubGlobal("MouseEvent", class {
      constructor(public type: string, public init: Record<string, unknown>) {}
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("sends contextmenu at the finger, to what is under it, once it has rested long enough", () => {
    const root = makeRoot();
    const row = makeTarget();
    installLongPressMenu(root as unknown as HTMLElement);
    root.fire("touchstart", touch(row, 120, 340));
    vi.advanceTimersByTime(LONG_PRESS_MS - 1);
    expect(row.sent).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(row.sent).toHaveLength(1);
    expect(row.sent[0].type).toBe("contextmenu");
    expect(row.sent[0].init).toMatchObject({ bubbles: true, cancelable: true, clientX: 120, clientY: 340 });
  });

  it("does not also press the row: the lift and the click that follows are swallowed, once", () => {
    const root = makeRoot();
    const row = makeTarget();
    installLongPressMenu(root as unknown as HTMLElement);
    root.fire("touchstart", touch(row));
    vi.advanceTimersByTime(LONG_PRESS_MS);
    const lift = root.fire("touchend", { cancelable: true, preventDefault: vi.fn() });
    expect(lift.preventDefault).toHaveBeenCalledTimes(1);
    const click = root.fire("click", { preventDefault: vi.fn(), stopPropagation: vi.fn() });
    expect(click.stopPropagation).toHaveBeenCalledTimes(1);
    // The next tap is an ordinary tap again.
    const next = root.fire("click", { preventDefault: vi.fn(), stopPropagation: vi.fn() });
    expect(next.stopPropagation).not.toHaveBeenCalled();
  });

  it("is a tap or a scroll, not a long press, when the finger lifts early or travels", () => {
    const root = makeRoot();
    const row = makeTarget();
    installLongPressMenu(root as unknown as HTMLElement);
    root.fire("touchstart", touch(row));
    vi.advanceTimersByTime(200);
    const lift = root.fire("touchend", { cancelable: true, preventDefault: vi.fn() });
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(row.sent).toHaveLength(0);
    expect(lift.preventDefault).not.toHaveBeenCalled();

    root.fire("touchstart", touch(row, 100, 200));
    root.fire("touchmove", touch(row, 100, 204));
    root.fire("touchmove", touch(row, 100, 230));
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(row.sent).toHaveLength(0);
  });

  it("stands down when the browser sends its own event first, and leaves text fields and two fingers alone", () => {
    const root = makeRoot();
    const row = makeTarget();
    installLongPressMenu(root as unknown as HTMLElement);
    root.fire("touchstart", touch(row));
    vi.advanceTimersByTime(400);
    root.fire("contextmenu");
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(row.sent).toHaveLength(0);

    const field = makeTarget(true);
    root.fire("touchstart", touch(field));
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(field.sent).toHaveLength(0);

    root.fire("touchstart", { target: row, touches: [{ clientX: 1, clientY: 1 }, { clientX: 9, clientY: 9 }] });
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(row.sent).toHaveLength(0);
  });

  it("does nothing on a wider touch screen, and takes its listeners off again", () => {
    const root = makeRoot();
    const row = makeTarget();
    const remove = installLongPressMenu(root as unknown as HTMLElement);
    phone = false;
    root.fire("touchstart", touch(row));
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(row.sent).toHaveLength(0);
    expect(root.count()).toBe(6);
    remove();
    expect(root.count()).toBe(0);
  });
});
