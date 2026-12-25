import { useEffect, useSyncExternalStore } from "react";
import { DismissiblePanel } from "../components/DismissiblePanel";
import { cliUpdatesController, type CliUpdatesController } from "./controller";
import type { CliUpdateRow, CliUpdateState } from "../transport/cliUpdates";
import "./cliUpdates.css";

const labels: Record<CliUpdateState, string> = {
  ready: "Ready to update", updated: "Updated", current: "No version change", busy: "In use", waiting: "Waiting to update",
  unsupported: "Unsupported", missing: "Not installed", failed: "Failed", running: "Updating", queued: "Queued",
};

/** Said once a CLI that is updated while in use has been updated: what the sessions still running have. */
export const KEEPS_OLD_VERSION = "Running sessions keep the old version until they are started again.";

/** What the row's button does: an update that has to wait for the CLI to be free says so. */
export function updateActionLabel(row: CliUpdateRow): string {
  const action = row.state === "failed" ? "Retry" : "Update";
  return row.whenFree ? `${action} when free` : action;
}

function statusLabel(row: CliUpdateRow): string {
  if (row.state === "ready" || row.state === "current" || row.state === "updated") {
    if (row.updateAvailable === false) return "Up to date";
    if (row.updateAvailable === true) return row.canUpdate && !row.whenFree ? labels.ready : "Update available";
    if (row.state === "ready") return "Latest version unknown";
  }
  return labels[row.state];
}

function versionLabel(row: CliUpdateRow): string {
  const version = (value: string) => /^\d/.test(value) ? `v${value}` : value;
  if (!row.version) return "Unknown";
  return row.updateAvailable === true && row.latestVersion
    ? `${version(row.version)} → ${version(row.latestVersion)}`
    : version(row.version);
}

/** The Update CLIs section body. The Fleet window renders this; the old entry keeps its own dialog. */
export function CliUpdatesBody({ controller = cliUpdatesController }: { controller?: CliUpdatesController } = {}) {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const blocked = !controller.canRun();
  const eligible = state.data?.rows.filter((row) => row.updateAvailable === true && row.canUpdate).map((row) => row.id) ?? [];
  useEffect(() => {
    controller.open();
  }, [controller]);
  return (
    <section className="cli-updates" aria-busy={state.pending || state.mutationPending}>
      <p className="cli-updates-scope">Updates apply to all projects on this computer. Nothing is closed or stopped for an update. Some tools are updated while they are in use: their running sessions keep the old version until they are started again. The others are updated at the first moment nothing is using them: press Update and Meridian waits for that moment. You can cancel the wait.</p>
      <div className="cli-updates-actions">
          <button type="button" className="mc-insight-button" disabled={state.pending || state.mutationPending || !!state.data?.running} onClick={controller.refresh}>Refresh versions</button>
          <button type="button" className="mc-insight-button" disabled={blocked || !eligible.length} onClick={() => controller.run(eligible)}>Update all</button>
        </div>
        {state.pending ? <p role="status">Reading installed versions and update status…</p> : null}
        {state.mutationPending ? <p role="status">Waiting for the Bridge. Closing this panel does not cancel the request.</p> : null}
        {state.error ? <div role="alert" className="cli-updates-error"><p>{state.error}</p>
          <button type="button" className="mc-insight-button" disabled={state.pending || state.mutationPending} onClick={controller.reconcile}>Reconcile status</button>
        </div> : null}
        {state.data && !state.trusted ? <p className="cli-updates-secondary">Availability is unverified. Updates stay disabled until status is confirmed.</p> : null}
        <ul className="cli-updates-rows">
          {state.data?.rows.map((row) => {
            const label = statusLabel(row);
            const action = updateActionLabel(row);
            return (
              <li key={row.id} className="cli-updates-row">
                <div className="cli-updates-row-heading">
                  <strong>{row.name}</strong>
                  <span>{versionLabel(row)}</span>
                  <span className={`cli-updates-result${row.state === "failed" ? " is-failed" : ""}`}>{label}</span>
                  {row.state === "waiting" ? (
                    <button type="button" className="mc-insight-button" aria-label={`Cancel the ${row.name} update`}
                      disabled={state.mutationPending} onClick={() => controller.cancel([row.id])}>
                      Cancel
                    </button>
                  ) : (
                    <button type="button" className="mc-insight-button" aria-label={`${action} ${row.name}`}
                      disabled={blocked || !eligible.includes(row.id)} onClick={() => controller.run([row.id])}>
                      {action}
                    </button>
                  )}
                </div>
                {row.detail && row.detail !== label && row.detail !== labels.ready ? <p>{row.detail}</p> : null}
                {row.blocker?.kind === "outside" && row.blocker.pid !== undefined ? <p className="cli-updates-secondary">Process ID {row.blocker.pid}</p> : null}
                {row.state === "failed" && row.installation && row.updateAvailable === undefined && (
                  <p className="cli-updates-secondary">Choose Refresh versions to check for a newer version before retrying.</p>
                )}
                <p className="cli-updates-secondary">{row.installation ?? "Installation path unknown"}</p>
                {row.activeSessions !== null ? <p className="cli-updates-secondary">Open terminal tiles: {row.activeSessions}</p> : null}
              </li>
            );
          })}
        </ul>
    </section>
  );
}

export function CliUpdatesEntry({ controller = cliUpdatesController }: { controller?: CliUpdatesController } = {}) {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  return <>
    <button type="button" className="meridian-titlebar-diagnostics" aria-haspopup="dialog" aria-expanded={state.open} onClick={controller.open}>
      Update CLIs
    </button>
    {state.open ? <DismissiblePanel title="Update CLIs" onClose={controller.close}>
      <CliUpdatesBody controller={controller} />
    </DismissiblePanel> : null}
  </>;
}
