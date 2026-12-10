import type { CellSize } from "./gridGeometry";
export type { CellSize };

const DOM_SAMPLE = "W".repeat(32);

/** Probe results keyed by fontFamily|fontSize — DOM measure runs at most once per config. */
const domProbeCache = new Map<string, CellSize>();

function isPositiveFinite(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n) && n > 0;
}

function isPlausibleCell(
  width: unknown,
  height: unknown,
  fontSizePx: number,
): width is number {
  if (!isPositiveFinite(width) || !isPositiveFinite(height)) return false;
  const fontSize = isPositiveFinite(fontSizePx) ? fontSizePx : 13;
  return (
    width >= Math.max(2, fontSize * 0.25) &&
    width <= fontSize * 2 &&
    height >= fontSize * 0.5 &&
    height <= fontSize * 3
  );
}

/** Tier 1: the live render service's own cell size —
 *  (term as any)._core?._renderService?.dimensions?.css?.cell → {width, height}.
 *  Return null unless BOTH are plausible CSS-pixel dimensions for the font. */
export function measureCellFromTerm(
  term: unknown,
  fontSizePx = 13,
): CellSize | null {
  const cell = (term as any)?._core?._renderService?.dimensions?.css?.cell;
  if (!cell || typeof cell !== "object") return null;
  const { width, height } = cell;
  if (!isPlausibleCell(width, height, fontSizePx)) return null;
  return { width, height };
}

function getDocument(): Document | undefined {
  if (typeof document !== "undefined") return document;
  return undefined;
}

/** Tier 2: DOM-measure a long monospace run in a throwaway inline span. Prefer the
 *  laid-out document body over a terminal host that may be hidden/zero-width, divide
 *  the run width to reduce sub-pixel error, and remove the span in a finally.
 *  Cached per font config so the forced-reflow probe runs at most once. */
export function measureCellFromDom(
  host: HTMLElement,
  fontFamily: string,
  fontSizePx: number,
): CellSize | null {
  const fontSize = isPositiveFinite(fontSizePx) ? fontSizePx : 13;
  const key = `${fontFamily}|${fontSize}`;
  const hit = domProbeCache.get(key);
  if (hit) return hit;

  const d = getDocument();
  if (!d || !host || typeof host.appendChild !== "function") return null;

  let span: HTMLSpanElement | null = null;
  try {
    span = d.createElement("span");
    span.textContent = DOM_SAMPLE;
    span.style.fontFamily = fontFamily || "monospace";
    span.style.fontSize = `${fontSize}px`;
    span.style.whiteSpace = "pre";
    span.style.display = "inline-block";
    span.style.position = "fixed";
    span.style.left = "0";
    span.style.top = "0";
    span.style.opacity = "0";
    span.style.pointerEvents = "none";
    const measurementParent =
      d.body && typeof d.body.appendChild === "function" ? d.body : host;
    measurementParent.appendChild(span);
    const r = span.getBoundingClientRect();
    const width = (r?.width ?? 0) / DOM_SAMPLE.length;
    const height = r?.height ?? 0;
    if (isPlausibleCell(width, height, fontSize)) {
      const cell = { width, height };
      domProbeCache.set(key, cell);
      return cell;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (span && span.parentNode) {
      try {
        span.parentNode.removeChild(span);
      } catch {
        // ignore
      }
    }
  }
}

const cellCache = new Map<string, CellSize>();

export function _clearCellCacheForTest(): void {
  cellCache.clear();
  domProbeCache.clear();
}

/** Tier 1 → tier 2 → last successful measurement (module-level cache, updated on every
 *  successful tier-1/tier-2 measure) → null. Never returns zeros. */
export function getCellMetrics(
  term: unknown,
  host: HTMLElement,
  fontFamily: string,
  fontSizePx: number,
): CellSize | null {
  const key = `${fontFamily}|${fontSizePx}`;
  const t1 = measureCellFromTerm(term, fontSizePx);
  if (t1) {
    cellCache.set(key, t1);
    return t1;
  }
  const t2 = measureCellFromDom(host, fontFamily, fontSizePx);
  if (t2) {
    cellCache.set(key, t2);
    return t2;
  }
  return cellCache.get(key) ?? null;
}
