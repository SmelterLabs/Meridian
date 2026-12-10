import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  effortOptionsForModel,
  isModelSelectable,
  MODEL_DEFAULTS_BASELINE,
  normalizePersistedModel,
  type ModelDefaultsHarness,
} from "./model-defaults-policy.js";
import type {
  FleetInventory,
  ModelChangeReport,
  ModelSelectionInput,
  ModelSupersession,
} from "./model-fleet-types.js";
import { ProfilesStore, type Profile, type ProfilesDocument } from "./profiles.js";
import {
  RegistryWriter,
  type ProjectEntry,
  type WorkerSeat,
} from "./registry-writer.js";

export const MODEL_CHANGES_FILENAME = "model-changes.json";
export const MODEL_CHANGES_CAP = 50;

export type ModelChangeErrorCode = "model_not_selectable" | "effort_not_supported";

export interface ModelChangeTypedError {
  readonly code: ModelChangeErrorCode;
}

export class ModelChangeApplyError extends Error {
  readonly code: ModelChangeErrorCode;
  constructor(code: ModelChangeErrorCode, message: string) {
    super(message);
    this.name = "ModelChangeApplyError";
    this.code = code;
  }
}

export class ModelChangesPartialWriteError extends Error {
  readonly store: "registry";
  readonly causeError: unknown;
  constructor(message: string, causeError: unknown) {
    super(message);
    this.name = "ModelChangesPartialWriteError";
    this.store = "registry";
    this.causeError = causeError;
  }
}

export interface PlanModelChangesInput {
  readonly profiles: ProfilesDocument;
  readonly projects: readonly ProjectEntry[];
  readonly supersessions: readonly ModelSupersession[];
  readonly setDefault: ModelSelectionInput | null;
  readonly inventory: FleetInventory;
  readonly at: string;
}

export interface PlanModelChangesSuccess {
  readonly profiles: ProfilesDocument;
  readonly projects: ProjectEntry[];
  readonly report: ModelChangeReport[];
}

export type PlanModelChangesResult = PlanModelChangesSuccess | ModelChangeTypedError;

export interface ModelChangesDeps {
  readonly appDataDir: string;
  readonly profilesStore: ProfilesStore;
  readonly registryWriter: RegistryWriter;
}

export interface CommitModelChangesRequest {
  readonly supersessions: readonly ModelSupersession[];
  readonly setDefault: ModelSelectionInput | null;
  readonly inventory: FleetInventory;
  readonly at: string;
}

interface WorkerStep {
  readonly harness: ModelDefaultsHarness;
  readonly fromNormalized: string;
  readonly to: string;
  readonly reason: ModelChangeReport["reason"];
  readonly reportFrom: string;
}

function normalized(harness: ModelDefaultsHarness, model: string): string {
  return normalizePersistedModel(harness, model);
}

function workerHarness(worker: WorkerSeat): string {
  return typeof worker.harness === "string" ? worker.harness.trim().toLowerCase() : "";
}

function cloneProfiles(doc: ProfilesDocument): Profile[] {
  return doc.profiles.map((p) => ({
    ...p,
    capabilities: [...p.capabilities],
    limits: { ...p.limits },
  }));
}

function cloneProjects(projects: readonly ProjectEntry[]): ProjectEntry[] {
  return projects.map((entry) => ({
    ...entry,
    ...(entry.fleet_order ? { fleet_order: [...entry.fleet_order] } : {}),
    ...(entry.fleet_disabled ? { fleet_disabled: [...entry.fleet_disabled] } : {}),
    workers: (entry.workers ?? []).map((w) => ({ ...w })),
    ...(entry.seat_eligibility
      ? { seat_eligibility: entry.seat_eligibility.map((s) => ({ ...s })) }
      : {}),
  }));
}

function defaultProfileIndex(profiles: readonly Profile[], harness: ModelDefaultsHarness): number {
  const byId = profiles.findIndex((p) => p.id === harness);
  if (byId >= 0) return byId;
  return profiles.findIndex((p) => p.harness === harness);
}

function addReport(
  reports: ModelChangeReport[],
  entry: ModelChangeReport,
): void {
  if (entry.profiles === 0 && entry.workers === 0) return;
  const existing = reports.find(
    (r) => r.harness === entry.harness && r.from === entry.from && r.to === entry.to && r.reason === entry.reason,
  );
  if (existing) {
    // Replace the merged line (reports are readonly-shaped objects by convention).
    const idx = reports.indexOf(existing);
    reports[idx] = {
      ...existing,
      profiles: existing.profiles + entry.profiles,
      workers: existing.workers + entry.workers,
    };
    return;
  }
  reports.push(entry);
}

/** Apply worker steps to a project list in place (used on copies / fresh rmw lists). Returns per-step worker counts. */
function applyWorkerSteps(projects: ProjectEntry[], steps: readonly WorkerStep[]): number[] {
  const counts = steps.map(() => 0);
  steps.forEach((step, stepIndex) => {
    for (const entry of projects) {
      for (const worker of entry.workers ?? []) {
        if (workerHarness(worker) !== step.harness) continue;
        if (typeof worker.model !== "string") continue;
        if (normalized(step.harness, worker.model) !== step.fromNormalized) continue;
        if (worker.model === step.to) continue;
        worker.model = step.to;
        counts[stepIndex] = (counts[stepIndex] ?? 0) + 1;
      }
    }
  });
  return counts;
}

export function planModelChanges(input: PlanModelChangesInput): PlanModelChangesResult {
  const { inventory, at } = input;

  if (input.setDefault !== null) {
    const { harness, model, effort } = input.setDefault;
    if (!isModelSelectable(harness, model, inventory)) {
      return { code: "model_not_selectable" };
    }
    if (!effortOptionsForModel(harness, model, inventory).includes(effort)) {
      return { code: "effort_not_supported" };
    }
  }

  const profiles = cloneProfiles(input.profiles);
  const projects = cloneProjects(input.projects);
  const reports: ModelChangeReport[] = [];
  const workerSteps: WorkerStep[] = [];

  // 1. Supersessions first.
  for (const sup of input.supersessions) {
    const harness = sup.harness;
    const fromNorm = normalized(harness, sup.from);
    const toNorm = normalized(harness, sup.to);
    if (fromNorm === toNorm) continue;
    let profileCount = 0;
    for (let i = 0; i < profiles.length; i++) {
      const profile = profiles[i]!;
      if (profile.harness !== harness) continue;
      if (normalized(harness, profile.model) !== fromNorm) continue;
      const efforts = effortOptionsForModel(harness, sup.to, inventory);
      let effort = profile.effort;
      if (effort !== null && !efforts.includes(effort)) {
        effort = efforts[0] ?? effort;
      }
      profiles[i] = { ...profile, model: sup.to, effort };
      profileCount += 1;
    }
    workerSteps.push({ harness, fromNormalized: fromNorm, to: sup.to, reason: "superseded", reportFrom: sup.from });
    const workerCounts = applyWorkerSteps(projects, [workerSteps[workerSteps.length - 1]!]);
    addReport(reports, {
      harness,
      from: sup.from,
      to: sup.to,
      reason: "superseded",
      profiles: profileCount,
      workers: workerCounts[0] ?? 0,
      at,
    });
  }

  // 2. Default change, against the post-supersession state.
  if (input.setDefault !== null) {
    const { harness, model, effort } = input.setDefault;
    const idx = defaultProfileIndex(profiles, harness);
    const previousModel = idx >= 0
      ? normalized(harness, profiles[idx]!.model)
      : normalized(harness, MODEL_DEFAULTS_BASELINE[harness].worker.model);
    const profileChanged = idx >= 0 && (profiles[idx]!.model !== model || profiles[idx]!.effort !== effort);
    if (idx >= 0 && profileChanged) {
      profiles[idx] = { ...profiles[idx]!, model, effort };
    }
    let workerCount = 0;
    if (normalized(harness, model) !== previousModel) {
      const step: WorkerStep = { harness, fromNormalized: previousModel, to: model, reason: "default-changed", reportFrom: previousModel };
      workerSteps.push(step);
      workerCount = applyWorkerSteps(projects, [step])[0] ?? 0;
    }
    if (profileChanged || workerCount > 0) {
      // For an effort-only change from==to on the line; the profile count shows it.
      addReport(reports, {
        harness,
        from: previousModel,
        to: model,
        reason: "default-changed",
        profiles: profileChanged ? 1 : 0,
        workers: workerCount,
        at,
      });
    }
  }

  return {
    profiles: { revision: input.profiles.revision, profiles, defaultFleet: [...input.profiles.defaultFleet] },
    projects,
    report: reports,
  };
}

function isTypedError(result: PlanModelChangesResult): result is ModelChangeTypedError {
  return "code" in result;
}

async function writeChangesLog(appDataDir: string, report: readonly ModelChangeReport[]): Promise<void> {
  const existing = await readModelChanges({ appDataDir });
  const next = [...report, ...existing].slice(0, MODEL_CHANGES_CAP);
  const filePath = join(appDataDir, MODEL_CHANGES_FILENAME);
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${Date.now()}.${Math.random().toString(36).slice(2)}`;
  try {
    await writeFile(tmpPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    await rename(tmpPath, filePath);
  } catch (err) {
    try { await unlink(tmpPath); } catch { /* tmp may not exist */ }
    throw err;
  }
}

export async function readModelChanges(
  deps: Pick<ModelChangesDeps, "appDataDir">,
): Promise<ModelChangeReport[]> {
  let raw: string;
  try {
    raw = await readFile(join(deps.appDataDir, MODEL_CHANGES_FILENAME), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: ModelChangeReport[] = [];
  for (const item of parsed) {
    if (
      item !== null && typeof item === "object" &&
      typeof (item as ModelChangeReport).harness === "string" &&
      typeof (item as ModelChangeReport).from === "string" &&
      typeof (item as ModelChangeReport).to === "string" &&
      ((item as ModelChangeReport).reason === "superseded" || (item as ModelChangeReport).reason === "default-changed") &&
      typeof (item as ModelChangeReport).profiles === "number" &&
      typeof (item as ModelChangeReport).workers === "number" &&
      typeof (item as ModelChangeReport).at === "string"
    ) {
      out.push(item as ModelChangeReport);
      if (out.length >= MODEL_CHANGES_CAP) break;
    }
  }
  return out;
}

/**
 * Re-derive the worker steps a plan would take, for re-applying to a fresh
 * registry list inside the registry writer's read-modify-write.
 */
function workerStepsForRequest(
  profilesBefore: ProfilesDocument,
  request: CommitModelChangesRequest,
): WorkerStep[] {
  const steps: WorkerStep[] = [];
  // Simulate profile models to find the default's post-supersession previous model.
  const models = new Map<string, string>();
  for (const p of profilesBefore.profiles) models.set(p.id, p.model);
  // Track per-harness current default model (id==harness else first on harness).
  const currentDefaultModel = (harness: ModelDefaultsHarness): string | undefined => {
    const byId = profilesBefore.profiles.find((p) => p.id === harness);
    const chosen = byId ?? profilesBefore.profiles.find((p) => p.harness === harness);
    if (!chosen) return MODEL_DEFAULTS_BASELINE[harness].worker.model;
    return models.get(chosen.id) ?? chosen.model;
  };
  for (const sup of request.supersessions) {
    const fromNorm = normalized(sup.harness, sup.from);
    if (fromNorm === normalized(sup.harness, sup.to)) continue;
    steps.push({ harness: sup.harness, fromNormalized: fromNorm, to: sup.to, reason: "superseded", reportFrom: sup.from });
    for (const p of profilesBefore.profiles) {
      if (p.harness !== sup.harness) continue;
      const cur = models.get(p.id) ?? p.model;
      if (normalized(sup.harness, cur) === fromNorm) models.set(p.id, sup.to);
    }
  }
  if (request.setDefault !== null) {
    const { harness, model } = request.setDefault;
    const prev = currentDefaultModel(harness);
    if (prev !== undefined && normalized(harness, model) !== normalized(harness, prev)) {
      steps.push({ harness, fromNormalized: normalized(harness, prev), to: model, reason: "default-changed", reportFrom: normalized(harness, prev) });
    }
  }
  return steps;
}

export async function commitModelChanges(
  deps: ModelChangesDeps,
  request: CommitModelChangesRequest,
): Promise<ModelChangeReport[]> {
  const profilesDoc = await deps.profilesStore.getDocument();

  // Read the registry file the writer points at, without writing: routing a
  // pure read through rmw would persist load migrations and break the
  // no-op-writes-nothing rule. The write below still goes through rmw.
  const rawRegistry = await readFile(deps.registryWriter.registryPath, "utf8");
  let parsedRegistry: unknown;
  try {
    parsedRegistry = JSON.parse(rawRegistry);
  } catch {
    throw new Error(`Project registry at ${deps.registryWriter.registryPath} is not valid JSON.`);
  }
  if (!Array.isArray(parsedRegistry)) throw new Error("registry is not a project list");
  const projectsSnapshot = cloneProjects(parsedRegistry as ProjectEntry[]);

  const planned = planModelChanges({
    profiles: profilesDoc,
    projects: projectsSnapshot,
    supersessions: request.supersessions,
    setDefault: request.setDefault,
    inventory: request.inventory,
    at: request.at,
  });
  if (isTypedError(planned)) {
    throw new ModelChangeApplyError(
      planned.code,
      planned.code === "model_not_selectable"
        ? `Model is not selectable for this harness: ${request.setDefault?.model ?? ""}`
        : `Effort is not supported for this model: ${request.setDefault?.effort ?? ""}`,
    );
  }
  if (planned.report.length === 0) return [];

  const steps = workerStepsForRequest(profilesDoc, request);

  // First write: profiles, through the revisioned save.
  await deps.profilesStore.save(
    planned.profiles.profiles,
    profilesDoc.revision,
    planned.profiles.defaultFleet,
    request.inventory,
  );

  // Second write: registry, through read-modify-write, re-applying the steps
  // to whatever is on disk now so a concurrent change is not clobbered. With
  // no worker steps there is nothing for the registry, so skip it entirely.
  if (steps.length > 0) {
    try {
      await deps.registryWriter.rmw((list) => {
        // Mutate only the changed worker.model values on the list rmw handed
        // us; cloning would add a workers: [] key to projects that had none.
        applyWorkerSteps(list, steps);
        return { list, result: undefined };
      });
    } catch (err) {
      throw new ModelChangesPartialWriteError(
        `Model changes were saved to profiles, but the registry write failed; the registry store is behind the profiles store: ${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    }
  }

  await writeChangesLog(deps.appDataDir, planned.report);
  return planned.report;
}
