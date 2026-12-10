import type { Project } from "./projectModel";
import type { WorkerSeatLite } from "./builderFolders";
import type { ProfileListItem } from "../transport/profiles";

export type DefaultFleetServices = {
  call: (command: string, args: Record<string, unknown>) => Promise<unknown>;
  operationId: () => string;
};

export type DefaultFleetProgress = {
  phase?: "creating" | "opening";
  index?: number;
  total?: number;
  profileId?: string;
  harness?: string;
  label?: string;
  workerLabel?: string;
};

type AddWorkerResult = { worker?: { id?: string } };

function hasProfileSeat(
  worker: WorkerSeatLite,
  profile: ProfileListItem,
): boolean {
  if (worker.lastProfileId === profile.id) return true;
  return !worker.lastProfileId && worker.harness === profile.harness && worker.model === profile.model;
}

function computeNextWorkerNumber(existingWorkers: WorkerSeatLite[]): number {
  const used = new Set<number>();
  for (const w of existingWorkers) {
    if (typeof w.number === "number" && Number.isInteger(w.number)) {
      used.add(w.number);
    }
    const labelMatch = typeof w.label === "string" ? w.label.match(/^Worker\s+(\d+)$/i) : null;
    if (labelMatch) used.add(Number(labelMatch[1]));
    const idMatch = typeof w.id === "string" ? w.id.match(/(?:^|[-_])w(\d+)$/i) : null;
    if (idMatch) used.add(Number(idMatch[1]));
  }
  let n = 1;
  while (used.has(n)) n++;
  return n;
}

/** Ensure the configured profile fleet has one prepared seat per profile. */
export async function fillDefaultFleet({
  project,
  profiles,
  defaultFleet,
  services,
  onProgress,
}: {
  project: Project;
  profiles: readonly ProfileListItem[];
  defaultFleet: readonly string[];
  services: DefaultFleetServices;
  onProgress?: (step: DefaultFleetProgress) => void;
}): Promise<{ created: string[]; skipped: string[]; error?: string }> {
  const created: string[] = [];
  const skipped: string[] = [];
  const workers = Array.isArray(project.workers) ? [...project.workers] : [];

  const toCreate: ProfileListItem[] = [];
  for (const profileId of defaultFleet) {
    const profile = profiles.find((candidate) => candidate.id === profileId);
    if (!profile) continue;
    if (workers.some((worker) => hasProfileSeat(worker, profile))) continue;
    toCreate.push(profile);
  }
  const total = toCreate.length;
  let stepIndex = 0;

  for (const profileId of defaultFleet) {
    const profile = profiles.find((candidate) => candidate.id === profileId);
    if (!profile) {
      console.warn(`[default fleet] unknown profile: ${profileId}`);
      skipped.push(profileId);
      continue;
    }
    if (workers.some((worker) => hasProfileSeat(worker, profile))) {
      skipped.push(profileId);
      continue;
    }

    stepIndex++;
    const nextNum = computeNextWorkerNumber(workers);
    onProgress?.({
      phase: "creating",
      index: stepIndex,
      total,
      profileId: profile.id,
      harness: profile.harness,
      label: profile.label,
      workerLabel: `Worker ${nextNum}`,
    });

    try {
      const added = await services.call("add_worker", {
        operationId: services.operationId(),
        projectFolder: project.folder,
        harness: profile.harness,
        model: profile.model,
      }) as AddWorkerResult;
      const seatId = added.worker?.id;
      if (!seatId) throw new Error("add_worker did not return a worker id");
      await services.call("prepare_worker", {
        projectFolder: project.folder,
        seatId,
        profileId: profile.id,
      });
      created.push(profileId);
      workers.push({
        id: seatId,
        number: nextNum,
        label: `Worker ${nextNum}`,
        harness: profile.harness,
        model: profile.model,
        lastProfileId: profile.id,
      });
    } catch (error) {
      return {
        created,
        skipped,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  onProgress?.({
    phase: "opening",
    total: workers.length,
    index: total,
  });

  return { created, skipped };
}
