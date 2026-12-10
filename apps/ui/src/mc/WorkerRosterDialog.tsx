import { useEffect, useState } from "react";
import { reloadProjectsBridge } from "../settings/bridgeClient";
import { harnessDisplayName } from "../settings/harnessDisplayName";
import { HarnessMark } from "../settings/harnessMarks";
import { getTransport } from "../transport";
import { normPath, type Project } from "./projectModel";
import { getProfiles, type ProfileListItem } from "../transport/profiles";
import { useModelCatalog } from "./harnesses";
import { catalogSelectionStatus, ProviderModelPicker } from "../models/ProviderModelPicker";
import type { Catalog } from "../models/catalogClient";
import {
  modelsForHarness,
  modelsForHarnessWithCatalog,
  type ModelOption,
} from "../models/registry";
import {
  accountLabel,
  accountsForHarness,
  defaultWorkerProfile,
  harnessHasAccounts,
  readSeatAccountId,
  resolveAccountId,
  writeSeatAccountId,
  type AccountOption,
} from "./accountChoice";
import {
  seatsFromListWorkersResult,
  type WorkerSeatLite,
} from "./builderFolders";
import {
  getCachedSeatRoster,
  proveFreshRetirement,
  resolveWorkerLaunch,
  seatRetirementBlocked,
  subscribeSeatRoster,
  type SeatRosterSnapshot,
} from "./seatPresentation";
import {
  TileAccountChip,
  getCachedUsageRoster,
  subscribeUsageRoster,
} from "./UsageStrip";
import { seatDisplay } from "./railLabel";
import { tileAccountForProfile } from "./usageRoster";
import {
  OVERFLOW_MENU_LABEL,
  overflowMenu,
  overflowMenuLayer,
  type OverflowAction,
} from "./overflowMenu";
import { useModalFocus } from "../components/useModalFocus";

type WorkerRegistryProject = Project & {
  key?: string;
  workers?: WorkerSeatLite[];
  nextWorkerNumber?: Record<string, number> | number;
  next_worker_number?: Record<string, number> | number;
};

export type WorkerPreview = {
  id: string;
  harness: string;
  number: number;
  label: string;
  folder: string;
  branch: string;
};

function workerNumberFromId(
  projectKey: string,
  harness: string,
  id: string | undefined,
): number | undefined {
  if (!id) return undefined;
  const base = `${projectKey}-${harness}`;
  if (id === base) return 1;
  if (!id.startsWith(base)) return undefined;
  const suffix = id.slice(base.length);
  return /^\d+$/.test(suffix) ? Number(suffix) : undefined;
}

/**
 * Read-only projection from the registry fields. The Bridge remains the
 * allocation authority; the confirmed add response is what the caller opens.
 *
 * Mirrors the Bridge rule (registry-writer `reserveWorkerNumber`): the LOWEST
 * free number wins, so a retired seat's number is recycled. "Free" here means
 * no registry row holds the number or the derived id. `next_worker_number` is
 * deliberately ignored — it only records the high-water mark and used to make
 * this preview say "Worker 12" on a project with zero seats. The Bridge also
 * skips numbers still on disk (folder / worktree / slot branch), which this
 * preview cannot see; the confirmed response wins if they ever differ.
 */
export function workerPreviewFromRegistry(
  project: WorkerRegistryProject,
  _harness?: string,
): WorkerPreview | null {
  const key = project.key?.trim();
  if (!key) return null;
  const workers = Array.isArray(project.workers) ? project.workers : [];
  const usedNumbers = new Set<number>();
  const usedIds = new Set<string>();
  for (const worker of workers) {
    if (typeof worker.id === "string") usedIds.add(worker.id);
    if (typeof worker.number === "number" && Number.isInteger(worker.number)) {
      usedNumbers.add(worker.number);
    }
    const legacy = workerNumberFromId(key, String(worker.harness ?? "w"), worker.id);
    if (typeof legacy === "number") usedNumbers.add(legacy);
  }
  let number = 1;
  while (usedNumbers.has(number) || usedIds.has(`${key}-w${number}`)) number += 1;
  const suffix = `w${number}`;
  const root = project.folder.replace(/[\\/]+$/, "");
  const folder = project.layout === "nested" ? `${root}\\${suffix}` : `${root}-${suffix}`;
  return {
    id: `${key}-${suffix}`,
    harness: "w",
    number,
    label: `Worker ${number}`,
    folder,
    branch: `slot/${suffix}`,
  };
}

/** "opencode" → "Opencode"; unknown harnesses keep their own name. Both rules
 *  are `harnessDisplayName`'s own now that it reads the canonical registry
 *  (86akkupvu), so the local `NAMED_HARNESSES` copy — which never gained
 *  `muse` — is gone. */
export function harnessChoiceLabel(harness: string): string {
  return harnessDisplayName(harness);
}

/**
 * The harness choices offered by the Add area: the distinct harnesses of the
 * project's worker profiles, in the order `GET /profiles` lists them. There is
 * no hard-coded list — a profile store without Grok offers no Grok.
 */
export function harnessChoices(profiles: readonly ProfileListItem[]): string[] {
  const seen: string[] = [];
  for (const profile of profiles) {
    const harness = profile.harness?.trim();
    if (harness && !seen.includes(harness)) seen.push(harness);
  }
  return seen;
}

function profileChoiceLabel(profile: ProfileListItem): string {
  const label = profile.label?.trim() || profile.id;
  const model = profile.model?.trim();
  return model && model !== label ? `${label} · ${model}` : label;
}

/**
 * Static options for the OpenCode add-worker picker: stored OpenCode profile
 * models plus the maintained registry choices, so the degraded
 * (catalog-unreachable) picker still offers every verified model. Ids are the
 * profiles' dispatchable model ids, which is what `add_worker` persists and
 * sends.
 */
export function opencodeStaticOptions(
  profiles: readonly ProfileListItem[],
): ModelOption[] {
  const registryOptions = modelsForHarness("opencode");
  const registryById = new Map(registryOptions.map((option) => [option.id, option]));
  const seen = new Set<string>();
  const options: ModelOption[] = [];
  for (const profile of profiles) {
    if (profile.harness !== "opencode") continue;
    const id = profile.model?.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const registryOption = registryById.get(id);
    options.push(
      registryOption
        ? { ...registryOption, label: profileChoiceLabel(profile) }
        : { id, label: profileChoiceLabel(profile) },
    );
  }
  for (const option of registryOptions) {
    if (seen.has(option.id)) continue;
    seen.add(option.id);
    options.push(option);
  }
  return options;
}

/**
 * The profile that seeds an OpenCode seat for a picked model: the profile
 * whose model IS the pick, else the first OpenCode profile. Seeding prepares
 * the seat's environment; the seat's MODEL is always the pick itself, so a
 * catalog pick (OpenRouter, Nous, OpenCode Zen) with no matching profile
 * still seeds and opens on exactly the model the maintainer chose.
 */
export function resolveOpencodeSeedProfile(
  profiles: readonly ProfileListItem[],
  model: string,
): ProfileListItem | null {
  const group = profiles.filter((profile) => profile.harness === "opencode");
  if (group.length === 0 || !model) return null;
  return group.find((profile) => profile.model === model) ?? group[0];
}

export type WorkerRosterDialogProps = {
  project: Project;
  onClose: () => void;
  services?: WorkerRosterServices;
  /** GET /accounts rows for the Account pickers; the roster cache when omitted. */
  accounts?: AccountOption[];
  /** Explicit catalog (tests/previews). When omitted the shared catalog fetch
   *  is used — one network request across all mounted pickers. */
  catalog?: Catalog | null;
};

export type WorkerSetupReport = {
  status: string;
  completed?: string[];
  current?: string;
  failed?: string;
  stdoutTail?: string;
  stderrTail?: string;
};

export type AddWorkerResult = {
  worker: WorkerSeatLite;
  workers?: WorkerSeatLite[];
  folder: string;
  branch: string;
  adopted: boolean;
  setup: WorkerSetupReport;
};

export type RemoveWorkerResult = {
  removed: WorkerSeatLite;
  folder: string;
  folderDeleted?: boolean;
  recycledNumber?: number;
};

// Refusal codes from the backend clean check that leave the folder on disk and offer
// the keep-folder escape hatch (remove the row, keep the files).
export const CLEAN_CHECK_REFUSAL_CODES = new Set([
  "worker_worktree_dirty",
  "worker_unmerged_commits",
]);

export type WorkerRosterServices = {
  call: <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
  reloadBridge: () => Promise<unknown>;
  refreshProjects: () => unknown | Promise<unknown>;
  openWorker?: (worker: WorkerSeatLite) => void;
  workerRemoved: (worker: WorkerSeatLite) => void;
  /** A roster row's Account changed (the parent restarts that seat's open tile). */
  accountChanged?: (worker: WorkerSeatLite, accountId: string) => void;
  listProfiles?: () => Promise<{ profiles: ProfileListItem[] }>;
};

function defaultServices(): WorkerRosterServices {
  return {
    call: (command, args = {}) => getTransport().call(command, args),
    reloadBridge: () => reloadProjectsBridge(),
    refreshProjects: () => undefined,
    openWorker: () => undefined,
    workerRemoved: () => undefined,
    listProfiles: () => getProfiles(),
  };
}

/**
 * The seat roster is a shared, active-project snapshot. A dialog can outlive
 * the render that opened it, so only borrow profile state when the cached
 * seat is the same registered seat (and, when available, the same folder).
 * This keeps a different project's Worker 6 from colouring this project's row.
 */
function sameRosterSeat(
  worker: WorkerSeatLite,
  cached: SeatRosterSnapshot["workers"][number],
): boolean {
  if (typeof worker.id !== "string" || cached.id !== worker.id) return false;
  const workerFolder = typeof worker.folder === "string" ? worker.folder : "";
  const cachedFolder = typeof cached.folder === "string" ? cached.folder : "";
  return (
    !workerFolder ||
    !cachedFolder ||
    normPath(workerFolder) === normPath(cachedFolder)
  );
}

function sharedRosterForWorkers(
  workers: readonly WorkerSeatLite[],
  roster: SeatRosterSnapshot,
): SeatRosterSnapshot | null {
  const matched = roster.workers.filter((cached) =>
    workers.some((worker) => sameRosterSeat(worker, cached)),
  );
  if (matched.length === 0) return null;
  return {
    workers: matched,
    profiles: roster.profiles,
    railRows: roster.railRows,
    ptySessions: roster.ptySessions,
  };
}

function dialogPresentationSeat(
  worker: WorkerSeatLite,
  cached: SeatRosterSnapshot["workers"][number] | undefined,
) {
  if (typeof worker.id !== "string" || worker.id.length === 0) return null;
  return {
    id: worker.id,
    number:
      typeof cached?.number === "number"
        ? cached.number
        : typeof worker.number === "number"
          ? worker.number
          : null,
    label: cached?.label ?? worker.label ?? null,
    // The CONFIGURED registry row (harness + model) is identity in its own
    // right (86akm8td9) — it flows unconditionally, from the shared snapshot
    // when it has them and from the dialog's project row otherwise (mounted
    // dialogs can render before McRail's first publication). lastProfileId is
    // dispatch history, never the source here.
    harness:
      typeof cached?.harness === "string"
        ? cached.harness
        : typeof worker.harness === "string"
          ? worker.harness
          : null,
    model:
      typeof cached?.model === "string"
        ? cached.model
        : typeof worker.model === "string"
          ? worker.model
          : null,
    // An explicit null in the shared snapshot means the recorded profile was
    // cleared; do not resurrect the dialog's older project prop in that case.
    lastProfileId:
      cached && cached.lastProfileId !== undefined
        ? cached.lastProfileId
        : typeof worker.lastProfileId === "string"
          ? worker.lastProfileId
          : null,
    tile: cached?.tile ?? null,
  };
}

export type WorkerServiceFailure = {
  code?: string;
  message: string;
  folder?: string;
  branch?: string;
  setup?: WorkerSetupReport;
};

type WorkerErrorEnvelope = {
  error?: string | (WorkerServiceFailure & { message?: string });
};

/** Shared envelope → failure mapping for both the `body` and message paths. */
function failureFromEnvelope(
  envelope: WorkerErrorEnvelope,
  fallback: string,
): WorkerServiceFailure | null {
  // An empty-string error yields nothing — the fallback sentence (the
  // transport's status line / discriminator) always beats a blank alert.
  if (typeof envelope.error === "string" && envelope.error.trim()) {
    return { message: envelope.error };
  }
  if (envelope.error && typeof envelope.error === "object") {
    return {
      ...envelope.error,
      message: envelope.error.message || envelope.error.code || fallback,
    };
  }
  return null;
}

export function parseWorkerServiceFailure(error: unknown): WorkerServiceFailure {
  const fallback = error instanceof Error ? error.message : String(error);
  // The HTTP transport carries the daemon's parsed envelope on `body` — and
  // its `message` is the Bridge's sentence, not JSON, so JSON.parse on it
  // can never recover the envelope. Read `body` first (duck-typed: any
  // object carrying an `error` property; no transport import here).
  if (error !== null && typeof error === "object" && "body" in error) {
    const carried = (error as { body?: unknown }).body;
    if (carried !== null && typeof carried === "object" && "error" in carried) {
      const fromBody = failureFromEnvelope(carried as WorkerErrorEnvelope, fallback);
      if (fromBody) return fromBody;
    }
  }
  try {
    const envelope = JSON.parse(fallback) as WorkerErrorEnvelope;
    const fromMessage = failureFromEnvelope(envelope, fallback);
    if (fromMessage) return fromMessage;
  } catch {
    // Plain transport errors are already suitable for the visible alert.
  }
  return { message: fallback };
}

export function boundedSetupTail(value: string | undefined, limit = 4_000): string {
  if (!value || value.length <= limit) return value ?? "";
  return `…${value.slice(-limit)}`;
}

export function WorkerRosterDialog({
  project,
  onClose,
  services = defaultServices(),
  accounts: accountsProp,
  catalog: catalogProp,
}: WorkerRosterDialogProps) {
  const [workers, setWorkers] = useState<WorkerSeatLite[]>(
    Array.isArray((project as WorkerRegistryProject).workers)
      ? ((project as WorkerRegistryProject).workers ?? [])
      : [],
  );
  const [operationId, setOperationId] = useState<string | null>(null);
  const [setup, setSetup] = useState<WorkerSetupReport | null>(null);
  const [error, setError] = useState<WorkerServiceFailure | null>(null);
  const [notice, setNotice] = useState("");
  const [removeCandidate, setRemoveCandidate] = useState<WorkerSeatLite | null>(null);
  const [removing, setRemoving] = useState(false);
  const [profiles, setProfiles] = useState<ProfileListItem[]>([]);
  const [seatRoster, setSeatRoster] = useState(getCachedSeatRoster);
  const [usageRoster, setUsageRoster] = useState(getCachedUsageRoster);
  const [addHarness, setAddHarness] = useState("");
  // OpenCode is the one harness with a model pick (the maintainer, 2026-09-23 evening:
  // local Qwen, OpenRouter, Nous Research and the OpenCode Zen free models).
  // The pick is the seat's MODEL; a profile is still resolved for the
  // prepare_worker seeding step (see resolveOpencodeSeedProfile).
  const [addModel, setAddModel] = useState("");
  const [addModelWasFree, setAddModelWasFree] = useState(false);
  const fetchedCatalog = useModelCatalog(catalogProp === undefined);
  const catalog = catalogProp ?? fetchedCatalog;
  // The Account pick for the new seat (claude/codex only); "" = the default.
  const [addAccountId, setAddAccountId] = useState("");
  // Per-row Account picks made in this dialog session, keyed by seat folder.
  const [seatAccountByFolder, setSeatAccountByFolder] = useState<Record<string, string>>({});
  // Which roster row has its overflow menu open, and which item holds focus
  // (-1 = opened by pointer, so nothing is focused yet).
  const [rowMenu, setRowMenu] = useState<{ id: string; index: number } | null>(
    null,
  );
  const preview = workerPreviewFromRegistry(project);
  // Standby is a walk flag, not a hand-use one: OpenCode/Qwen sits on
  // standby and still has to be pickable here.
  const workerProfiles = profiles;
  const addHarnessChoices = harnessChoices(workerProfiles);
  // Every other harness runs its default profile (no model pick; the CLI's
  // own /model is the selector) and its only second choice is the Account.
  const isOpencodeAdd = addHarness === "opencode";
  const opencodeStatics = isOpencodeAdd ? opencodeStaticOptions(workerProfiles) : [];
  const opencodeSeed =
    isOpencodeAdd && addModel
      ? resolveOpencodeSeedProfile(workerProfiles, addModel)
      : null;
  const addProfile = isOpencodeAdd
    ? opencodeSeed
    : defaultWorkerProfile(workerProfiles, addHarness);
  // The model the seat will run: the pick itself for OpenCode, the profile's
  // model for every other harness.
  const addModelId = isOpencodeAdd ? addModel : (addProfile?.model ?? "");
  const addModelStatus = isOpencodeAdd
    ? catalogSelectionStatus(addModelId, catalog, addModelWasFree)
    : "available";
  /** Human label for the OpenCode pick: profile label, then catalog label,
   *  then the raw model id. Never empty once a model is picked. */
  const opencodePickLabel = (model: string): string => {
    const fromStatic = opencodeStatics.find((option) => option.id === model);
    if (fromStatic) return fromStatic.label;
    const fromCatalog = modelsForHarnessWithCatalog("opencode", catalog).find(
      (option) => option.id === model,
    );
    return fromCatalog?.label ?? model;
  };
  const accounts = accountsProp ?? seatRoster.accounts ?? [];
  const addAccounts = accountsForHarness(accounts, addHarness);
  const addAccountResolved = resolveAccountId(accounts, addHarness, addAccountId || null);
  const sharedRoster = sharedRosterForWorkers(workers, seatRoster);
  const presentationProfiles = sharedRoster?.profiles ?? profiles;

  useEffect(() => {
    let active = true;
    const load = services.listProfiles ?? (() => getProfiles());
    void load()
      .then((doc) => {
        if (!active) return;
        setProfiles(Array.isArray(doc.profiles) ? doc.profiles : []);
      })
      .catch(() => {
        if (!active) return;
        setProfiles([]);
      });
    return () => {
      active = false;
    };
  }, [services]);

  useEffect(() => subscribeSeatRoster(() => setSeatRoster(getCachedSeatRoster())), []);
  useEffect(
    () =>
      subscribeUsageRoster(() => {
        setUsageRoster(getCachedUsageRoster());
      }),
    [],
  );

  const dialogRef = useModalFocus<HTMLDivElement>({ onClose });

  const refreshRoster = async () => {
    const listed = await services.call<unknown>("list_workers", {
      projectFolder: project.folder,
    });
    setWorkers(seatsFromListWorkersResult(listed));
    await services.refreshProjects();
  };

  const handleAdd = async () => {
    // No profile, no add: the seat's harness is the decision being made here,
    // and there is deliberately no default (decision 1). For OpenCode the
    // picker sets the seat's MODEL and the profile only seeds the seat.
    if (!preview || !addProfile || operationId) return;
    if (isOpencodeAdd && (!addModelId || addModelStatus !== "available")) return;
    const profile = addProfile;
    const model = isOpencodeAdd ? addModelId : profile.model;
    const accountId = addAccountResolved;
    const nextOperationId = globalThis.crypto.randomUUID();
    setOperationId(nextOperationId);
    setError(null);
    setNotice("");
    setSetup({
      status: "running",
      completed: [],
      current: "Creating worktree and preparing dependencies",
    });
    try {
      const result = await services.call<AddWorkerResult>("add_worker", {
        operationId: nextOperationId,
        projectFolder: project.folder,
        harness: profile.harness,
        model,
      });
      setSetup({
        ...result.setup,
        status: "running",
        current: "Preparing profile and opening worker tile",
      });

      // Seed the seat for the picked profile and record it as the seat's
      // default before anything opens. If this throws, the catch below keeps
      // the row and the tile stays shut — a seat with no profile must never
      // open silently (decision 4).
      await services.call("prepare_worker", {
        projectFolder: project.folder,
        seatId: result.worker?.id,
        profileId: profile.id,
      });

      // Remember the Account before the tile opens: the opener reads it by
      // seat folder.
      if (accountId && typeof result.worker?.folder === "string") {
        writeSeatAccountId(result.worker.folder, accountId);
      }
      // The Phone Bridge must see the registry row before the new tile opens.
      await services.reloadBridge();
      await refreshRoster();
      const added: WorkerSeatLite = {
        ...result.worker,
        lastProfileId: profile.id,
        harness: profile.harness,
        model,
      };
      const name = result.worker.label ?? result.worker.id ?? "worker";
      // 86akm8tcg — adding a worker opens its tile, every time, or says why it
      // could not. A silent add-with-no-tile is what sent the maintainer to Reopen, and
      // Reopen then "worked" only because the seat had already been rewritten
      // to the seed profile's model. Ask the SAME resolver the opener asks,
      // from the SAME profile snapshot, so this can never disagree with it.
      const launch = resolveWorkerLaunch(
        added,
        getCachedSeatRoster().profiles,
        project,
      );
      if (!launch) {
        setSetup(result.setup);
        setError({
          message: `Added ${name}, but its tile did not open: nothing here can open the identity this seat was created with (${
            profile.harness
          } · ${model || "no model"}). The seat row is intact — set a profile for it on its row below, then use Reopen.`,
        });
        return;
      }
      services.openWorker?.(added);
      setSetup(result.setup);
      const accountNote = accountId ? ` · ${accountLabel(accounts, accountId)}` : "";
      const modelNote = isOpencodeAdd ? ` · ${opencodePickLabel(model)}` : "";
      setNotice(`Added ${name} · ${harnessChoiceLabel(profile.harness)}${modelNote}${accountNote}${services.openWorker ? " · opened" : ""}`);
    } catch (caught) {
      const failure = parseWorkerServiceFailure(caught);
      setError(failure);
      if (failure.setup) setSetup(failure.setup);
      else setSetup((previous) => previous?.status === "running"
        ? { ...previous, status: "failed", current: undefined }
        : previous);
      // A failed add rolls its reservation back on the Bridge; a failed seeding
      // leaves the row standing. Either way a best-effort refresh keeps the
      // roster and the next read-only preview truthful while preserving the
      // original failure if the refresh path is unavailable.
      await refreshRoster().catch(() => undefined);
    } finally {
      setOperationId(null);
    }
  };

  const handleRemove = async (keepFolder = false) => {
    if (!removeCandidate?.id || removing) return;
    setRemoving(true);
    setError(null);
    setNotice("");
    const name = removeCandidate.label ?? removeCandidate.id;
    try {
      const roster = getCachedSeatRoster();
      const [ptySessions] = await Promise.allSettled([
        services.call<unknown>("pty_list_sessions"),
      ]);
      const proof = proveFreshRetirement({
        seat: { id: removeCandidate.id, folder: removeCandidate.folder },
        ptySessions,
        rows: roster.railRows ?? [],
      });
      if (!proof.ok) {
        setError({ message: proof.message });
        return;
      }
      if (proof.blocked) {
        setError({
          message: `${name} still has a live terminal. Close it first, then retire the seat.`,
        });
        return;
      }
      const result = await services.call<RemoveWorkerResult>("remove_worker", {
        projectFolder: project.folder,
        workerId: removeCandidate.id,
        // Only send the flag on the escape-hatch path so the default clean-remove body
        // stays exactly { projectFolder, workerId }.
        ...(keepFolder ? { keepFolder: true } : {}),
      });
      await refreshRoster();
      services.workerRemoved(result.removed);
      if (result.folderDeleted) {
        const recycled =
          typeof result.recycledNumber === "number"
            ? ` and number ${result.recycledNumber} recycled`
            : "";
        setNotice(`Worker removed. Folder deleted${recycled}: ${result.folder}`);
      } else {
        setNotice(`Worker removed. Folder retained: ${result.folder}`);
      }
      setRemoveCandidate(null);
    } catch (caught) {
      const failure = parseWorkerServiceFailure(caught);
      setError(failure);
      if (failure.setup) setSetup(failure.setup);
    } finally {
      setRemoving(false);
    }
  };

  /**
   * Retirement is the only irreversible thing a roster row can do, so it sits
   * in the labeled menu rather than beside Reopen — and it says what it deletes.
   * Reopen stays inline: it creates nothing and destroys nothing.
   */
  const rosterActions = (worker: WorkerSeatLite): OverflowAction[] => {
    const name = worker.label ?? worker.id ?? worker.folder ?? "this worker";
    const busy = removing || !!operationId;
    const liveWork = seatRetirementBlocked(
      { id: worker.id, folder: worker.folder },
      {
        rows: seatRoster.railRows ?? [],
        ptySessions: seatRoster.ptySessions ?? [],
      },
    );
    return [
      {
        key: "retire",
        label: "Retire worker — deletes the seat",
        hint: `Runs the clean check, then permanently removes ${name} and deletes its worktree folder. This cannot be undone.`,
        danger: true,
        disabled: !worker.id || !!worker.retiring || busy || liveWork,
        disabledReason: !worker.id
          ? "This row has no seat id, so there is nothing to retire."
          : worker.retiring
            ? `${name} is already retiring.`
            : liveWork
              ? `${name} still has a live terminal. Close it first, then retire the seat.`
              : "A worker operation is still running. Wait for it to finish.",
        onSelect: () => setRemoveCandidate(worker),
      },
    ];
  };

  const handleCancel = async () => {
    if (!operationId) return;
    setSetup((current) => ({
      ...current,
      status: "cancelling",
      current: "Cancellation requested",
    }));
    try {
      await services.call("cancel_worker", { operationId });
    } catch (caught) {
      setError(parseWorkerServiceFailure(caught));
    }
  };

  return (
    // The roster's rows carry overflow menus, and this overlay is the layer
    // they belong to: without this marker the menu portals to <body>, where
    // its z-index 70 loses to this overlay's 10000 and the overlay's inset: 0
    // takes the pointer as well.
    <div
      ref={dialogRef}
      className="mc-kill-modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Workers"
      {...overflowMenuLayer("worker-roster")}
    >
      <div className="mc-kill-modal mc-worker-roster-dialog">
        <div className="mc-kill-modal-title">Workers · {project.name}</div>
        <div className="mc-worker-preview" aria-label="Next worker preview">
          {preview ? (
            <>
              <div>
                {preview.label}
                {addProfile ? ` · ${harnessChoiceLabel(addProfile.harness)}` : ""}
                {addProfile && isOpencodeAdd && addModelId ? ` · ${opencodePickLabel(addModelId)}` : ""}
                {addProfile && addAccountResolved ? ` · ${accountLabel(accounts, addAccountResolved)}` : ""}
              </div>
              <div>{preview.folder}</div>
              <div>{preview.branch}</div>
            </>
          ) : (
            <div>Backend allocation preview unavailable</div>
          )}
        </div>
        <div className="mc-worker-add-picker" aria-label="New worker harness">
          <label className="mc-worker-field">
            <span>Harness</span>
            <select
              name="add-harness"
              value={addHarness}
              onChange={(event) => {
                setAddHarness(event.target.value);
                setAddAccountId("");
                setAddModel("");
              }}
            >
              {[
                <option key="" value="">
                  Select harness
                </option>,
                ...addHarnessChoices.map((harness) => (
                  <option key={harness} value={harness}>
                    {harnessChoiceLabel(harness)}
                  </option>
                )),
              ]}
            </select>
          </label>
          {isOpencodeAdd ? (
            <label className="mc-worker-field">
              <span>Model</span>
              <ProviderModelPicker
                value={addModel}
                onChange={(id) => {
                  setAddModel(id);
                  setAddModelWasFree(
                    catalog?.providers.some((provider) =>
                      provider.free.some((model) => model.id === id),
                    ) ||
                      (!catalog?.providers.some((provider) =>
                        provider.paid.some((model) => model.id === id),
                      ) && (id.endsWith(":free") || id.endsWith("-free"))),
                  );
                }}
                catalog={catalog}
                staticOptions={opencodeStatics}
                harness="opencode"
              />
            </label>
          ) : null}
          {isOpencodeAdd && addModel && addModelStatus !== "available" ? (
            <div role="status" className="mc-worker-notice">
              {addModelStatus === "repriced"
                ? "This free model became paid. Choose it again from Paid to proceed."
                : "This model is no longer listed by its provider. Choose another model."}
            </div>
          ) : null}
          {harnessHasAccounts(addHarness) && addAccounts.length > 0 ? (
            <label className="mc-worker-field">
              <span>Account</span>
              <select
                name="add-account"
                value={addAccountResolved ?? ""}
                onChange={(event) => setAddAccountId(event.target.value)}
              >
                {addAccounts.map((account) => (
                  <option key={account.id} value={account.id}>
                    {account.label}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
        </div>
        {workers.length > 0 ? (
          <div className="mc-worker-roster" aria-label="Current workers">
              {workers.map((worker) => {
                const rowKey = worker.id ?? worker.folder ?? "";
                const cachedSeat = sharedRoster?.workers.find((seat) =>
                  sameRosterSeat(worker, seat),
                );
                const displaySeat = dialogPresentationSeat(worker, cachedSeat);
                const display = displaySeat
                  ? seatDisplay(displaySeat, {
                      profiles: presentationProfiles,
                    })
                  : null;
                const identity =
                  display?.primary ?? worker.label ?? worker.id ?? worker.folder ?? "worker";
                const secondary = display?.secondary ?? "";
                const markHarness = display?.harness ?? "";
                const profileId = display?.profileId ?? null;
                const account =
                  usageRoster && profileId
                    ? tileAccountForProfile(usageRoster, profileId, Date.now())
                    : null;
                const accountChip = TileAccountChip({
                  profileId,
                  roster: usageRoster,
                });
                let identityDetails = display?.detailsTitle ?? identity;
                if (
                  account?.title &&
                  !identityDetails.toLowerCase().includes(account.title.toLowerCase())
                ) {
                  identityDetails = `${identityDetails} · ${account.title}`;
                }
                return (
                <div key={worker.id ?? worker.folder} className="mc-worker-row">
                  <span
                    className="mc-worker-identity"
                    data-testid={`mc-worker-identity-${rowKey}`}
                    aria-label={identityDetails}
                    title={identityDetails}
                  >
                    {markHarness ? (
                      <HarnessMark
                        className="mc-worker-identity-mark"
                        harness={markHarness}
                        size={16}
                      />
                    ) : null}
                    <span className="mc-worker-identity-primary">{identity}</span>
                    {secondary ? (
                      <span className="mc-worker-identity-secondary"> · {secondary}</span>
                    ) : null}
                    {worker.retiring ? " · retiring" : ""}
                    {accountChip}
                  </span>
                {(() => {
                  const seatHarness = markHarness || (typeof worker.harness === "string" ? worker.harness : "");
                  const seatFolder = typeof worker.folder === "string" ? worker.folder : "";
                  const rowAccounts = accountsForHarness(accounts, seatHarness);
                  if (!seatFolder || rowAccounts.length === 0) return null;
                  const chosen = resolveAccountId(
                    accounts,
                    seatHarness,
                    seatAccountByFolder[seatFolder] ?? readSeatAccountId(seatFolder),
                  );
                  return (
                    <label className="mc-worker-field">
                      <span>Account</span>
                      <select
                        name={`seat-account-${worker.id ?? ""}`}
                        value={chosen ?? ""}
                        disabled={worker.retiring || removing || !!operationId}
                        onChange={(event) => {
                          const value = event.target.value;
                          if (!rowAccounts.some((account) => account.id === value)) return;
                          writeSeatAccountId(seatFolder, value);
                          setSeatAccountByFolder((current) => ({ ...current, [seatFolder]: value }));
                          services.accountChanged?.(worker, value);
                        }}
                      >
                        {rowAccounts.map((account) => (
                          <option key={account.id} value={account.id}>
                            {account.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  );
                })()}
                {services.openWorker && <button
                  type="button"
                  className="mc-worker-reopen-btn"
                  disabled={!worker.id || worker.retiring || removing || !!operationId}
                  onClick={() => {
                    services.openWorker?.(worker);
                    onClose();
                  }}
                >
                  Reopen
                </button>}
                {overflowMenu({
                  id: `mc-roster-actions-${worker.id ?? worker.folder}`,
                  ariaLabel: `${OVERFLOW_MENU_LABEL} for ${
                    worker.label ?? worker.id ?? worker.folder
                  }`,
                  open: rowMenu?.id === rowKey,
                  activeIndex: rowMenu?.id === rowKey ? rowMenu.index : -1,
                  actions: rosterActions(worker),
                  onOpen: (index) => setRowMenu({ id: rowKey, index }),
                  onClose: () => setRowMenu(null),
                  onActiveIndex: (index) => setRowMenu({ id: rowKey, index }),
                })}
              </div>
              );
            })}
          </div>
        ) : null}
        {removeCandidate ? (
          <div className="mc-worker-remove-confirm" role="group" aria-label="Confirm removal">
            <div>
              Remove {removeCandidate.label ?? removeCandidate.id}? A clean check runs
              first; if the seat has no uncommitted work and every commit is already in
              main, its worktree folder is deleted and the seat number is recycled.
            </div>
            <button
              type="button"
              disabled={removing}
              onClick={() => setRemoveCandidate(null)}
            >
              Keep worker
            </button>
            <button
              type="button"
              disabled={removing}
              onClick={() => handleRemove(false)}
            >
              Confirm remove
            </button>
            {error && error.code && CLEAN_CHECK_REFUSAL_CODES.has(error.code) ? (
              <button
                type="button"
                disabled={removing}
                onClick={() => handleRemove(true)}
              >
                Remove row, keep folder
              </button>
            ) : null}
          </div>
        ) : null}
        {setup ? (
          <div className="mc-worker-setup" role="status" aria-live="polite">
            <div>Setup: {setup.status}</div>
            {setup.completed?.length ? (
              <div>Completed: {setup.completed.join(", ")}</div>
            ) : null}
            {setup.current ? <div>Current: {setup.current}</div> : null}
            {setup.failed ? <div>Failed: {setup.failed}</div> : null}
            {setup.stdoutTail ? <pre>{boundedSetupTail(setup.stdoutTail)}</pre> : null}
            {setup.stderrTail ? <pre>{boundedSetupTail(setup.stderrTail)}</pre> : null}
          </div>
        ) : null}
        {error ? (
          <div role="alert" className="mc-worker-error">
            <div>
              {error.code ? `${error.code}: ` : ""}
              {error.message}
            </div>
            {error.folder ? <div>Worktree retained: {error.folder}</div> : null}
            {error.branch ? <div>Branch: {error.branch}</div> : null}
          </div>
        ) : null}
        {notice ? (
          <div role="status" className="mc-worker-notice">
            {notice}
          </div>
        ) : null}
        <div className="mc-kill-modal-actions">
          <button type="button" className="mc-kill-modal-cancel" onClick={onClose}>
            Close
          </button>
          {operationId ? (
            <button
              type="button"
              className="mc-kill-modal-danger"
              onClick={handleCancel}
            >
              <img className="mc-worker-setup-mark" src="/meridian-192.png" alt="" />
              Cancel setup
            </button>
          ) : (
            <button
              type="button"
              className="mc-kill-modal-danger"
              disabled={!preview || !addProfile || (isOpencodeAdd && (!addModelId || addModelStatus !== "available"))}
              onClick={handleAdd}
            >
              Add worker
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
