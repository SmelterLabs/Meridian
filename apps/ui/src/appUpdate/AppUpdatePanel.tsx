import { useEffect, useRef, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useModalFocus } from "../components/useModalFocus";
import { overflowMenuLayer } from "../mc/overflowMenu";
import { runningVersionLabel } from "./runningVersion";
import { appUpdateController, type AppUpdateController } from "./controller";
import { useUpdateGlow } from "./updateGlow";
import type { AppUpdateChannel, AppUpdateStatus } from "../transport/appUpdate";
import "./appUpdate.css";

export { runningVersionLabel };

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

export interface PositionRow {
  /** `Stable: v0.2.0` or `Main: 53ad2b14`. */
  readonly label: string;
  /** Where the running build stands against it, in plain words. */
  readonly detail: string;
  /** True when that channel holds something newer than the running build. */
  readonly behind: boolean;
}

/** The Stable row: the release this build is built on, and where the build stands against it. */
export function describeStablePosition(status: AppUpdateStatus): PositionRow {
  const newer = status.behindLatestStable && status.latestStableTag
    ? `newer release ${status.latestStableTag} available`
    : null;
  if (!status.lastStableTag) {
    return { label: "Stable: no release under this build", detail: newer ?? "no release to compare against", behind: newer !== null };
  }
  const detail = newer
    ?? (status.commitsAheadOfStable > 0
      ? `you are ${plural(status.commitsAheadOfStable, "commit")} ahead of it`
      : "you are on this release");
  return { label: `Stable: ${status.lastStableTag}`, detail, behind: newer !== null };
}

/** The Main row: the tip of main, and where the build stands against it. */
export function describeMainPosition(status: AppUpdateStatus): PositionRow {
  if (!status.mainSha) return { label: "Main: unknown", detail: "main could not be read", behind: false };
  const parts: string[] = [];
  if (status.commitsBehindMain > 0) parts.push(`${plural(status.commitsBehindMain, "commit")} behind`);
  if (status.commitsAheadOfMain > 0) parts.push(`${plural(status.commitsAheadOfMain, "commit")} ahead (unpushed)`);
  return {
    label: `Main: ${status.mainSha}`,
    detail: parts.length > 0 ? parts.join(", ") : "up to date",
    behind: status.commitsBehindMain > 0,
  };
}

/** What an update on the selected channel moves to. */
export function formatTargetLabel(status: AppUpdateStatus): string {
  if (status.channel === "stable") {
    const tag = status.latestStableTag ?? (status.targetVersion ? `v${status.targetVersion}` : null);
    return tag ? `Meridian ${tag}` : "latest release";
  }
  if (status.targetSha) {
    const commits = status.commitsBehindMain > 0 ? ` (${plural(status.commitsBehindMain, "commit")})` : "";
    return `main · ${status.targetSha}${commits}`;
  }
  return "main";
}

/** The first line of "What happens next": what is fetched, if anything, before the rebuild. */
export function describeUpdateStep(status: AppUpdateStatus): string {
  const waiting = status.commitsAwaitingRebuild;
  if (status.channel === "stable") {
    return `Pulls release ${status.targetRef ?? "the latest release"}, rebuilds what changed and relaunches it`;
  }
  if (waiting > 0 && waiting >= status.commitsBehindMain) {
    return `Rebuilds ${plural(waiting, "commit")} this installation already holds but is not running, and relaunches it`;
  }
  const held = waiting > 0 ? ` (${waiting} already in this installation)` : "";
  return `Pulls ${plural(status.commitsBehindMain, "commit")} from main${held}, rebuilds what changed and relaunches it`;
}

/** The indicator's tooltip: how far behind main (Main) or which newer release (Stable). */
export function updateIndicatorTooltip(status: AppUpdateStatus): string {
  return status.channel === "main"
    ? `${plural(status.commitsBehindMain, "commit")} behind main`
    : `Newer release ${status.latestStableTag ?? formatTargetLabel(status)} is available`;
}

function formatRestartList(status: AppUpdateStatus): string[] {
  const items: string[] = [];
  if (status.willRestart.ui) items.push("UI: rebuilds; reload the page to pick it up");
  if (status.willRestart.bridge) items.push("Bridge: rebuilds and restarts once Project Chat, reviews and pull request steps finish; running tasks resume afterwards");
  if (status.willRestart.runtime) items.push("Runtime: changed; it needs a manual restart, which closes open terminal tiles");
  if (items.length === 0) items.push("Nothing restarts: no UI, Bridge or Runtime code changes");
  return items;
}

/** The chats, tasks and reviews in flight, in words; null when there are none. */
export function describeActiveWork(status: AppUpdateStatus): string | null {
  const parts: string[] = [];
  if (status.activeChatTurns > 0) parts.push(`${status.activeChatTurns} chat or task ${status.activeChatTurns === 1 ? "turn" : "turns"}`);
  if (status.activeReviews > 0) parts.push(plural(status.activeReviews, "review"));
  if (parts.length === 0) return null;
  return `${parts.join(" and ")} running`;
}

function ActiveWorkNotice({ status }: { status: AppUpdateStatus }) {
  const active = describeActiveWork(status);
  if (!active) {
    return <div className="app-update-quiet" data-testid="app-update-active-work">No chats, tasks or reviews are running.</div>;
  }
  return (
    <div className="app-update-notice is-warn" role="status" data-testid="app-update-active-work">
      <strong>{active}.</strong>{" "}
      The code is pulled and rebuilt now. The Bridge restart waits for Project Chat, reviews and pull request steps to finish;
      running tasks and plan steps are interrupted by it and resume afterwards. A Runtime restart closes open terminal tiles.
    </div>
  );
}

function ModalFrame({ titleId, onClose, initialFocus, children }: {
  titleId: string;
  onClose: () => void;
  /** The safe button: focus starts on Cancel, never on the action. */
  initialFocus: RefObject<HTMLButtonElement | null>;
  children: ReactNode;
}) {
  const dialogRef = useModalFocus<HTMLDivElement>({ active: true, onClose, initialFocus });
  const modal = (
    <div
      className="app-update-overlay"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="app-update-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        {...overflowMenuLayer("app-update")}
      >
        {children}
      </div>
    </div>
  );
  if (typeof document === "undefined") return modal;
  return createPortal(modal, document.body);
}

/** The one filled control on the title bar, with one soft glow when the update is new to this browser. */
function UpdateButton({ status, onOpen }: { status: AppUpdateStatus; onOpen: () => void }) {
  const { glowing, onGlowEnd } = useUpdateGlow(status);
  return (
    <button
      type="button"
      className={`meridian-app-update-pill${glowing ? " is-new" : ""}`}
      data-testid="meridian-app-update-pill"
      title={updateIndicatorTooltip(status)}
      onAnimationEnd={onGlowEnd}
      onClick={onOpen}
    >
      <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 4v11M7.5 10.5 12 15l4.5-4.5M5 20h14" />
      </svg>
      <span>Update available</span>
    </button>
  );
}

/**
 * The title bar's update button, shown only when the selected channel has an update. It also hosts
 * the updater's dialogs, so there is exactly one of each however they were opened.
 */
export function AppUpdateTitlebarButton({
  controller = appUpdateController,
}: {
  controller?: AppUpdateController;
} = {}) {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const status = state.status;
  return (
    <>
      {status?.updateAvailable ? <UpdateButton status={status} onOpen={controller.openDialog} /> : null}
      {state.dialogOpen ? <AppUpdateDialog controller={controller} /> : null}
      {state.switchBackOpen ? <AppSwitchBackDialog controller={controller} /> : null}
    </>
  );
}

/**
 * Shown before anything restarts: current -> target, what happens next, which layers restart,
 * and the work in flight. Opening it refreshes against the remote.
 */
export function AppUpdateDialog({
  controller = appUpdateController,
}: {
  controller?: AppUpdateController;
} = {}) {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const cancelRef = useRef<HTMLButtonElement>(null);
  if (!state.dialogOpen || !state.status) return null;
  const status = state.status;
  const blockedByDirty = status.dirtyWorkingTree;
  const gone = !status.updateAvailable && !state.checking;

  return (
    <ModalFrame titleId="app-update-dialog-title" onClose={controller.closeDialog} initialFocus={cancelRef}>
      <header className="app-update-dialog-header">
        <h3 id="app-update-dialog-title">Update Meridian</h3>
        <span className="app-update-channel-chip">
          {status.channel === "stable" ? "Stable channel" : "Main channel"}
        </span>
      </header>

      <div className="app-update-version-compare" data-testid="app-update-compare">
        <div>
          <span className="app-update-compare-label">Running</span>
          <strong>{runningVersionLabel(status)}</strong>
        </div>
        <span className="app-update-compare-arrow" aria-hidden="true">→</span>
        <div>
          <span className="app-update-compare-label">Target</span>
          <strong>{formatTargetLabel(status)}</strong>
        </div>
      </div>

      <div className="app-update-section-block">
        <div className="app-update-block-title">What happens next</div>
        <ul className="app-update-list" data-testid="app-update-next">
          <li>{describeUpdateStep(status)}</li>
        </ul>
      </div>

      <div className="app-update-section-block">
        <div className="app-update-block-title">What restarts</div>
        <ul className="app-update-list" data-testid="app-update-restarts">
          {formatRestartList(status).map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      </div>

      <ActiveWorkNotice status={status} />

      {status.commitsLostByUpdate > 0 ? (
        <div className="app-update-notice is-warn" role="status">
          <strong>{plural(status.commitsLostByUpdate, "commit")} in the running app {status.commitsLostByUpdate === 1 ? "is" : "are"} not in {formatTargetLabel(status)}</strong>{" "}
          and will no longer be running after this update.
        </div>
      ) : null}

      {blockedByDirty ? (
        <div className="app-update-notice is-error" role="alert">
          <strong>Uncommitted local changes detected.</strong> Commit or stash your local edits before applying an update.
        </div>
      ) : null}

      {status.releaseNotes ? (
        <div className="app-update-section-block">
          <div className="app-update-block-title">
            {status.channel === "stable" ? "Release notes" : "Commits on main"}
          </div>
          <pre className="app-update-notes">{status.releaseNotes}</pre>
        </div>
      ) : null}

      {gone ? (
        <div className="app-update-notice is-warn" role="status">There is no longer an update on this channel.</div>
      ) : null}
      {state.error ? (
        <div className="app-update-notice is-error" role="alert">{state.error}</div>
      ) : null}

      <footer className="app-update-dialog-footer">
        {status.releaseUrl ? (
          <a className="app-update-link" href={status.releaseUrl} target="_blank" rel="noreferrer">
            View on GitHub
          </a>
        ) : <span />}
        <div className="app-update-dialog-actions">
          <button
            ref={cancelRef}
            type="button"
            className="app-update-btn"
            disabled={state.applying}
            onClick={() => controller.closeDialog()}
          >
            Cancel
          </button>
          <button
            type="button"
            className="app-update-btn is-primary"
            disabled={state.applying || state.checking || blockedByDirty || !status.updateAvailable}
            onClick={() => void controller.apply()}
          >
            {state.applying ? "Updating…" : state.checking ? "Checking…" : "Update now"}
          </button>
        </div>
      </footer>
    </ModalFrame>
  );
}

/** The label of the one action that moves the running app backwards. Never worded as an update. */
export function switchBackLabel(status: AppUpdateStatus): string | null {
  const back = status.switchBack;
  if (!back) return null;
  return `Switch back to ${back.tag} (removes ${back.commitsRemoved} newer ${back.commitsRemoved === 1 ? "commit" : "commits"} from the running app)`;
}

/** Its own confirmation for going back to the latest release; separate from the update dialog. */
export function AppSwitchBackDialog({
  controller = appUpdateController,
}: {
  controller?: AppUpdateController;
} = {}) {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const cancelRef = useRef<HTMLButtonElement>(null);
  if (!state.switchBackOpen || !state.status) return null;
  const status = state.status;
  const back = status.switchBack;

  return (
    <ModalFrame titleId="app-switch-back-dialog-title" onClose={controller.closeDialog} initialFocus={cancelRef}>
      <header className="app-update-dialog-header">
        <h3 id="app-switch-back-dialog-title">{back ? `Switch back to ${back.tag}` : "Switch back"}</h3>
        <span className="app-update-channel-chip is-warn">Not an update</span>
      </header>

      {back ? (
        <>
          <div className="app-update-version-compare" data-testid="app-switch-back-compare">
            <div>
              <span className="app-update-compare-label">Running</span>
              <strong>{runningVersionLabel(status)}</strong>
            </div>
            <span className="app-update-compare-arrow" aria-hidden="true">→</span>
            <div>
              <span className="app-update-compare-label">Going back to</span>
              <strong>Meridian {back.tag}</strong>
            </div>
          </div>
          <div className="app-update-notice is-warn" role="alert">
            <strong>This moves the running app backwards.</strong>{" "}
            {plural(back.commitsRemoved, "newer commit")} will no longer be running, including any fixes in {back.commitsRemoved === 1 ? "it" : "them"}.
            Nothing is deleted: {back.commitsRemoved === 1 ? "it stays" : "they stay"} on main, and the Main channel brings {back.commitsRemoved === 1 ? "it" : "them"} back.
          </div>
          <div className="app-update-section-block">
            <div className="app-update-block-title">What happens next</div>
            <ul className="app-update-list">
              <li>Checks out release {back.tag}, rebuilds what differs (UI, Bridge) and relaunches it</li>
              <li>A Runtime difference needs a manual Runtime restart, which closes open terminal tiles</li>
            </ul>
          </div>
          <ActiveWorkNotice status={status} />
        </>
      ) : (
        <div className="app-update-notice is-warn" role="status">
          The running build is not ahead of the latest release, so there is nothing to switch back to.
        </div>
      )}

      {status.dirtyWorkingTree ? (
        <div className="app-update-notice is-error" role="alert">
          <strong>Uncommitted local changes detected.</strong> Commit or stash your local edits first.
        </div>
      ) : null}
      {state.error ? (
        <div className="app-update-notice is-error" role="alert">{state.error}</div>
      ) : null}

      <footer className="app-update-dialog-footer">
        <span />
        <div className="app-update-dialog-actions">
          <button ref={cancelRef} type="button" className="app-update-btn" disabled={state.applying} onClick={() => controller.closeDialog()}>
            Cancel
          </button>
          <button
            type="button"
            className="app-update-btn is-danger"
            data-testid="app-switch-back-confirm"
            disabled={state.applying || state.checking || status.dirtyWorkingTree || !back}
            onClick={() => void controller.switchBack()}
          >
            {state.applying ? "Switching back…" : back ? `Switch back to ${back.tag}` : "Switch back"}
          </button>
        </div>
      </footer>
    </ModalFrame>
  );
}

function noUpdateText(status: AppUpdateStatus, channel: AppUpdateChannel): string {
  if (channel === "stable" && status.switchBack) {
    return `No update: this build is already ahead of the latest release, ${status.switchBack.tag}.`;
  }
  if (channel === "main" && status.commitsBehindMain > 0 && status.commitsAheadOfMain > 0) {
    return "No update: this build has commits that main does not, so main cannot be applied over it.";
  }
  return `Meridian is up to date on the ${channel === "stable" ? "Stable" : "Main"} channel.`;
}

/**
 * Settings -> Updates top section: Meridian App Updates (clearly separated
 * from CLI & Model updates below it).
 */
export function AppUpdateSection({
  controller = appUpdateController,
}: {
  controller?: AppUpdateController;
} = {}) {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  useEffect(() => {
    controller.startPolling();
  }, [controller]);

  const status = state.status;
  const channel: AppUpdateChannel = status?.channel ?? "stable";
  const busy = state.checking || state.switchingChannel || state.applying;
  const rows = status?.checkedAt ? [describeStablePosition(status), describeMainPosition(status)] : null;
  const backLabel = status ? switchBackLabel(status) : null;

  return (
    <section className="app-update-card" aria-labelledby="meridian-app-updates-heading" data-section="meridian-app">
      <div className="app-update-card-header">
        <div>
          <h3 id="meridian-app-updates-heading">Meridian App Updates</h3>
          <p className="app-update-card-sub">
            Updates Meridian itself — separate from AI CLI tools and model lists below.
          </p>
        </div>
        <span className="app-update-version-badge" data-testid="meridian-app-version">
          {runningVersionLabel(status)}
        </span>
      </div>

      <dl className="app-update-positions" data-testid="app-update-positions">
        {rows ? rows.map((row) => (
          <div key={row.label} className={`app-update-position${row.behind ? " is-behind" : ""}`}>
            <dt>{row.label}</dt>
            <dd>{row.detail}</dd>
          </div>
        )) : (
          <div className="app-update-position">
            <dt>Stable and Main</dt>
            <dd>{state.checking || state.loading ? "checking…" : "not checked yet"}</dd>
          </div>
        )}
      </dl>

      <div className="app-update-channel-row" role="radiogroup" aria-label="Meridian update channel">
        <span className="app-update-channel-label">Release channel</span>
        <div className="app-update-channel-pills">
          <button
            type="button"
            role="radio"
            aria-checked={channel === "stable"}
            className={`app-update-channel-btn${channel === "stable" ? " is-selected" : ""}`}
            disabled={busy}
            onClick={() => void controller.setChannel("stable")}
          >
            Stable <span className="app-update-channel-hint">(Recommended)</span>
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={channel === "main"}
            className={`app-update-channel-btn${channel === "main" ? " is-selected" : ""}`}
            disabled={busy}
            onClick={() => void controller.setChannel("main")}
          >
            Main <span className="app-update-channel-hint">(Latest commits)</span>
          </button>
        </div>
      </div>

      <div className="app-update-status-row">
        <div className="app-update-status-text" data-testid="app-update-status-text">
          {state.checking || state.switchingChannel ? (
            <span>Checking for Meridian updates…</span>
          ) : status?.updateAvailable ? (
            <span className="is-available">
              Update available: <strong>{formatTargetLabel(status)}</strong>
            </span>
          ) : status?.checkedAt ? (
            <span>{noUpdateText(status, channel)}</span>
          ) : (
            <span>Check for updates to compare against GitHub.</span>
          )}
        </div>
        <div className="app-update-status-actions">
          <button
            type="button"
            className="app-update-btn"
            disabled={busy}
            onClick={() => void controller.check()}
          >
            {state.checking ? "Checking…" : "Check now"}
          </button>
          {status?.updateAvailable ? (
            <button
              type="button"
              className="app-update-btn is-primary"
              disabled={busy}
              onClick={() => controller.openDialog()}
            >
              Update Meridian
            </button>
          ) : null}
        </div>
      </div>

      {backLabel ? (
        <div className="app-update-switch-back">
          <span className="app-update-switch-back-note">
            Going back to the latest release is not an update and is never offered as one.
          </span>
          <button
            type="button"
            className="app-update-btn is-danger"
            data-testid="app-switch-back"
            disabled={busy}
            onClick={() => controller.openSwitchBack()}
          >
            {backLabel}
          </button>
        </div>
      ) : null}

      {state.appliedMessage ? (
        <div className="app-update-notice is-success" role="status">{state.appliedMessage}</div>
      ) : null}
      {state.error && !state.dialogOpen && !state.switchBackOpen ? (
        <div className="app-update-notice is-error" role="alert">{state.error}</div>
      ) : null}
    </section>
  );
}
