import { useEffect, useRef, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useModalFocus } from "../components/useModalFocus";
import { overflowMenuLayer } from "../mc/overflowMenu";
import { readBuildInfo } from "../buildTag";
import { appUpdateController, type AppUpdateController } from "./controller";
import type { AppUpdateChannel, AppUpdateStatus } from "../transport/appUpdate";
import "./appUpdate.css";

export function formatCurrentVersionLabel(status: AppUpdateStatus | null): string {
  const fallback = readBuildInfo();
  if (!status) return fallback.version || "v0.2.0";
  const base = `v${status.currentVersion}`;
  if (status.channel === "main" && status.currentSha) {
    return `${base}-main (${status.currentSha})`;
  }
  return base;
}

export function formatTargetLabel(status: AppUpdateStatus): string {
  if (status.channel === "stable" && status.targetVersion) {
    return `v${status.targetVersion}`;
  }
  if (status.targetSha) {
    const commits = status.commitsBehind > 0 ? ` · ${status.commitsBehind} ${status.commitsBehind === 1 ? "commit" : "commits"}` : "";
    return `main (${status.targetSha})${commits}`;
  }
  return status.targetRef ?? "latest";
}

function formatRestartList(status: AppUpdateStatus): string[] {
  const items: string[] = [];
  if (status.willRestart.ui) items.push("Web UI rebuilds (reload page to pick up)");
  if (status.willRestart.bridge) items.push("Bridge server rebuilds and restarts automatically once idle");
  if (status.willRestart.runtime) items.push("Rust Runtime changed (manual Runtime restart needed — closes active terminal tiles)");
  if (items.length === 0) items.push("Repository files update with no service restart required");
  return items;
}

/**
 * Bright, unmistakable top-bar pill shown only when a Meridian app update is
 * available on the selected release channel. Clicking opens the pre-update dialog.
 */
export function AppUpdateTitlebarButton({
  controller = appUpdateController,
}: {
  controller?: AppUpdateController;
} = {}) {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);

  const status = state.status;
  if (!status?.updateAvailable) return null;

  const target = formatTargetLabel(status);
  return (
    <>
      <button
        type="button"
        className="meridian-app-update-pill"
        data-testid="meridian-app-update-pill"
        title={`Update Meridian to ${target} (${status.channel} channel)`}
        onClick={() => controller.openDialog()}
      >
        <svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 4v11M7.5 10.5 12 15l4.5-4.5M5 20h14" />
        </svg>
        <span>Update Meridian</span>
      </button>
      {state.dialogOpen ? <AppUpdateDialog controller={controller} /> : null}
    </>
  );
}

/**
 * Pre-update confirmation dialog (rendered in a portal so it clears Titlebar
 * stacking contexts). Shows current -> target, what restarts, and active work.
 */
export function AppUpdateDialog({
  controller = appUpdateController,
}: {
  controller?: AppUpdateController;
} = {}) {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useModalFocus<HTMLDivElement>({
    active: state.dialogOpen,
    onClose: controller.closeDialog,
    initialFocus: cancelRef,
  });

  if (!state.dialogOpen || !state.status) return null;
  const status = state.status;
  const restartItems = formatRestartList(status);
  const blockedByDirty = status.dirtyWorkingTree;

  const modal = (
    <div
      className="app-update-overlay"
      onClick={(event) => {
        if (event.target === event.currentTarget) controller.closeDialog();
      }}
    >
      <div
        ref={dialogRef}
        className="app-update-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="app-update-dialog-title"
        {...overflowMenuLayer("app-update")}
      >
        <header className="app-update-dialog-header">
          <h3 id="app-update-dialog-title">Update Meridian</h3>
          <span className="app-update-channel-chip">
            {status.channel === "stable" ? "Stable channel" : "Main channel"}
          </span>
        </header>

        <div className="app-update-version-compare">
          <div>
            <span className="app-update-compare-label">Installed</span>
            <strong>{formatCurrentVersionLabel(status)}</strong>
          </div>
          <span className="app-update-compare-arrow" aria-hidden="true">→</span>
          <div>
            <span className="app-update-compare-label">Target</span>
            <strong>{formatTargetLabel(status)}</strong>
          </div>
        </div>

        <div className="app-update-section-block">
          <div className="app-update-block-title">What happens next</div>
          <ul className="app-update-list">
            <li>
              {status.channel === "stable"
                ? `Checks out release tag ${status.targetRef ?? formatTargetLabel(status)}`
                : "Fast-forwards your local main branch to origin/main"}
            </li>
            {restartItems.map((line, i) => (
              <li key={i}>{line}</li>
            ))}
          </ul>
        </div>

        {status.activeWork > 0 ? (
          <div className="app-update-notice is-warn" role="status">
            <strong>{status.activeWork} active {status.activeWork === 1 ? "run" : "runs"} in progress.</strong>{" "}
            Code will pull and build now, and Bridge restart will wait automatically until active chat/review turns finish.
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
              {status.channel === "stable" ? "Release notes" : "Recent commits on main"}
            </div>
            <pre className="app-update-notes">{status.releaseNotes}</pre>
          </div>
        ) : null}

        {state.error ? (
          <div className="app-update-notice is-error" role="alert">{state.error}</div>
        ) : null}

        <footer className="app-update-dialog-footer">
          {status.releaseUrl ? (
            <a
              className="app-update-link"
              href={status.releaseUrl}
              target="_blank"
              rel="noreferrer"
            >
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
              disabled={state.applying || blockedByDirty}
              onClick={() => void controller.apply()}
            >
              {state.applying ? "Updating…" : "Update now"}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );

  if (typeof document === "undefined") return modal;
  return createPortal(modal, document.body);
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
          {formatCurrentVersionLabel(status)}
        </span>
      </div>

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
        <div className="app-update-status-text">
          {state.checking || state.switchingChannel ? (
            <span>Checking for Meridian updates…</span>
          ) : status?.updateAvailable ? (
            <span className="is-available">
              Update available: <strong>{formatTargetLabel(status)}</strong>
            </span>
          ) : status?.checkedAt ? (
            <span>Meridian is up to date on the {channel} channel.</span>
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

      {state.appliedMessage ? (
        <div className="app-update-notice is-success" role="status">{state.appliedMessage}</div>
      ) : null}
      {state.error ? (
        <div className="app-update-notice is-error" role="alert">{state.error}</div>
      ) : null}

      {state.dialogOpen ? <AppUpdateDialog controller={controller} /> : null}
    </section>
  );
}
