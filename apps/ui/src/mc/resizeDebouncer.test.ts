import { describe, it, expect, vi, beforeEach } from "vitest";
import { createResizeDebouncer, type ApplyResize } from "./resizeDebouncer";

describe("createResizeDebouncer", () => {
  let apply: ApplyResize;
  let applyMock: ReturnType<typeof vi.fn>;
  let setTimeoutMock: ReturnType<typeof vi.fn>;
  let clearTimeoutMock: ReturnType<typeof vi.fn>;
  let setTimeoutFn: (fn: () => void, ms: number) => unknown;
  let clearTimeoutFn: (id: unknown) => void;
  let timerId: any;

  beforeEach(() => {
    applyMock = vi.fn();
    apply = applyMock as unknown as ApplyResize;
    timerId = 42;
    setTimeoutMock = vi.fn((_fn: () => void, _ms: number) => {
      // capture but do not auto fire; tests call the stored fn
      return timerId;
    });
    setTimeoutFn = setTimeoutMock as unknown as (fn: () => void, ms: number) => unknown;
    clearTimeoutMock = vi.fn();
    clearTimeoutFn = clearTimeoutMock as unknown as (id: unknown) => void;
  });

  function make(opts?: { colsDelayMs?: number }) {
    return createResizeDebouncer(apply, {
      colsDelayMs: opts?.colsDelayMs ?? 100,
      setTimeoutFn,
      clearTimeoutFn,
    });
  }

  it("rows-only change applies immediately", () => {
    const deb = make();
    deb.request(80, 24, true);
    // first sets last applied
    expect(apply).toHaveBeenCalledWith(80, 24);

    applyMock.mockClear();
    deb.request(80, 30, true); // only rows
    expect(apply).toHaveBeenCalledWith(80, 30);
    expect(setTimeoutFn).not.toHaveBeenCalled(); // no timer for rows
  });

  it("cols change applies once after the delay with the LATEST value", () => {
    const deb = make({ colsDelayMs: 100 });
    deb.request(80, 24, true);
    applyMock.mockClear();

    // request col change -> schedules
    deb.request(100, 24, true);
    expect(apply).not.toHaveBeenCalled();
    expect(setTimeoutMock).toHaveBeenCalledTimes(1);
    expect(setTimeoutMock).toHaveBeenCalledWith(expect.any(Function), 100);

    // another cols request replaces value, does not add new timer
    deb.request(110, 30, true);
    expect(setTimeoutMock).toHaveBeenCalledTimes(1); // still one

    // simulate the timer firing (the stored callback)
    const scheduled = setTimeoutMock.mock.calls[0][0] as () => void;
    scheduled();

    // last value wins
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledWith(110, 30);
  });

  it("identical request (same as last APPLIED) is no-op and cancels any pending", () => {
    const deb = make();
    deb.request(80, 24, true);
    applyMock.mockClear();
    setTimeoutMock.mockClear();

    // same again
    deb.request(80, 24, true);
    expect(apply).not.toHaveBeenCalled();
    expect(clearTimeoutMock).toHaveBeenCalled(); // if there was one, but here no pending, impl may no-op clear

    // now with pending: request cols, then same-as-applied should cancel
    deb.request(90, 24, true); // pending
    applyMock.mockClear();
    deb.request(80, 24, true); // back to applied
    expect(apply).not.toHaveBeenCalled();
    expect(clearTimeoutMock).toHaveBeenCalled();
  });

  it("visible=false parks (latest-wins) and applies nothing", () => {
    const deb = make();
    deb.request(80, 24, true);
    applyMock.mockClear();

    deb.request(120, 40, false);
    expect(apply).not.toHaveBeenCalled();

    // another hidden replaces parked
    deb.request(130, 42, false);
    expect(apply).not.toHaveBeenCalled();
  });

  it("flush applies the parked/pending latest exactly once (even for hidden)", () => {
    const deb = make();
    deb.request(80, 24, true);
    applyMock.mockClear();

    deb.request(140, 50, false);
    expect(apply).not.toHaveBeenCalled();

    deb.flush();
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledWith(140, 50);

    // flush again does not re-apply same? but contract: flush always delivers newest if parked
    // after flush the parked is delivered; calling flush again with no new is no-op or re? per "the parked/pending"
    applyMock.mockClear();
    deb.flush();
    // after delivery, lastApplied is now 140x50, no pending -> no apply
    expect(apply).not.toHaveBeenCalled();
  });

  it("flush on cols-delayed also applies latest", () => {
    const deb = make();
    deb.request(80, 24, true);
    applyMock.mockClear();
    deb.request(150, 24, true);
    expect(apply).not.toHaveBeenCalled();

    deb.flush();
    expect(apply).toHaveBeenCalledWith(150, 24);
  });

  it("dispose cancels timers; further calls no-op", () => {
    const deb = make();
    deb.request(80, 24, true);
    deb.request(200, 50, true);
    deb.dispose();
    expect(clearTimeoutMock).toHaveBeenCalled();

    applyMock.mockClear();
    deb.request(210, 51, true);
    deb.flush();
    expect(apply).not.toHaveBeenCalled();
  });

  it("change-detection compares against the last APPLIED value (not last requested)", () => {
    const deb = make();
    deb.request(80, 24, true);
    applyMock.mockClear();

    // request hidden change
    deb.request(90, 30, false);
    // now visible same as applied -> no-op (even though parked different)
    deb.request(80, 24, true);
    expect(apply).not.toHaveBeenCalled();
  });

  it("invalidate makes a previously applied size sendable again", () => {
    const deb = make();
    deb.request(80, 24, true);
    applyMock.mockClear();

    deb.invalidate();
    deb.request(80, 24, true);

    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledWith(80, 24);
  });

  it("forceApply sends even when equal to lastApplied", () => {
    const deb = make();
    deb.request(80, 24, true);
    applyMock.mockClear();

    deb.forceApply(80, 24);

    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledWith(80, 24);
  });

  it("failed apply can invalidate so the next identical request retries", () => {
    let deb: ReturnType<typeof make>;
    applyMock.mockImplementation(() => {
      deb.invalidate();
    });
    deb = make();

    deb.request(80, 24, true);
    applyMock.mockClear();
    deb.request(80, 24, true);

    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledWith(80, 24);
  });
});
