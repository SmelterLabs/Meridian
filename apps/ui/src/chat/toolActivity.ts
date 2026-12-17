/**
 * Rules of the tool activity rows in a transcript: what one row says, how a long run of calls is windowed,
 * and how that window scrolls. Plain TypeScript with no React or DOM dependency, so the rules are tested
 * without layout.
 */
import type { ProjectChatMessage } from "../../../../shared/contracts/project-chat";
import { shortenPath } from "./chatShared";

/** Rows a run of calls shows before it becomes a window with its own scroll. A row is one line of text. */
export const ACTIVITY_WINDOW_ROWS = 10;
/** Rows of one run kept on the page; the rest are added on request. */
export const ACTIVITY_RENDER_LIMIT = 150;
/** How many more rows one click on "more lines" adds. */
export const ACTIVITY_RENDER_STEP = 300;
/** Within this distance of its end, the window counts as being at its end. */
export const ACTIVITY_FOLLOW_GAP_PX = 12;
/** How long after the wheel last scrolled the window a wheel event still belongs to the same gesture. */
export const WHEEL_GESTURE_MS = 450;
/** Fallback size for wheel events that report lines instead of pixels. */
const WHEEL_LINE_PX = 20;

export type ToolState = "running" | "failed" | "interrupted" | "completed";

export function toolState(tool: Pick<ProjectChatMessage, "status">): ToolState {
  const { status } = tool;
  if (status === "running" || status === "pending") return "running";
  if (status === "failed") return "failed";
  if (status === "interrupted") return "interrupted";
  return "completed";
}

/** A tool row's title is `Name: key argument`. `detail` is the argument as shown (a path is shortened). */
export function parseToolTitle(title: string | undefined): { kind: string; detail: string; fullDetail: string } {
  const raw = (title ?? "Tool").trim();
  const colon = raw.indexOf(":");
  if (colon <= 0) return { kind: raw || "Tool", detail: "", fullDetail: "" };
  const kind = raw.slice(0, colon).trim();
  const fullDetail = raw.slice(colon + 1).trim();
  const isPath = /[\\/]/.test(fullDetail) && !/\s/.test(fullDetail);
  const detail = isPath ? shortenPath(fullDetail) : fullDetail;
  return { kind, detail, fullDetail };
}

/** `0.4s`, `7.2s`, `41s`, `2m 13s`, `1h 4m`. Empty when the call has no recorded duration. */
export function formatToolDuration(durationMs: number | undefined): string {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) return "";
  const seconds = durationMs / 1000;
  if (seconds < 10) return `${seconds.toFixed(1)}s`;
  const total = Math.round(seconds);
  if (total < 60) return `${total}s`;
  if (total < 3600) return `${Math.floor(total / 60)}m ${total % 60}s`;
  return `${Math.floor(total / 3600)}h ${Math.floor((total % 3600) / 60)}m`;
}

/**
 * Which rows of a run are on the page. Up to `limit` rows: the newest ones while a call is running (the
 * reader is following the end), the first ones once the run has settled (the reader starts at the top).
 */
export function shownTools<T>(tools: readonly T[], limit: number, running: boolean): { shown: readonly T[]; hidden: number } {
  const hidden = Math.max(0, tools.length - limit);
  if (hidden === 0) return { shown: tools, hidden };
  return { shown: running ? tools.slice(-limit) : tools.slice(0, limit), hidden };
}

/** The label of the button that adds rows: `Show 300 more lines (412 not shown)`. */
export function moreLinesLabel(hidden: number, running: boolean): string {
  return `Show ${Math.min(hidden, ACTIVITY_RENDER_STEP)} ${running ? "earlier" : "more"} lines (${hidden} not shown)`;
}

export interface ScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export interface ScrollEdges {
  /** The rows are taller than the window, so the window scrolls. */
  scrollable: boolean;
  /** Rows are hidden above the top edge. */
  above: boolean;
  /** Rows are hidden below the bottom edge. */
  below: boolean;
}

export const NO_SCROLL_EDGES: ScrollEdges = { scrollable: false, above: false, below: false };

/** Whether the window scrolls, and on which sides rows are out of view. */
export function scrollEdges(m: ScrollMetrics): ScrollEdges {
  const range = m.scrollHeight - m.clientHeight;
  // A window with no height is not laid out: nothing to scroll.
  if (m.clientHeight <= 0 || range <= 1) return NO_SCROLL_EDGES;
  return { scrollable: true, above: m.scrollTop > 1, below: range - m.scrollTop > 1 };
}

export function isAtActivityEnd(m: ScrollMetrics): boolean {
  return m.scrollHeight - m.scrollTop - m.clientHeight <= ACTIVITY_FOLLOW_GAP_PX;
}

/**
 * Whether the window keeps following its newest row after a scroll event. At the end it follows. Away from
 * the end it stops only when the position moved up since the last event, which is what a reader scrolling
 * back does; a new row arriving underneath moves nothing up and changes nothing.
 */
export function nextFollowing(following: boolean, m: ScrollMetrics, previousScrollTop: number): boolean {
  if (!scrollEdges(m).scrollable) return true;
  if (isAtActivityEnd(m)) return true;
  if (m.scrollTop < previousScrollTop - 0.5) return false;
  return following;
}

/** Whether the window itself can still scroll in the direction of a wheel movement. */
export function canScrollBy(m: ScrollMetrics, deltaY: number): boolean {
  if (deltaY < 0) return m.scrollTop > 0.5;
  if (deltaY > 0) return m.scrollHeight - m.clientHeight - m.scrollTop > 0.5;
  return false;
}

/** A wheel distance in pixels, whatever unit the event reports. */
export function wheelDeltaPx(deltaY: number, deltaMode: number, pageHeight: number): number {
  if (deltaMode === 1) return deltaY * WHEEL_LINE_PX;
  if (deltaMode === 2) return deltaY * pageHeight;
  return deltaY;
}

/** Position of one row relative to the top edge of the window's visible part. */
export interface LineBox {
  top: number;
  height: number;
}

/** Indexes of the given rows that are scrolled out of view, per side. A row counts as hidden once less
 *  than `minVisible` pixels of it are inside the window. */
export function hiddenLines(boxes: readonly LineBox[], clientHeight: number, minVisible = 4): { above: number[]; below: number[] } {
  const above: number[] = [];
  const below: number[] = [];
  boxes.forEach((box, index) => {
    if (box.top + box.height < minVisible) above.push(index);
    else if (box.top > clientHeight - minVisible) below.push(index);
  });
  return { above, below };
}

/** Label of the marker for failed rows that are scrolled out of view. */
export function hiddenErrorsLabel(count: number, side: "above" | "below"): string {
  return `${count} ${count === 1 ? "error" : "errors"} ${side}`;
}
