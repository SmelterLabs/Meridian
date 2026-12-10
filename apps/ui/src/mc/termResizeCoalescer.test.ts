import { describe, it, expect, vi, beforeEach } from "vitest";
import { createTermResizeCoalescer } from "./termResizeCoalescer";

describe("createTermResizeCoalescer", () => {
  let resizeMock: ReturnType<typeof vi.fn<(cols: number, rows: number) => void>>;
  let rafCbs: FrameRequestCallback[];
  let rafId: number;

  beforeEach(() => {
    resizeMock = vi.fn<(cols: number, rows: number) => void>();
    rafCbs = [];
    rafId = 0;
  });

  function make() {
    return createTermResizeCoalescer(resizeMock, {
      raf: (cb) => {
        rafId += 1;
        rafCbs.push(cb);
        return rafId;
      },
      cancelRaf: () => {},
    });
  }

  it("N request() calls in one frame produce at most one resize with the final geometry", () => {
    const c = make();
    c.request(80, 24);
    c.request(100, 30);
    c.request(120, 40);
    expect(resizeMock).not.toHaveBeenCalled();
    expect(rafCbs).toHaveLength(1);

    rafCbs[0](0);
    expect(resizeMock).toHaveBeenCalledTimes(1);
    expect(resizeMock).toHaveBeenCalledWith(120, 40);
  });

  it("repeated same-geometry requests do not call resize again", () => {
    const c = make();
    c.request(80, 24);
    rafCbs[0](0);
    expect(resizeMock).toHaveBeenCalledTimes(1);

    resizeMock.mockClear();
    rafCbs.length = 0;
    c.request(80, 24);
    c.request(80, 24);
    expect(rafCbs).toHaveLength(0);
    expect(resizeMock).not.toHaveBeenCalled();
  });

  it("flush applies the pending geometry immediately", () => {
    const c = make();
    c.request(90, 28);
    c.flush();
    expect(resizeMock).toHaveBeenCalledWith(90, 28);
  });
});
