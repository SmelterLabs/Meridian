import type { ProjectChatContextUsage } from "../../../../shared/contracts/project-chat";

/**
 * What the composer's context ring shows, as plain functions with no React or DOM dependency.
 *
 * The ring reads the one context reading the Bridge holds for the open session (what that session's CLI
 * last reported); it starts no request of its own. A figure that is not known is an empty ring that says
 * why, never a zero and never another session's value. This is the session's context window, not the
 * account's quota: the usage strip shows that.
 */

/** From this share of the window the ring is amber. */
export const CONTEXT_AMBER_PERCENT = 50;
/** From this share of the window the ring is red. */
export const CONTEXT_RED_PERCENT = 80;

export type ContextLevel = "ok" | "warn" | "danger" | "unknown";

/** The CLIs whose chat transport carries a context reading (the Bridge's `usage/context-usage.ts`). A CLI
 *  outside this list is said not to report one, in place of promising a figure after its next reply. */
export const CONTEXT_REPORTING_PROVIDERS: ReadonlySet<string> =
  new Set(["claude", "codex", "antigravity", "grok", "opencode", "muse"]);

/** Whole percent of the context window in use, 0–100; null when either figure is unusable. */
export function contextPercent(used: number, max: number): number | null {
  if (!Number.isFinite(used) || !Number.isFinite(max) || max <= 0 || used < 0) return null;
  return Math.max(0, Math.min(100, Math.round((used / max) * 100)));
}

export function contextLevel(percent: number | null): ContextLevel {
  if (percent === null) return "unknown";
  if (percent >= CONTEXT_RED_PERCENT) return "danger";
  if (percent >= CONTEXT_AMBER_PERCENT) return "warn";
  return "ok";
}

const trimZero = (text: string) => text.replace(/\.0$/, "");

/** `840`, `76.8k`, `400k`, `1.2M`: rounded down, so a figure never reads as more than it is. */
export function formatCompactTokens(count: number): string {
  if (!Number.isFinite(count) || count < 0) return "—";
  const n = Math.round(count);
  if (n < 1000) return String(n);
  if (n < 100_000) return `${trimZero((Math.floor(n / 100) / 10).toFixed(1))}k`;
  if (n < 1_000_000) return `${Math.floor(n / 1000)}k`;
  if (n < 10_000_000) return `${trimZero((Math.floor(n / 100_000) / 10).toFixed(1))}M`;
  return `${Math.floor(n / 1_000_000)}M`;
}

/** `84,000`: exact figures for tooltips. */
export function formatExactTokens(count: number): string {
  return Math.round(count).toLocaleString("en-US");
}

export interface ContextUsageInput {
  /** The session's reading. `null`: its CLI has reported none yet. `undefined`: the Bridge sent no such
   *  field (one older than the ring). */
  context: ProjectChatContextUsage | null | undefined;
  /** `<provider>:<modelId>` the session is set to. */
  sessionModel: string;
  /** The CLI's name as the app shows it, for example `Claude Code`. */
  providerLabel: string;
  /** A model id's display name. */
  modelLabel: (model: string) => string;
  /** A reply is in progress, so the reading may change before it ends. */
  running?: boolean;
}

export interface ContextUsageRow {
  label: string;
  value: string;
  /** Exact figures behind a shortened value. */
  exact?: string;
}

export interface ContextUsageView {
  level: ContextLevel;
  /** 0–100: how much of the ring is drawn. Null: an empty ring, the share is not known. */
  percent: number | null;
  /** `38% used`, or the sentence that says the usage is not known. */
  headline: string;
  rows: ContextUsageRow[];
  notes: string[];
  /** The ring's accessible name: the percent and the token figures in one sentence. */
  accessibleName: string;
}

export const CONTEXT_UNAVAILABLE = "Usage is not available yet";
export const CONTEXT_NOT_REPORTED = "Usage is not reported";
export const CONTEXT_WINDOW_UNKNOWN = "Window size is not known";

const SESSION_ONLY = "This session’s context window only, not the account’s usage limits.";

function providerOf(model: string): string {
  const colon = model.indexOf(":");
  return colon > 0 ? model.slice(0, colon) : "";
}

/** What a reading counts, in words: the answer to "is this what I think it is". */
function whatCounts(context: ProjectChatContextUsage, providerLabel: string): string {
  if (context.basis === "gauge") return `Counted by ${providerLabel}: the figure is its own report of what is in context.`;
  const parts = [
    ["new input", context.input], ["cache read", context.cacheRead], ["cache write", context.cacheWrite],
  ].filter((part): part is [string, number] => typeof part[1] === "number")
    .map(([label, value]) => `${label} ${formatExactTokens(value)}`);
  return `Counts everything sent in the latest model request${parts.length ? `: ${parts.join(" · ")}` : ""}. Replies and earlier requests are not added on top.`;
}

export function describeContextUsage(input: ContextUsageInput): ContextUsageView {
  const { context, sessionModel, providerLabel, modelLabel, running = false } = input;
  const setTo = sessionModel ? modelLabel(sessionModel) : null;

  const unavailable = (headline: string, reason: string): ContextUsageView => ({
    level: "unknown",
    percent: null,
    headline,
    rows: setTo ? [{ label: "Model", value: setTo }] : [],
    notes: [reason],
    accessibleName: `Context window: ${headline.toLowerCase()}. ${reason}`,
  });

  if (!context) {
    const provider = providerOf(sessionModel);
    if (provider && !CONTEXT_REPORTING_PROVIDERS.has(provider)) {
      return unavailable(CONTEXT_NOT_REPORTED, `${providerLabel} does not report context usage, so there is nothing to show for this session.`);
    }
    if (context === undefined) {
      return unavailable(CONTEXT_UNAVAILABLE, "The running Meridian service does not send context usage yet. It appears after the service is updated.");
    }
    return unavailable(CONTEXT_UNAVAILABLE, `Shown once ${providerLabel} reports this session’s context size, after its next reply.`);
  }

  const servedBy = modelLabel(context.model);
  const stale = Boolean(sessionModel) && context.model !== sessionModel
    ? `This session is set to ${setTo}. The figures are from ${servedBy}, which served the last reply, and update after the next one.`
    : null;
  const used = formatCompactTokens(context.used);
  const counts = whatCounts(context, providerLabel);
  const live = running ? "Updating during this reply." : null;

  const percent = context.window === null ? null : contextPercent(context.used, context.window);
  if (context.window === null || percent === null) {
    // The tokens are known and the window is not: the figure is shown, and no share is drawn from a guess.
    const reason = `${providerLabel} has not reported this model’s context window, so the share in use cannot be shown.`;
    return {
      level: "unknown",
      percent: null,
      headline: CONTEXT_WINDOW_UNKNOWN,
      rows: [
        { label: "In context", value: `${used} tokens`, exact: `${formatExactTokens(context.used)} tokens` },
        { label: "Model", value: servedBy },
      ],
      notes: [reason, stale, counts, live, SESSION_ONLY].filter((line): line is string => Boolean(line)),
      accessibleName: `Context window: ${used} tokens in context, window size is not known. ${reason}`,
    };
  }

  const max = context.window;
  // The percent is approximate while the window is the one last reported for this model, not yet this reading's own.
  const approx = context.windowAssumed ? "~" : "";
  const over = context.used > max;
  // Above the limit the ring is full and the number says by how much.
  const shownPercent = over ? Math.round((context.used / max) * 100) : percent;
  const percentText = `${approx}${shownPercent}%`;
  const maxText = formatCompactTokens(max);
  const remaining = over
    ? `none, ${formatCompactTokens(context.used - max)} over`
    : formatCompactTokens(max - context.used);

  const rows: ContextUsageRow[] = [
    {
      label: "In context",
      value: `${used} of ${maxText} tokens`,
      exact: `${formatExactTokens(context.used)} of ${formatExactTokens(max)} tokens`,
    },
    {
      label: "Remaining",
      value: over ? remaining : `${remaining} tokens`,
      ...(over ? {} : { exact: `${formatExactTokens(max - context.used)} tokens` }),
    },
    { label: "Window of", value: servedBy },
  ];

  const notes = [
    stale,
    context.windowAssumed
      ? `The window size is the one ${providerLabel} last reported for this model. It is confirmed when this reply ends.`
      : null,
    over ? `${providerLabel} counted more tokens than this window.` : null,
    counts,
    live,
    SESSION_ONLY,
  ].filter((line): line is string => Boolean(line));

  return {
    level: contextLevel(percent),
    percent,
    headline: `${percentText} used`,
    rows,
    notes,
    accessibleName: `Context window: ${percentText} used, ${used} of ${maxText} tokens, ${
      over ? remaining : `${remaining} remaining`
    }, ${servedBy}`,
  };
}

/** From the first share a Project Chat suggests clearing it; from the second it suggests it once more. */
export const CONTEXT_NUDGE_PERCENTS = [75, 90] as const;
export type ContextNudgeStep = 0 | (typeof CONTEXT_NUDGE_PERCENTS)[number];

/** The highest step a share has reached: 0 below the first one, or when the share is not known. */
export function contextNudgeStep(percent: number | null): ContextNudgeStep {
  let step: ContextNudgeStep = 0;
  if (percent !== null) for (const at of CONTEXT_NUDGE_PERCENTS) if (percent >= at) step = at;
  return step;
}

/** The share a session's reading stands at, as the ring draws it; null when it cannot be drawn. */
export function readingPercent(context: ProjectChatContextUsage | null | undefined): number | null {
  return context && context.window !== null ? contextPercent(context.used, context.window) : null;
}

export const contextNudgeText = (percent: number) =>
  `This chat is ${percent}% full. Clear it to start fresh; the conversation is kept.`;

/** What a task's ring says in place of Clear chat, which a task does not have. */
export const TASK_FRESH_SESSION = "A task keeps one conversation. For a fresh session, change its model.";
/** Why Clear chat cannot be pressed yet, said beside every place it is offered. */
export const CLEAR_AFTER_REPLY = "after this reply";

/** A share above zero is drawn at least this long, so 1% is told apart from an empty ring. */
export const CONTEXT_MIN_ARC = 4;

/** The length of the ring's arc, out of 100. */
export function contextArc(percent: number | null): number {
  return percent === null || percent <= 0 ? 0 : Math.min(100, Math.max(CONTEXT_MIN_ARC, percent));
}

export const CONTEXT_POPOVER_WIDTH = 288;
const EDGE_GAP = 8;
const RING_GAP = 8;

export interface ContextPopoverPlace {
  left: number;
  /** Set when the popover opens below the ring. */
  top: number | null;
  /** Set when the popover opens above the ring: the distance from the viewport's bottom edge. */
  bottom: number | null;
  width: number;
  maxHeight: number;
}

/** Where the popover goes: above the ring, its left edge on the ring's, kept inside the window; below
 *  when there is more room there and too little above. */
export function placeContextPopover(
  ring: { left: number; top: number; bottom: number },
  viewport: { width: number; height: number },
): ContextPopoverPlace {
  const width = Math.max(0, Math.min(CONTEXT_POPOVER_WIDTH, viewport.width - EDGE_GAP * 2));
  const left = Math.max(EDGE_GAP, Math.min(ring.left, viewport.width - width - EDGE_GAP));
  const above = ring.top - RING_GAP - EDGE_GAP;
  const below = viewport.height - ring.bottom - RING_GAP - EDGE_GAP;
  if (above < 200 && below > above) {
    return { left, top: ring.bottom + RING_GAP, bottom: null, width, maxHeight: Math.max(120, below) };
  }
  return { left, top: null, bottom: viewport.height - ring.top + RING_GAP, width, maxHeight: Math.max(120, above) };
}
