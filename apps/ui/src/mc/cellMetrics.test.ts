import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  measureCellFromTerm,
  measureCellFromDom,
  getCellMetrics,
  _clearCellCacheForTest,
} from "./cellMetrics";

describe("measureCellFromTerm", () => {
  it("extracts from the canonical (term as any)._core._renderService.dimensions.css.cell", () => {
    const term = {
      _core: {
        _renderService: {
          dimensions: {
            css: {
              cell: { width: 8.4, height: 17.2 },
            },
          },
        },
      },
    };
    expect(measureCellFromTerm(term)).toEqual({ width: 8.4, height: 17.2 });
  });

  it("returns null if the path is missing", () => {
    expect(measureCellFromTerm({})).toBeNull();
    expect(measureCellFromTerm(null)).toBeNull();
    expect(measureCellFromTerm(undefined)).toBeNull();
  });

  it("returns null unless BOTH are finite numbers > 0", () => {
    const badW = { _core: { _renderService: { dimensions: { css: { cell: { width: 0, height: 17 } } } } } };
    expect(measureCellFromTerm(badW)).toBeNull();
    const badH = { _core: { _renderService: { dimensions: { css: { cell: { width: 8, height: -1 } } } } } };
    expect(measureCellFromTerm(badH)).toBeNull();
    const nan = { _core: { _renderService: { dimensions: { css: { cell: { width: NaN, height: 17 } } } } } };
    expect(measureCellFromTerm(nan)).toBeNull();
    const nonObj = { _core: { _renderService: { dimensions: { css: { cell: { width: "8", height: 17 } } } } } };
    expect(measureCellFromTerm(nonObj)).toBeNull();
  });

  it("rejects implausibly tiny and huge pre-render cell measurements", () => {
    const tiny = {
      _core: {
        _renderService: {
          dimensions: { css: { cell: { width: 0.1, height: 0.2 } } },
        },
      },
    };
    const huge = {
      _core: {
        _renderService: {
          dimensions: { css: { cell: { width: 500, height: 900 } } },
        },
      },
    };

    expect(measureCellFromTerm(tiny, 13)).toBeNull();
    expect(measureCellFromTerm(huge, 13)).toBeNull();
  });
});

describe("measureCellFromDom", () => {
  let origDoc: any;

  beforeEach(() => {
    origDoc = (globalThis as any).document;
    _clearCellCacheForTest();
  });
  afterEach(() => {
    (globalThis as any).document = origDoc;
  });

  it("measures a long W run and divides to one-cell dimensions", () => {
    let measuredRunLength = 0;
    const doc: any = {
      createElement: (_tag: string) => {
        const el: any = {
          textContent: "",
          style: {},
          getBoundingClientRect: () => {
            measuredRunLength = el.textContent.length;
            return {
              width: measuredRunLength * 8.6,
              height: 17.1,
            };
          },
          parentNode: null,
        };
        return el;
      },
    };
    (globalThis as any).document = doc;

    const host: any = {
      appendChild: vi.fn((el: any) => {
        el.parentNode = host;
      }),
      removeChild: vi.fn((el: any) => {
        el.parentNode = null;
      }),
    };

    const res = measureCellFromDom(host as HTMLElement, "IBM Plex Mono", 13);
    expect(res).toEqual({ width: 8.6, height: 17.1 });
    expect(measuredRunLength).toBeGreaterThan(1);
    expect(host.appendChild).toHaveBeenCalledTimes(1);
    expect(host.removeChild).toHaveBeenCalledTimes(1);
  });

  it("measures in the laid-out document body when the terminal host is zero-width", () => {
    const body: any = {
      appendChild: vi.fn((el: any) => {
        el.parentNode = body;
      }),
      removeChild: vi.fn((el: any) => {
        el.parentNode = null;
      }),
    };
    const doc: any = {
      body,
      createElement: () => {
        const el: any = {
          textContent: "",
          style: {},
          getBoundingClientRect: () => ({
            width: el.textContent.length * 8.4,
            height: 17,
          }),
          parentNode: null,
        };
        return el;
      },
    };
    (globalThis as any).document = doc;
    const host: any = {
      appendChild: vi.fn(),
      removeChild: vi.fn(),
      getBoundingClientRect: () => ({ width: 0, height: 0 }),
    };

    expect(measureCellFromDom(host as HTMLElement, "monospace", 13)).toEqual({
      width: 8.4,
      height: 17,
    });
    expect(body.appendChild).toHaveBeenCalledTimes(1);
    expect(body.removeChild).toHaveBeenCalledTimes(1);
    expect(host.appendChild).not.toHaveBeenCalled();
  });

  it("returns null if measured dims are not both >0", () => {
    const doc: any = {
      createElement: () => ({
        textContent: "",
        style: {},
        getBoundingClientRect: () => ({ width: 0, height: 17 }),
        parentNode: null,
      }),
    };
    (globalThis as any).document = doc;

    const host: any = { appendChild: vi.fn(), removeChild: vi.fn() };
    expect(measureCellFromDom(host as HTMLElement, "monospace", 13)).toBeNull();
  });

  it("removes the span in a finally even if getBoundingClientRect throws", () => {
    const doc: any = {
      createElement: () => ({
        textContent: "",
        style: {},
        getBoundingClientRect: () => {
          throw new Error("boom");
        },
        parentNode: null,
      }),
    };
    (globalThis as any).document = doc;

    const host: any = {
      appendChild: vi.fn((el: any) => {
        el.parentNode = host;
      }),
      removeChild: vi.fn((el: any) => {
        el.parentNode = null;
      }),
    };
    const res = measureCellFromDom(host as HTMLElement, "monospace", 13);
    expect(res).toBeNull();
    expect(host.removeChild).toHaveBeenCalledTimes(1);
  });

  it("runs the DOM probe at most once per font configuration", () => {
    _clearCellCacheForTest();
    const doc: any = {
      createElement: () => {
        const el: any = {
          textContent: "",
          style: {},
          getBoundingClientRect: () => ({
            width: el.textContent.length * 8.6,
            height: 17.1,
          }),
          parentNode: null,
        };
        return el;
      },
    };
    (globalThis as any).document = doc;

    const host: any = {
      appendChild: vi.fn((el: any) => {
        el.parentNode = host;
      }),
      removeChild: vi.fn((el: any) => {
        el.parentNode = null;
      }),
    };

    const a = measureCellFromDom(host as HTMLElement, "IBM Plex Mono", 13);
    const b = measureCellFromDom(host as HTMLElement, "IBM Plex Mono", 13);
    const c = measureCellFromDom(host as HTMLElement, "IBM Plex Mono", 13);
    expect(a).toEqual({ width: 8.6, height: 17.1 });
    expect(b).toEqual(a);
    expect(c).toEqual(a);
    expect(host.appendChild).toHaveBeenCalledTimes(1);
  });
});

describe("getCellMetrics", () => {
  let origDoc: any;
  beforeEach(() => {
    origDoc = (globalThis as any).document;
    _clearCellCacheForTest();
  });
  afterEach(() => {
    (globalThis as any).document = origDoc;
  });

  it("prefers tier-1 when available and >0", () => {
    const term = {
      _core: { _renderService: { dimensions: { css: { cell: { width: 9, height: 18 } } } } },
    };
    const host: any = {};
    const res = getCellMetrics(term, host as HTMLElement, "monospace", 13);
    expect(res).toEqual({ width: 9, height: 18 });
  });

  it("falls back to tier-2 when tier-1 gives zeros or null", () => {
    // tier1 zero cell
    const term = {
      _core: { _renderService: { dimensions: { css: { cell: { width: 0, height: 0 } } } } },
    };

    const doc: any = {
      createElement: () => {
        const el: any = {
          textContent: "",
          style: {},
          getBoundingClientRect: () => ({
            width: el.textContent.length * 8.5,
            height: 17,
          }),
          parentNode: null,
        };
        return el;
      },
    };
    (globalThis as any).document = doc;

    const host: any = {
      appendChild: vi.fn((el: any) => (el.parentNode = host)),
      removeChild: vi.fn(),
    };
    const res = getCellMetrics(term, host as HTMLElement, "IBM Plex Mono", 13);
    expect(res).toEqual({ width: 8.5, height: 17 });
  });

  it("falls back to tier-2 when tier-1 reports a nonsense pre-render size", () => {
    const term = {
      _core: {
        _renderService: {
          dimensions: { css: { cell: { width: 0.2, height: 0.3 } } },
        },
      },
    };
    const doc: any = {
      createElement: () => {
        const el: any = {
          textContent: "",
          style: {},
          getBoundingClientRect: () => ({
            width: el.textContent.length * 8.5,
            height: 17,
          }),
          parentNode: null,
        };
        return el;
      },
    };
    (globalThis as any).document = doc;
    const host: any = {
      appendChild: vi.fn((el: any) => (el.parentNode = host)),
      removeChild: vi.fn(),
    };

    expect(getCellMetrics(term, host as HTMLElement, "IBM Plex Mono", 13)).toEqual({
      width: 8.5,
      height: 17,
    });
  });

  it("returns last successful cache when both tier1 and tier2 fail", () => {
    // first seed a good via tier1
    const goodTerm = { _core: { _renderService: { dimensions: { css: { cell: { width: 7.2, height: 15.1 } } } } } };
    getCellMetrics(goodTerm, {} as any, "x", 12);

    // now a term with bad tier1 + a host/doc that makes tier2 return null/0
    const badTerm = { _core: { _renderService: { dimensions: { css: { cell: { width: 0, height: 17 } } } } } };
    const doc: any = {
      createElement: () => ({
        textContent: "",
        style: {},
        getBoundingClientRect: () => ({ width: 0, height: 0 }),
        parentNode: null,
      }),
    };
    (globalThis as any).document = doc;
    const host: any = { appendChild: vi.fn(), removeChild: vi.fn() };

    const res = getCellMetrics(badTerm, host as HTMLElement, "x", 12);
    expect(res).toEqual({ width: 7.2, height: 15.1 });
  });

  it("returns null when nothing has ever succeeded", () => {
    const badTerm = {};
    const doc: any = { createElement: () => ({ style: {}, getBoundingClientRect: () => ({ width: 0, height: 0 }) }) };
    (globalThis as any).document = doc;
    const host: any = { appendChild: vi.fn() };
    const res = getCellMetrics(badTerm, host as any, "", 0);
    expect(res).toBeNull();
  });

  it("never returns zeros from the public getCellMetrics", () => {
    const term = {};
    const host: any = { appendChild: vi.fn() };
    (globalThis as any).document = { createElement: () => ({ style: {}, getBoundingClientRect: () => ({ width: 0, height: 0 }) }) };
    const res = getCellMetrics(term, host as HTMLElement, "x", 10);
    expect(res).toBeNull();
  });

  it("isolates cache keys so two different font keys don't cross-contaminate", () => {
    // A successful measure under key A
    const goodTermA = { _core: { _renderService: { dimensions: { css: { cell: { width: 10, height: 20 } } } } } };
    const resA1 = getCellMetrics(goodTermA, {} as any, "FontA", 14);
    expect(resA1).toEqual({ width: 10, height: 20 });

    // A double-failure under key B returns null (not A's cell)
    const badTerm = {};
    const doc: any = { createElement: () => ({ style: {}, getBoundingClientRect: () => ({ width: 0, height: 0 }) }) };
    (globalThis as any).document = doc;
    const host: any = { appendChild: vi.fn() };
    const resB = getCellMetrics(badTerm, host as any, "FontB", 14);
    expect(resB).toBeNull();

    // A double-failure under key A returns A's own cached cell
    const resA2 = getCellMetrics(badTerm, host as any, "FontA", 14);
    expect(resA2).toEqual({ width: 10, height: 20 });
  });
});
