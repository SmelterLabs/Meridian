import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { getActivityFreshness, subscribeActivityFreshness } from "../transport/workerActivity";
import type { WorkerActivitySnapshot } from "./workerActivity";
import "./sliceStrip.css";

type Widths = { viewportWidth: number; contentWidth: number };
const measureElement = (viewport: HTMLElement): Widths => ({ viewportWidth: Math.max(0, viewport.clientWidth - 16),
  contentWidth: viewport.firstElementChild?.getBoundingClientRect().width ?? 0 });

export function SliceStrip({ activity, measure = measureElement, reducedMotion }: {
  activity: WorkerActivitySnapshot;
  /** Measured-width seam; production also responds to actual resize events. */
  measure?: (viewport: HTMLElement) => Widths;
  reducedMotion?: boolean;
}) {
  const observation = useSyncExternalStore(subscribeActivityFreshness,
    () => getActivityFreshness(activity.executionId), () => getActivityFreshness(activity.executionId));
  const slice = observation.revision === activity.revision ? observation.slice : null;
  const viewport = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);
  const [systemReducedMotion, setSystemReducedMotion] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const changed = () => setSystemReducedMotion(media.matches);
    changed(); media.addEventListener("change", changed);
    return () => media.removeEventListener("change", changed);
  }, []);
  useLayoutEffect(() => {
    const node = viewport.current;
    if (!node || !slice) return;
    const update = () => {
      const widths = measure(node);
      setOverflow(widths.contentWidth > widths.viewportWidth && widths.viewportWidth > 0);
    };
    update();
    const resize = typeof ResizeObserver === "function" ? new ResizeObserver(update) : null;
    resize?.observe(node);
    if (typeof window !== "undefined") window.addEventListener("resize", update);
    return () => { resize?.disconnect(); if (typeof window !== "undefined") window.removeEventListener("resize", update); };
  }, [slice?.id, slice?.title, measure]);
  if (!slice) return null;
  const reduced = reducedMotion ?? systemReducedMotion;
  const dim = activity.phase === "unknown" || observation.freshness !== "fresh";
  const text = `${slice.id} · ${slice.title}`;
  return <div ref={viewport} className={["mc-slice-strip", overflow && !reduced && "mc-slice-strip--marquee",
    reduced && "mc-slice-strip--reduced-motion", dim && "mc-slice-strip--dim"].filter(Boolean).join(" ")}
    aria-label={`Slice ${slice.id}: ${slice.title}`} title={text} tabIndex={0}>
    <span className="mc-slice-strip-text">{text}</span>
  </div>;
}
