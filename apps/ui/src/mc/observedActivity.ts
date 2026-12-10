/**
 * What each tile is doing right now, as read from its terminal by the Bridge.
 *
 * This is the status pill's source of truth. A fresh observation wins over the
 * last reported status, so a tile that has finished stops saying "Working" and
 * "Unknown" appears only when its screen cannot be read. When the Bridge sends
 * no observation (an older Bridge) the pill falls back to the reported status.
 */

import { useSyncExternalStore } from "react";
import { type WorkerActivityPhase } from "./workerActivity";

export type ObservedState = "working" | "done" | "needs-input" | "idle" | "unknown";
export type DisplayPhase = WorkerActivityPhase | "done";

export interface ObservedRow {
  sessionId: string;
  state: ObservedState;
  detail: string | null;
  at: string;
}

/** An observation older than this is ignored and the reported status shows instead. */
export const OBSERVED_STALE_MS = 6000;

const OBSERVED_STATES = new Set<ObservedState>(["working", "done", "needs-input", "idle", "unknown"]);
let observed = new Map<string, ObservedRow>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function parseObserved(body: unknown): ObservedRow[] {
  if (!body || typeof body !== "object" || !Array.isArray((body as { observed?: unknown }).observed)) return [];
  const rows: ObservedRow[] = [];
  for (const raw of (body as { observed: unknown[] }).observed) {
    if (rows.length >= 64) break;
    if (!raw || typeof raw !== "object") continue;
    const row = raw as Partial<ObservedRow>;
    if (typeof row.sessionId !== "string" || !row.sessionId) continue;
    if (typeof row.state !== "string" || !OBSERVED_STATES.has(row.state as ObservedState)) continue;
    if (typeof row.at !== "string" || !Number.isFinite(Date.parse(row.at))) continue;
    const detail = typeof row.detail === "string" ? row.detail.slice(0, 180) : null;
    rows.push({ sessionId: row.sessionId, state: row.state as ObservedState, detail, at: row.at });
  }
  return rows;
}

export function applyObserved(rows: readonly ObservedRow[]): void {
  const next = new Map(rows.map((row) => [row.sessionId, row]));
  const same = next.size === observed.size && [...next].every(([id, row]) => {
    const prev = observed.get(id);
    return prev?.state === row.state && prev.at === row.at;
  });
  if (same) return;
  observed = next;
  emit();
}

export function getObserved(sessionId: string): ObservedRow | undefined {
  return observed.get(sessionId);
}

export function subscribeObserved(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function _resetObservedForTests(): void {
  observed = new Map();
  listeners.clear();
}

/** A fresh observation wins; a missing or stale one leaves the reported phase untouched. */
export function phaseFromObservation(row: ObservedRow | undefined, fallback: DisplayPhase, now = Date.now()): DisplayPhase {
  const at = row ? Date.parse(row.at) : NaN;
  if (row && Number.isFinite(at) && now - at >= 0 && now - at < OBSERVED_STALE_MS) {
    return row.state === "idle" ? "idle" : row.state;
  }
  return fallback;
}

/** The phase the pill shows. A fresh observation wins; otherwise the reported phase the caller already has. */
export function useDisplayedPhase(sessionId: string, fallback: DisplayPhase): DisplayPhase {
  useSyncExternalStore(subscribeObserved, () => getObserved(sessionId)?.at ?? "", () => getObserved(sessionId)?.at ?? "");
  return phaseFromObservation(getObserved(sessionId), fallback);
}
