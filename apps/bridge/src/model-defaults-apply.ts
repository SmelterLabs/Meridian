import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { replaceFileAtomic } from "./atomic-file.js";

import {
  effortOptionsForModel,
  isModelSelectable,
  normalizePersistedModel,
  type ModelDefaultsHarness,
} from "./model-defaults-policy.js";
import type {
  FleetInventory,
  ModelChangeReport,
  ModelSelectionInput,
  ModelSupersession,
} from "./model-fleet-types.js";
import { isLocalModel } from "../../../shared/local-model-id.js";
import { ProfilesStore, type Profile, type ProfilesDocument } from "./profiles.js";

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

export interface PlanModelChangesInput {
  readonly profiles: ProfilesDocument;
  readonly supersessions: readonly ModelSupersession[];
  readonly setDefault: ModelSelectionInput | null;
  /** `setDefault` names a model of a local server Meridian knows, so it need not be in the inventory. */
  readonly knownLocalModel?: boolean;
  readonly inventory: FleetInventory;
  readonly at: string;
}

export interface PlanModelChangesSuccess {
  readonly profiles: ProfilesDocument;
  readonly report: ModelChangeReport[];
}

export type PlanModelChangesResult = PlanModelChangesSuccess | ModelChangeTypedError;

export interface ModelChangesDeps {
  readonly appDataDir: string;
  readonly profilesStore: ProfilesStore;
}

export interface CommitModelChangesRequest {
  readonly supersessions: readonly ModelSupersession[];
  readonly setDefault: ModelSelectionInput | null;
  readonly knownLocalModel?: boolean;
  readonly inventory: FleetInventory;
  readonly at: string;
}

function normalized(harness: ModelDefaultsHarness, model: string): string {
  return normalizePersistedModel(harness, model);
}

function cloneProfiles(doc: ProfilesDocument): Profile[] {
  return doc.profiles.map((p) => ({
    ...p,
    capabilities: [...p.capabilities],
    limits: { ...p.limits },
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
  if (entry.profiles === 0) return;
  const existing = reports.find(
    (r) => r.harness === entry.harness && r.from === entry.from && r.to === entry.to && r.reason === entry.reason,
  );
  if (existing) {
    // Replace the merged line (reports are readonly-shaped objects by convention).
    const idx = reports.indexOf(existing);
    reports[idx] = {
      ...existing,
      profiles: existing.profiles + entry.profiles,
    };
    return;
  }
  reports.push(entry);
}

export function planModelChanges(input: PlanModelChangesInput): PlanModelChangesResult {
  const { inventory, at } = input;

  if (input.setDefault !== null) {
    const { harness, model, effort } = input.setDefault;
    if (!isModelSelectable(harness, model, inventory) && !(input.knownLocalModel && isLocalModel(harness, model))) {
      return { code: "model_not_selectable" };
    }
    if (!effortOptionsForModel(harness, model, inventory).includes(effort)) {
      return { code: "effort_not_supported" };
    }
  }

  const profiles = cloneProfiles(input.profiles);
  const reports: ModelChangeReport[] = [];

  // 1. Supersessions first. A local model is whatever its server holds: none replaces another.
  for (const sup of input.supersessions) {
    const harness = sup.harness;
    if (isLocalModel(harness, sup.from) || isLocalModel(harness, sup.to)) continue;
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
    addReport(reports, {
      harness,
      from: sup.from,
      to: sup.to,
      reason: "superseded",
      profiles: profileCount,
      at,
    });
  }

  // 2. Default change, against the post-supersession state.
  if (input.setDefault !== null) {
    const { harness, model, effort } = input.setDefault;
    const idx = defaultProfileIndex(profiles, harness);
    const profile = profiles[idx];
    if (profile && (profile.model !== model || profile.effort !== effort)) {
      const previousModel = normalized(harness, profile.model);
      profiles[idx] = { ...profile, model, effort };
      // For an effort-only change from==to on the line; the profile count shows it.
      addReport(reports, {
        harness,
        from: previousModel,
        to: model,
        reason: "default-changed",
        profiles: 1,
        at,
      });
    }
  }

  return {
    profiles: { revision: input.profiles.revision, profiles },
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
  const tmpPath = `${filePath}.tmp.${Date.now()}.${Math.random().toString(36).slice(2)}`;
  await replaceFileAtomic(filePath, `${JSON.stringify(next, null, 2)}\n`, { tmpPath, ensureDir: true });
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
      typeof (item as ModelChangeReport).at === "string"
    ) {
      const { harness, from, to, reason, profiles, at } = item as ModelChangeReport;
      if (profiles > 0) out.push({ harness, from, to, reason, profiles, at });
      if (out.length >= MODEL_CHANGES_CAP) break;
    }
  }
  return out;
}

export async function commitModelChanges(
  deps: ModelChangesDeps,
  request: CommitModelChangesRequest,
): Promise<ModelChangeReport[]> {
  const profilesDoc = await deps.profilesStore.getDocument();

  const planned = planModelChanges({
    profiles: profilesDoc,
    supersessions: request.supersessions,
    setDefault: request.setDefault,
    ...(request.knownLocalModel ? { knownLocalModel: true } : {}),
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

  await deps.profilesStore.save(
    planned.profiles.profiles,
    profilesDoc.revision,
    request.inventory,
  );

  await writeChangesLog(deps.appDataDir, planned.report);
  return planned.report;
}
