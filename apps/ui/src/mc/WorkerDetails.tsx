import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { createPortal } from "react-dom";
import { getTransport } from "../transport";
import { getActivityFreshness, subscribeActivityFreshness } from "../transport/workerActivity";
import {
  formatReadyStamp,
  getWorkerActivity,
  subscribeWorkerActivity,
  taskReportFor,
} from "./workerActivity";
import { getCachedSeatRoster, seatForFolder, subscribeSeatRoster, type SeatRosterSnapshot } from "./seatPresentation";
import { resolveSeatLaunch } from "./seatLaunch";
import { harnessLaunchSpec } from "./launchDefaults";
import {
  accountLabel,
  readSeatAccountChoice,
  resolveAccountIdWithSource,
  type AccountChoiceSource,
} from "./accountChoice";
import { placeOverflowMenu } from "./overflowMenu";
import { useModalFocus } from "../components/useModalFocus";
import "./WorkerDetails.css";

/**
 * Compact expandable worker details (slice F-C): requested/launched/
 * observed harness, model and account with source and confidence, the
 * next-launch settings apart from the running session, and the current
 * task/execution-bound Ready or Needs input report.
 *
 * Requested labels are never presented as observed identity: absent
 * observation stays Unknown, including after possible CLI-side model
 * switching. The popover portals out of the tab, so header, strip,
 * terminal focus, shortcuts and sizing are untouched.
 */

const ELLIPSIS = "…";

/** Hard display bound; the full string rides in `title` when cut. */
export function boundText(value: string, max: number): { text: string; full: string | undefined } {
  if (value.length <= max) return { text: value, full: undefined };
  return { text: `${value.slice(0, Math.max(0, max - 1))}${ELLIPSIS}`, full: value };
}

/** Task/execution ids display as an 8-char head once long. */
export function shortId(id: string): { text: string; full: string | undefined } {
  if (id.length <= 12) return { text: id, full: undefined };
  return { text: `${id.slice(0, 8)}${ELLIPSIS}`, full: id };
}

export type WorkerDetailsParams = {
  harness: string;
  model?: string | null;
  accountId?: string | null;
  profileId?: string | null;
  effort?: string | null;
  folder: string;
};

/** The runtime's remembered launch record for one live PTY session. */
type SessionRecord = {
  harness: string;
  model: string | null;
  accountId: string | null;
  profileId: string | null;
};

function asBoundedString(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, max);
}

/** Pick our session out of a `pty_list_sessions` answer. Anything malformed is no record. */
function sessionRecordFor(rows: unknown, sessionId: string): SessionRecord | null {
  if (!Array.isArray(rows)) return null;
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const record = row as Record<string, unknown>;
    if (record.id !== sessionId) continue;
    const harness = asBoundedString(record.harness, 80);
    if (!harness) return null;
    return {
      harness,
      model: asBoundedString(record.model, 160),
      accountId: asBoundedString(record.accountId ?? record.account_id, 160),
      profileId: asBoundedString(record.profileId ?? record.profile_id, 160),
    };
  }
  return null;
}

export type NextLaunch = {
  model: string | null;
  modelSource: string;
  effort: string | null;
  accountId: string | null;
  accountSource: string | null;
};

const ACCOUNT_SOURCE_LABEL: Record<AccountChoiceSource, string> = {
  "seat-choice": "seat choice",
  "account-policy": "account policy",
  "harness-default": "harness default",
  "first-account": "first account",
  "remembered-unloaded": "remembered choice (accounts loading)",
  "default-unloaded": "harness default (accounts loading)",
};

/**
 * What a fresh process for this folder would launch under: the seat
 * row resolved through profiles and policy, else the harness launch
 * policy. Settings for the next process, never the running one.
 */
export function nextLaunchFor(folder: string, harness: string, roster: SeatRosterSnapshot): NextLaunch {
  const policy = harnessLaunchSpec(harness);
  let model: string | null = policy.model.trim() || null;
  let modelSource = "harness launch policy";
  let effort: string | null = policy.opts.effort?.trim() || null;
  const seat = seatForFolder(folder, roster.workers);
  if (seat) {
    const resolved = resolveSeatLaunch(seat, undefined, roster.profiles);
    if (resolved) {
      if (resolved.model?.trim()) {
        model = resolved.model.trim();
        modelSource = "seat launch resolution";
      }
      if (resolved.effort?.trim()) {
        effort = resolved.effort.trim();
        if (modelSource === "harness launch policy") modelSource = "seat launch resolution";
      }
    }
  }
  const account = resolveAccountIdWithSource(roster.accounts, harness, readSeatAccountChoice(folder));
  return {
    model,
    modelSource,
    effort,
    accountId: account.id,
    accountSource: account.source ? ACCOUNT_SOURCE_LABEL[account.source] : null,
  };
}

function DetailValue({ value, max }: { value: string; max: number }) {
  const bounded = boundText(value, max);
  return (
    <span className="mc-worker-details-value" title={bounded.full}>
      {bounded.text}
    </span>
  );
}

function ShortIdValue({ id }: { id: string }) {
  const bounded = shortId(id);
  return (
    <span className="mc-worker-details-value" title={bounded.full}>
      {bounded.text}
    </span>
  );
}

function IdentityRow({ term, value, max, source }: { term: string; value: string | null; max: number; source: string }) {
  return (
    <div className="mc-worker-details-row">
      <dt>{term}</dt>
      <dd>
        {value === null ? (
          <span className="mc-worker-details-missing">Not recorded</span>
        ) : (
          <DetailValue value={value} max={max} />
        )}{" "}
        <span className="mc-worker-details-source">{source}</span>
      </dd>
    </div>
  );
}

function ConfidenceTag({ label }: { label: string }) {
  return <span className="mc-worker-details-confidence">{label}</span>;
}

function WorkerDetailsPanel({
  sessionId,
  params,
  panelId,
  triggerRef,
  onClose,
}: {
  sessionId: string;
  params: WorkerDetailsParams;
  panelId: string;
  triggerRef: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
}) {
  const roster = useSyncExternalStore(subscribeSeatRoster, getCachedSeatRoster, getCachedSeatRoster);
  const activity = useSyncExternalStore(
    subscribeWorkerActivity,
    () => getWorkerActivity(sessionId),
    () => getWorkerActivity(sessionId),
  );
  const freshness = useSyncExternalStore(
    subscribeActivityFreshness,
    () => getActivityFreshness(activity.executionId),
    () => getActivityFreshness(activity.executionId),
  );
  const [launched, setLaunched] = useState<{ state: "loading" } | { state: "ready"; record: SessionRecord | null }>({
    state: "loading",
  });
  // Focus trap, Escape and focus restore come from the shared modal hook;
  // the panel has no focusable children, so the hook focuses the panel itself.
  const panelRef = useModalFocus<HTMLDivElement>({ onClose });

  // One-shot session-record read per opening. A fetch, never a poll:
  // the panel subscribes to roster/activity stores for live refresh.
  useEffect(() => {
    let cancelled = false;
    setLaunched({ state: "loading" });
    getTransport()
      .call<unknown>("pty_list_sessions")
      .then(
        (rows) => {
          if (!cancelled) setLaunched({ state: "ready", record: sessionRecordFor(rows, sessionId) });
        },
        () => {
          if (!cancelled) setLaunched({ state: "ready", record: null });
        },
      );
    return () => {
      cancelled = true;
    };
  }, [sessionId]);

  // Outside-press dismissal on the panel's own document.
  useEffect(() => {
    const doc = triggerRef.current?.ownerDocument ?? panelRef.current?.ownerDocument;
    if (!doc?.addEventListener) return;
    const onPointerDown = (event: { target?: unknown }) => {
      const target = event?.target;
      if (target && panelRef.current?.contains?.(target as Node)) return;
      if (target && triggerRef.current?.contains?.(target as Node)) return;
      onClose();
    };
    doc.addEventListener("pointerdown", onPointerDown, true);
    return () => doc.removeEventListener?.("pointerdown", onPointerDown, true);
  }, [onClose, triggerRef]);

  // Pin to the trigger with the shared placement; missing rects (a test
  // stand-in, layout not ready) leave the CSS default instead of throwing.
  useLayoutEffect(() => {
    const panel = panelRef.current;
    const rect = triggerRef.current?.getBoundingClientRect?.();
    const menu = panel?.getBoundingClientRect?.();
    const view = panel?.ownerDocument?.defaultView as { innerWidth?: unknown; innerHeight?: unknown } | undefined;
    if (!panel || !rect || !menu || typeof view?.innerWidth !== "number" || typeof view?.innerHeight !== "number") {
      return;
    }
    if (
      typeof rect.left !== "number" ||
      typeof rect.top !== "number" ||
      typeof rect.right !== "number" ||
      typeof rect.bottom !== "number" ||
      typeof menu.width !== "number" ||
      typeof menu.height !== "number" ||
      menu.width <= 0 ||
      menu.height <= 0 ||
      rect.width <= 0 ||
      rect.height <= 0
    ) {
      return;
    }
    const placement = placeOverflowMenu(rect, menu, { width: view.innerWidth, height: view.innerHeight });
    panel.style.left = `${placement.left}px`;
    panel.style.top = `${placement.top}px`;
  });

  const next = nextLaunchFor(params.folder, params.harness, roster);
  const report = taskReportFor(activity);
  const reportStamp = report.kind === "none" ? { label: null, tooltip: null } : formatReadyStamp(report.at);
  const confirmedStamp =
    report.kind === "ready" ? formatReadyStamp(report.confirmedAt) : { label: null, tooltip: null };
  const requestedModel = params.model?.trim() || null;
  const requestedAccount = params.accountId?.trim() || null;
  const profileLine =
    params.profileId?.trim() || params.effort?.trim()
      ? `Profile ${params.profileId?.trim() || "—"} · Effort ${params.effort?.trim() || "—"}`
      : null;

  const node = (
    <div
      ref={panelRef}
      id={panelId}
      role="dialog"
      aria-label="Worker details"
      className="mc-worker-details"
      tabIndex={-1}
      aria-modal="true"
      onClick={(event) => event.stopPropagation()}
    >
      <section data-testid="worker-details-requested" aria-label="Requested identity">
        <h3>
          Requested <ConfidenceTag label="recorded" />
        </h3>
        <dl>
          <IdentityRow term="Harness" value={params.harness} max={40} source="tile launch params" />
          <IdentityRow term="Model" value={requestedModel} max={80} source="tile launch params" />
          <IdentityRow
            term="Account"
            value={requestedAccount ? accountLabel(roster.accounts, requestedAccount) : null}
            max={80}
            source="tile launch params"
          />
        </dl>
        {profileLine ? <p className="mc-worker-details-note">{profileLine}</p> : null}
      </section>
      <section data-testid="worker-details-launched" aria-label="Launched identity">
        <h3>
          Launched{" "}
          <ConfidenceTag
            label={launched.state === "loading" ? "loading" : launched.record ? "session record" : "unavailable"}
          />
        </h3>
        {launched.state === "loading" ? (
          <p className="mc-worker-details-note">Loading session record…</p>
        ) : launched.record ? (
          <dl>
            <IdentityRow term="Harness" value={launched.record.harness} max={40} source="PTY session record" />
            <IdentityRow term="Model" value={launched.record.model} max={80} source="PTY session record" />
            <IdentityRow
              term="Account"
              value={launched.record.accountId ? accountLabel(roster.accounts, launched.record.accountId) : null}
              max={80}
              source="PTY session record"
            />
          </dl>
        ) : (
          <p className="mc-worker-details-note">
            <span className="mc-worker-details-unknown">Unknown</span> — session record unavailable.
          </p>
        )}
      </section>
      <section data-testid="worker-details-observed" aria-label="Observed identity">
        <h3>
          Observed <ConfidenceTag label="unknown" />
        </h3>
        <p className="mc-worker-details-note">
          <span className="mc-worker-details-unknown">Unknown</span> — No observation source. The CLI can switch
          models mid-session, so launch labels are never current identity.
        </p>
      </section>
      <section data-testid="worker-details-next" aria-label="Next launch settings">
        <h3>Next launch</h3>
        <p className="mc-worker-details-note">Settings for the next fresh process — not this session.</p>
        <dl>
          <IdentityRow
            term="Model"
            value={next.model}
            max={80}
            source={next.modelSource}
          />
          {next.effort ? (
            <IdentityRow term="Effort" value={next.effort} max={40} source={next.modelSource} />
          ) : null}
          <IdentityRow
            term="Account"
            value={next.accountId ? accountLabel(roster.accounts, next.accountId) : "None — harness has no accounts"}
            max={80}
            source={next.accountSource ?? "harness capability"}
          />
        </dl>
      </section>
      <section data-testid="worker-details-report" aria-label="Task report">
        <h3>Task report</h3>
        {report.kind === "none" ? (
          <p className="mc-worker-details-note">No task-bound report.</p>
        ) : (
          <>
            <p className="mc-worker-details-origin">
              {report.kind === "needs-input"
                ? "Needs input"
                : report.origin === "pm-confirmed"
                  ? "PM-confirmed"
                  : "Worker submission (unverified)"}
            </p>
            {report.kind === "ready" ? (
              <p className="mc-worker-details-evidence">
                <DetailValue value={report.evidence} max={160} />
              </p>
            ) : report.reason ? (
              <p className="mc-worker-details-evidence">
                <DetailValue value={report.reason} max={160} />
              </p>
            ) : null}
            <p className="mc-worker-details-binding">
              Task <ShortIdValue id={report.taskId} /> · Execution <ShortIdValue id={report.executionId} />
              {typeof report.revision === "number" ? ` · revision ${report.revision}` : ""}
            </p>
            {reportStamp.label && report.at ? (
              <p className="mc-worker-details-note">
                {report.kind === "ready" ? "Submitted" : "Reported"}{" "}
                <time dateTime={report.at} title={reportStamp.tooltip ?? undefined}>
                  {reportStamp.label}
                </time>
                {report.kind === "ready" && confirmedStamp.label && report.confirmedAt ? (
                  <>
                    {" "}· Confirmed{" "}
                    <time dateTime={report.confirmedAt} title={confirmedStamp.tooltip ?? undefined}>
                      {confirmedStamp.label}
                    </time>
                  </>
                ) : null}
              </p>
            ) : null}
          </>
        )}
        <p className="mc-worker-details-note">Observation: {freshness.freshness}</p>
      </section>
    </div>
  );

  const doc =
    triggerRef.current?.ownerDocument ??
    (typeof document !== "undefined" ? document : undefined);
  const target = doc?.body ?? null;
  if (!target || target.nodeType !== 1) return node;
  return createPortal(node, target);
}

export function WorkerDetailsToggle({
  sessionId,
  params,
}: {
  sessionId: string;
  params: WorkerDetailsParams;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelId = `worker-details-${sessionId}`;
  const close = useCallback(() => setOpen(false), []);
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="mc-worker-details-toggle"
        aria-label="Worker details"
        title="Worker details: launch identity and task report"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
      >
        ⓘ
      </button>
      {open ? (
        <WorkerDetailsPanel
          sessionId={sessionId}
          params={params}
          panelId={panelId}
          triggerRef={triggerRef}
          onClose={close}
        />
      ) : null}
    </>
  );
}
