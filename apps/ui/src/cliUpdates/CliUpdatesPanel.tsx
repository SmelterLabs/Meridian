import { useEffect, useSyncExternalStore } from "react";
import { DismissiblePanel } from "../components/DismissiblePanel";
import { cliUpdatesController, type CliUpdatesController } from "./controller";
import type { CliUpdateState } from "../transport/cliUpdates";
import "./cliUpdates.css";

const labels: Record<CliUpdateState, string> = {
  ready: "Ready to update", updated: "Updated", current: "No version change", busy: "In use",
  unsupported: "Unsupported", missing: "Not installed", failed: "Failed", running: "Updating", queued: "Queued",
};

/** The Update CLIs section body. The Fleet window renders this; the old entry keeps its own dialog. */
export function CliUpdatesBody({ controller = cliUpdatesController }: { controller?: CliUpdatesController } = {}) {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const blocked = !controller.canRun();
  useEffect(() => {
    controller.open();
  }, [controller]);
  return (
    <section className="cli-updates" aria-busy={state.pending || state.mutationPending}>
      <p className="cli-updates-scope">Applies to all projects on this host, once per installation. Open tiles are skipped and keep running. New tile starts pause during an update; retry after it finishes. Close tiles, then Refresh versions to check availability.</p>
      <p className="cli-updates-scope">A CLI with open tiles is skipped; close its tiles and update again.</p>
      <div className="cli-updates-actions">
          <button type="button" className="mc-insight-button" disabled={state.pending || state.mutationPending || !!state.data?.running} onClick={controller.refresh}>Refresh versions</button>
          <button type="button" className="mc-insight-button" disabled={blocked || !state.data?.rows.some((row) => row.canUpdate)} onClick={() => controller.run()}>Update all</button>
        </div>
        {state.pending ? <p role="status">Reading installed versions and update status…</p> : null}
        {state.mutationPending ? <p role="status">Waiting for the Bridge. Closing this panel does not cancel the request.</p> : null}
        {state.error ? <div role="alert" className="cli-updates-error"><p>{state.error}</p>
          <button type="button" className="mc-insight-button" disabled={state.pending || state.mutationPending} onClick={controller.reconcile}>Reconcile status</button>
        </div> : null}
        {state.data && !state.trusted ? <p className="cli-updates-secondary">Availability is unverified. Updates stay disabled until status is confirmed.</p> : null}
        <ul className="cli-updates-rows">
          {state.data?.rows.map((row) => <li key={row.id} className="cli-updates-row">
            <div className="cli-updates-row-heading"><strong>{row.name}</strong><span>{row.updateAvailable && row.version && row.latestVersion ? `${row.version} → ${row.latestVersion}` : (row.version ?? "Unknown")}</span>
              <span className={`cli-updates-result${row.state === "failed" ? " is-failed" : ""}`}>{labels[row.state]}</span>
              <button type="button" className="mc-insight-button" aria-label={`${row.state === "failed" ? "Retry" : "Update"} ${row.name}`} disabled={blocked || !row.canUpdate} onClick={() => controller.run([row.id])}>{row.state === "failed" ? "Retry" : "Update"}</button>
            </div>
            <p>{row.detail}</p>
            <p className="cli-updates-secondary">{row.installation ?? "Installation path unknown"}</p>
            {row.activeSessions !== null ? <p className="cli-updates-secondary">Active tiles: {row.activeSessions}</p> : null}
          </li>)}
        </ul>
    </section>
  );
}

export function CliUpdatesEntry({ controller = cliUpdatesController }: { controller?: CliUpdatesController } = {}) {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  return <>
    <button type="button" className="atlas-titlebar-diagnostics" aria-haspopup="dialog" aria-expanded={state.open} onClick={controller.open}>
      Update CLIs
    </button>
    {state.open ? <DismissiblePanel title="Update CLIs" onClose={controller.close}>
      <CliUpdatesBody controller={controller} />
    </DismissiblePanel> : null}
  </>;
}
