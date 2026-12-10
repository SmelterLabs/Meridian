import { useEffect, useSyncExternalStore } from "react";
import { CliUpdatesBody } from "../cliUpdates/CliUpdatesPanel";
import { cliUpdatesController, type CliUpdatesController } from "../cliUpdates/controller";
import { formatModelDisplayName } from "../mc/modelDisplayName";
import { harnessDisplayName } from "../settings/harnessDisplayName";
import { chatEffortOptions, type EffortOption } from "../settings/effortOptions";
import { fleetController, type FleetViewState } from "./controller";
import { olderModelTilesFromRoster } from "./openTiles";
import { getCachedSeatRoster, subscribeSeatRoster } from "../mc/seatPresentation";
import {
  isModelFleetHarness,
  type HarnessInventory,
  type InventoryModel,
  type ModelChangeReport,
  type ModelDefaultsHarness,
  type ModelFleetSnapshot,
  type ModelSelectionInput,
} from "../transport/modelFleet";
import "../cliUpdates/cliUpdates.css";
import "./fleet.css";

export interface FleetControllerApi {
  getSnapshot: () => FleetViewState;
  subscribe: (listener: () => void) => () => void;
  open: () => void;
  close: () => void;
  refresh: () => void;
  setDefault: (input: ModelSelectionInput) => void;
}

const EFFORT_LABELS: Record<string, string> = {
  none: "None", minimal: "Minimal", low: "Low", medium: "Medium", high: "High",
  xhigh: "Extra high", max: "Max", ultra: "Ultra",
};

function effortLabel(id: string): string {
  return EFFORT_LABELS[id] ?? id;
}

function modelOptionLabel(harness: ModelDefaultsHarness, model: InventoryModel): string {
  return formatModelDisplayName(model.id, {
    provider: harness,
    preferredLabel: model.label,
    includeFamilyPrefix: false,
  });
}

function effortChoices(harness: ModelDefaultsHarness, model: InventoryModel | undefined, savedEffort: string): EffortOption[] {
  if (model?.efforts && model.efforts.length > 0) {
    return model.efforts.map((id) => ({ id, label: effortLabel(id) }));
  }
  const fallback = chatEffortOptions(harness, model?.id);
  if (fallback.length > 0) return fallback;
  return savedEffort ? [{ id: savedEffort, label: effortLabel(savedEffort) }] : [];
}

function withSavedEffort(choices: readonly EffortOption[], savedEffort: string): EffortOption[] {
  if (!savedEffort || choices.some((option) => option.id === savedEffort)) return [...choices];
  return [...choices, { id: savedEffort, label: effortLabel(savedEffort) }];
}

function countLabel(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function changeSentence(change: ModelChangeReport): string {
  const fromLabel = formatModelDisplayName(change.from, { provider: change.harness, includeFamilyPrefix: false });
  const toLabel = formatModelDisplayName(change.to, { provider: change.harness, includeFamilyPrefix: false });
  return `${harnessDisplayName(change.harness)}: ${fromLabel} replaced by ${toLabel} (${countLabel(change.profiles, "profile", "profiles")}, ${countLabel(change.workers, "worker", "workers")})`;
}

function formatRefreshedAt(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString();
}

function harnessIds(data: ModelFleetSnapshot): ModelDefaultsHarness[] {
  return Object.keys(data.harnesses).filter(isModelFleetHarness);
}

function DefaultRow({
  harness, inventory, saved, locked, onSave,
}: {
  harness: ModelDefaultsHarness;
  inventory: HarnessInventory;
  saved: { model: string; effort: string };
  locked: boolean;
  onSave: (input: ModelSelectionInput) => void;
}) {
  const name = harnessDisplayName(harness);
  const selected = inventory.models.find((model) => model.id === saved.model);
  const efforts = withSavedEffort(effortChoices(harness, selected, saved.effort), saved.effort);
  const modelText = selected
    ? modelOptionLabel(harness, selected)
    : modelOptionLabel(harness, { id: saved.model, label: saved.model, efforts: null });
  const effortText = efforts.find((option) => option.id === saved.effort)?.label ?? effortLabel(saved.effort);
  const choices = inventory.models.some((model) => model.id === saved.model)
    ? inventory.models
    : [...inventory.models, { id: saved.model, label: saved.model, efforts: null }];
  const saveModel = (modelId: string) => {
    const next = inventory.models.find((model) => model.id === modelId);
    const nextEfforts = effortChoices(harness, next, saved.effort);
    const effort = nextEfforts.some((option) => option.id === saved.effort) ? saved.effort : (nextEfforts[0]?.id ?? saved.effort);
    onSave({ harness, model: modelId, effort });
  };
  return (
    <li className="cli-updates-row" data-harness={harness} aria-busy={locked}>
      <div className="cli-updates-row-heading"><strong>{name}</strong></div>
      <div className="cli-updates-row-heading">
        <span>Model</span>
        {inventory.models.length > 1 ? (
          <select className="fleet-select" aria-label={`${name} model`} disabled={locked} value={saved.model} onChange={(event) => saveModel(event.target.value)}>
            {choices.map((model) => <option key={model.id} value={model.id}>{modelOptionLabel(harness, model)}</option>)}
          </select>
        ) : <span>{inventory.models.length === 0 ? "No models" : modelText}</span>}
      </div>
      <div className="cli-updates-row-heading">
        <span>Effort</span>
        {efforts.length > 1 ? (
          <select className="fleet-select" aria-label={`${name} effort`} disabled={locked} value={saved.effort} onChange={(event) => onSave({ harness, model: saved.model, effort: event.target.value })}>
            {efforts.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
          </select>
        ) : <span>{effortText}</span>}
      </div>
    </li>
  );
}

function FleetWindow({
  state, controller, cliUpdates, olderTiles,
}: {
  state: FleetViewState;
  controller: FleetControllerApi;
  cliUpdates: CliUpdatesController;
  olderTiles: readonly string[];
}) {
  const data = state.data;
  const changes = data?.lastChanges ?? [];
  const save = (input: ModelSelectionInput) => {
    if (state.pending || state.savingHarness) return;
    controller.setDefault(input);
  };
  return (
    <div className="fleet-sections">
      <section className="fleet-section" aria-labelledby="fleet-update-heading">
        <h3 id="fleet-update-heading">Update CLIs</h3>
        <CliUpdatesBody controller={cliUpdates} />
      </section>
      <section className="cli-updates fleet-section" aria-busy={state.pending} aria-labelledby="fleet-models-heading" data-section="models">
        <h3 id="fleet-models-heading">Models</h3>
        <div className="cli-updates-actions">
          <button type="button" className="mc-insight-button" disabled={state.pending || state.savingHarness !== null} onClick={controller.refresh}>Refresh models</button>
        </div>
        <p>{data?.refreshedAt ? <time dateTime={data.refreshedAt}>{formatRefreshedAt(data.refreshedAt)}</time> : "Never refreshed"}</p>
        {state.pending ? <p role="status">Updating the model list…</p> : null}
        {state.savingHarness ? <p role="status">Saving the {harnessDisplayName(state.savingHarness)} default…</p> : null}
        {state.error ? <p role="alert" className="cli-updates-error">{state.error}</p> : null}
        <ul className="cli-updates-rows">
          {data ? harnessIds(data).map((harness) => {
            const inventory = data.harnesses[harness];
            return (
              <li key={harness} className="cli-updates-row">
                <div className="cli-updates-row-heading">
                  <strong>{harnessDisplayName(harness)}</strong>
                  <span>{countLabel(inventory.models.length, "model", "models")}</span>
                  <span>{inventory.source === "live" ? "From the CLI" : "Built-in list"}</span>
                </div>
                {inventory.error ? <p className="cli-updates-secondary">{inventory.error}</p> : null}
              </li>
            );
          }) : null}
        </ul>
        <h4>Last changes</h4>
        {changes.length === 0 ? <p>No changes yet</p> : (
          <ul className="cli-updates-rows">
            {changes.map((change, index) => <li key={`${change.harness}-${change.at}-${index}`}>{changeSentence(change)}</li>)}
          </ul>
        )}
      </section>
      <section className="cli-updates fleet-section" aria-busy={state.savingHarness !== null} aria-labelledby="fleet-defaults-heading" data-section="defaults">
        <h3 id="fleet-defaults-heading">Defaults</h3>
        <ul className="cli-updates-rows">
          {data ? harnessIds(data).map((harness) => (
            <DefaultRow
              key={harness}
              harness={harness}
              inventory={data.harnesses[harness]}
              saved={data.defaults[harness]}
              locked={state.pending || state.savingHarness === harness}
              onSave={save}
            />
          )) : null}
        </ul>
        <p className="cli-updates-scope">Workers on a harness's default follow it the next time their tile starts; workers set to another model keep it.</p>
        {olderTiles.map((line, index) => <p key={`${line}-${index}`} className="cli-updates-secondary">{line}</p>)}
      </section>
    </div>
  );
}

/** The Updates section, inline in the settings window: the Fleet window's content, opened on show and closed on hide. */
export function FleetSection({
  controller = fleetController,
  cliUpdates = cliUpdatesController,
}: {
  controller?: FleetControllerApi;
  cliUpdates?: CliUpdatesController;
} = {}) {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const roster = useSyncExternalStore(subscribeSeatRoster, getCachedSeatRoster, getCachedSeatRoster);
  const olderTiles = olderModelTilesFromRoster(roster);
  useEffect(() => {
    controller.open();
    return () => {
      controller.close();
      cliUpdates.close();
    };
  }, [controller, cliUpdates]);
  return <FleetWindow state={state} controller={controller} cliUpdates={cliUpdates} olderTiles={olderTiles} />;
}
