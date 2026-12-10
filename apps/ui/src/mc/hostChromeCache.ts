export type HostChromeInsets = {
  /** Horizontal padding + border to subtract from outer width. */
  insetX: number;
  /** Vertical padding + border to subtract from outer height. */
  insetY: number;
};

export type HostChromeCache = {
  /**
   * Return cached host padding/border insets. Recomputes only when fontSizePx changes
   * (or cache was never filled). Collapses getComputedStyle to a single call per recompute.
   */
  get(host: HTMLElement, fontSizePx: number): HostChromeInsets;
  invalidate(): void;
};

export type HostChromeCacheOpts = {
  getComputedStyle?: (el: Element) => CSSStyleDeclaration | null;
};

function parseBox(style: CSSStyleDeclaration | null): HostChromeInsets {
  if (!style) return { insetX: 0, insetY: 0 };
  const paddingLeft = parseFloat(style.paddingLeft) || 0;
  const paddingRight = parseFloat(style.paddingRight) || 0;
  const paddingTop = parseFloat(style.paddingTop) || 0;
  const paddingBottom = parseFloat(style.paddingBottom) || 0;
  const borderLeft = parseFloat(style.borderLeftWidth) || 0;
  const borderRight = parseFloat(style.borderRightWidth) || 0;
  const borderTop = parseFloat(style.borderTopWidth) || 0;
  const borderBottom = parseFloat(style.borderBottomWidth) || 0;
  return {
    insetX: paddingLeft + paddingRight + borderLeft + borderRight,
    insetY: paddingTop + paddingBottom + borderTop + borderBottom,
  };
}

/**
 * Cache host padding/border so applyLayout does not thrash getComputedStyle every frame.
 * Invalidates when font size changes (layout chrome can scale with font).
 */
export function createHostChromeCache(opts?: HostChromeCacheOpts): HostChromeCache {
  const getStyle =
    opts?.getComputedStyle ??
    ((el: Element) => {
      try {
        if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
          return window.getComputedStyle(el);
        }
      } catch {
        // ignore
      }
      return null;
    });

  let cached: { fontSizePx: number; insets: HostChromeInsets } | null = null;

  return {
    get(host, fontSizePx) {
      if (cached && cached.fontSizePx === fontSizePx) {
        return cached.insets;
      }
      const insets = parseBox(getStyle(host));
      cached = { fontSizePx, insets };
      return insets;
    },
    invalidate() {
      cached = null;
    },
  };
}
