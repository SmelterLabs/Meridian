import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";

import {
  type ProjectEntry,
  type RegistryWriter,
  type SeatEligibilityUpdate,
  isBlankHarness,
  isValidWorkerToken,
  normalizeFolder,
  setSeatEligibility,
  setWorkerLastProfile,
} from "./registry-writer.js";
import {
  type WorkerSetupDeps,
  addWorker,
  cancelWorkerSetup,
  removeWorker,
} from "./registry-setup.js";
import {
  PROJECT_REGISTRY_ERROR_CODE,
  ProjectRegistryUnavailableError,
  readProjectRegistryRows,
} from "./project-registry.js";
import { prepareSeat } from "./seat-seed.js";
import { deleteProject, scaffoldProject, setProjectOrder, setProjectPinned, touchProject } from "./projects.js";
import { PROJECT_MUTATION_PATHS } from "./routes-table.js";
import {
  legacyModelUpgrade,
} from "./model-defaults-policy.js";
import {
  type ProfilesDocument,
} from "./profiles.js";

/* ------------------------------------------------------------------ */
/*  Types                                                              */
/* ------------------------------------------------------------------ */

export interface RegistryRouteDeps {
  readonly registryPath: string | undefined;
  readonly writer: RegistryWriter;
  readonly setupDeps: WorkerSetupDeps;
  readonly activity: { ensureIdle(folder: string, harness: string): Promise<void> };
  readonly loadProfiles?: () => Promise<ProfilesDocument | null>;
  readonly onWorkerAdded?: (result: import("./registry-setup.js").WorkerAddResponse) => Promise<void>;
  readonly gh?: WorkerSetupDeps["git"];
  readonly devRoot?: string;
}

interface RouteMatch {
  method: string;
  path: string;
  url: string;
}

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

function sendJson(
  res: ServerResponse,
  status: number,
  body: Record<string, unknown> | readonly unknown[],
): void {
  if (res.headersSent || res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readBody(
  req: IncomingMessage,
): Promise<{ ok: true; text: string } | { ok: false; status: number; message: string }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const maxBytes = 1024 * 1024;

    const fail = (status: number, message: string): void => {
      if (settled) return;
      settled = true;
      req.removeAllListeners("data");
      req.removeAllListeners("end");
      req.removeAllListeners("error");
      req.resume();
      resolve({ ok: false, status, message });
    };

    req.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buf.length;
      if (total > maxBytes) {
        fail(413, `Request body exceeds ${maxBytes} bytes.`);
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve({ ok: true, text: Buffer.concat(chunks).toString("utf8") });
    });
    req.on("error", () => {
      fail(400, "Failed to read request body.");
    });
  });
}

function readQueryField(url: string, key: string): string | undefined {
  const parsed = new URL(url, "http://127.0.0.1");
  return parsed.searchParams.get(key) ?? undefined;
}

function hasUnknownFields(obj: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(obj).some((k) => !allowed.includes(k));
}

/* ------------------------------------------------------------------ */
/*  Registry read (fresh, not cached)                                  */
/* ------------------------------------------------------------------ */

async function readRegistryFresh(
  registryPath: string,
): Promise<ProjectEntry[]> {
  try {
    const rows = await readProjectRegistryRows(registryPath);
    return rows as ProjectEntry[];
  } catch (error) {
    if (
      error instanceof ProjectRegistryUnavailableError &&
      (error.failure === "missing" || error.failure === "no-registry-path")
    ) {
      return [];
    }
    throw error;
  }
}

/* ------------------------------------------------------------------ */
/*  Route handlers                                                     */
/* ------------------------------------------------------------------ */

async function handleListWorkers(
  res: ServerResponse,
  url: string,
  deps: RegistryRouteDeps,
): Promise<void> {
  const projectFolder = readQueryField(url, "projectFolder");
  if (!projectFolder) {
    sendJson(res, 400, { error: "projectFolder query parameter is required." });
    return;
  }
  if (!deps.registryPath) {
    sendJson(res, 200, {
      ok: true,
      result: { projectFolder, workers: [], fleetOrder: [], fleetDisabled: [] },
    });
    return;
  }

  let list: ProjectEntry[];
  try {
    list = await readRegistryFresh(deps.registryPath);
  } catch (error) {
    if (error instanceof ProjectRegistryUnavailableError) {
      sendJson(res, 503, {
        ok: false,
        code: PROJECT_REGISTRY_ERROR_CODE,
        failure: error.failure,
        error: error.message,
        ...(error.registryPath !== undefined ? { registryPath: error.registryPath } : {}),
      });
      return;
    }
    sendJson(res, 500, {
      ok: false,
      error: error instanceof Error ? error.message : "Unknown error",
    });
    return;
  }

  const normalized = normalizeFolder(projectFolder);
  const project = list.find((p) => normalizeFolder(p.folder) === normalized);

  if (!project) {
    sendJson(res, 200, {
      ok: true,
      result: { projectFolder, workers: [], fleetOrder: [], fleetDisabled: [] },
    });
    return;
  }

  sendJson(res, 200, {
    ok: true,
    result: {
      projectFolder,
      workers: project.workers ?? [],
      fleetOrder: project.fleet_order ?? [],
      fleetDisabled: project.fleet_disabled ?? [],
    },
  });
}

async function handleAddWorker(
  req: IncomingMessage,
  res: ServerResponse,
  deps: RegistryRouteDeps,
): Promise<void> {
  const body = await readBody(req);
  if (!body.ok) {
    sendJson(res, body.status, { error: body.message });
    return;
  }

  let parsed: unknown;
  try {
    parsed = body.text.length === 0 ? null : JSON.parse(body.text);
  } catch {
    sendJson(res, 400, { error: "Invalid JSON body." });
    return;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    sendJson(res, 400, { error: "Body must be a JSON object." });
    return;
  }

  const ADD_KEYS = ["operationId", "projectFolder", "harness", "model", "disabled", "provenance"] as const;
  if (hasUnknownFields(parsed as Record<string, unknown>, ADD_KEYS)) {
    sendJson(res, 400, { error: "Payload contains unsupported or extra fields." });
    return;
  }

  const { operationId, projectFolder, harness, model, disabled, provenance } = parsed as {
    operationId?: unknown;
    projectFolder?: unknown;
    harness?: unknown;
    model?: unknown;
    disabled?: unknown;
    provenance?: unknown;
  };
  const resolvedHarness =
    typeof harness === "string" && harness.trim().length > 0
      ? harness.trim()
      : undefined;
  if (
    typeof operationId !== "string" ||
    typeof projectFolder !== "string" ||
    (provenance !== undefined &&
      provenance !== "ui" &&
      provenance !== "cli" &&
      provenance !== "automation")
  ) {
    sendJson(res, 400, { error: "operationId and projectFolder are required strings." });
    return;
  }
  if (
    harness !== undefined &&
    (typeof harness !== "string" || (!isBlankHarness(harness) && !isValidWorkerToken(harness)))
  ) {
    sendJson(res, 400, { error: "harness must be a valid worker token when present." });
    return;
  }
  if (
    model !== undefined &&
    (typeof model !== "string" ||
      (model.trim().length === 0
        ? resolvedHarness?.toLowerCase() !== "antigravity"
        : model.trim() !== model))
  ) {
    sendJson(res, 400, { error: "model must be a non-empty trimmed string when present." });
    return;
  }
  if (disabled !== undefined && typeof disabled !== "boolean") {
    sendJson(res, 400, { error: "disabled must be a boolean when present." });
    return;
  }

  try {
    const result = await addWorker(
      deps.writer,
      {
        operationId,
        projectFolder,
        harness: resolvedHarness ?? "w",
        ...(typeof model === "string" && model.trim().length > 0 ? { model } : {}),
        ...(typeof disabled === "boolean" ? { disabled } : {}),
        ...(provenance === "ui" || provenance === "cli" || provenance === "automation" ? { provenance } : {}),
      },
      deps.setupDeps,
    );
    if (deps.onWorkerAdded) {
      try {
        await deps.onWorkerAdded(result);
      } catch (postErr) {
        const msg = postErr instanceof Error ? postErr.message : String(postErr);
        sendJson(res, 500, {
          ok: false,
          error: {
            code: "worker_created_post_write_failed",
            message: `Worker seat was created and finalized, but a post-add operation failed: ${msg}`,
            worker: result.worker,
            folder: result.worker.folder,
            branch: `slot/w${result.worker.number ?? 1}`,
          },
        });
        return;
      }
    }
    sendJson(res, 200, { ok: true, result });
  } catch (err: unknown) {
    const error = err as {
      code?: string;
      message?: string;
      folder?: string;
      branch?: string;
      setup?: unknown;
      cleanupFailed?: boolean;
      cleanupError?: string;
    };
    const rawCode = error.code ?? "internal_error";
    const code = rawCode === "ENOENT" ? "project_not_found" : rawCode;
    const status = code === "project_not_found" ? 404 : 409;
    sendJson(res, status, {
      ok: false,
      error: {
        code,
        message: error.message ?? "Unknown error",
        ...(error.folder !== undefined ? { folder: error.folder } : {}),
        ...(error.branch !== undefined ? { branch: error.branch } : {}),
        ...(error.setup !== undefined ? { setup: error.setup } : {}),
        ...(error.cleanupFailed !== undefined ? { cleanupFailed: error.cleanupFailed } : {}),
        ...(error.cleanupError !== undefined ? { cleanupError: error.cleanupError } : {}),
      },
    });
  }
}

async function handleCancelWorker(
  req: IncomingMessage,
  res: ServerResponse,
  deps: RegistryRouteDeps,
): Promise<void> {
  const body = await readBody(req);
  if (!body.ok) {
    sendJson(res, body.status, { error: body.message });
    return;
  }

  let parsed: unknown;
  try {
    parsed = body.text.length === 0 ? null : JSON.parse(body.text);
  } catch {
    sendJson(res, 400, { error: "Invalid JSON body." });
    return;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    sendJson(res, 400, { error: "Body must be a JSON object." });
    return;
  }

  const CANCEL_KEYS = ["operationId"] as const;
  if (hasUnknownFields(parsed as Record<string, unknown>, CANCEL_KEYS)) {
    sendJson(res, 400, { error: "Payload contains unsupported or extra fields." });
    return;
  }

  const { operationId } = parsed as { operationId?: unknown };
  if (typeof operationId !== "string") {
    sendJson(res, 400, { error: "operationId is a required string." });
    return;
  }

  const cancelled = cancelWorkerSetup({ operationId });
  sendJson(res, 200, { ok: true, result: { cancelled } });
}

async function handleRemoveWorker(
  req: IncomingMessage,
  res: ServerResponse,
  deps: RegistryRouteDeps,
): Promise<void> {
  const body = await readBody(req);
  if (!body.ok) {
    sendJson(res, body.status, { error: body.message });
    return;
  }

  let parsed: unknown;
  try {
    parsed = body.text.length === 0 ? null : JSON.parse(body.text);
  } catch {
    sendJson(res, 400, { error: "Invalid JSON body." });
    return;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    sendJson(res, 400, { error: "Body must be a JSON object." });
    return;
  }

  const REMOVE_KEYS = ["projectFolder", "workerId", "keepFolder"] as const;
  if (hasUnknownFields(parsed as Record<string, unknown>, REMOVE_KEYS)) {
    sendJson(res, 400, { error: "Payload contains unsupported or extra fields." });
    return;
  }

  const { projectFolder, workerId, keepFolder } = parsed as {
    projectFolder?: unknown;
    workerId?: unknown;
    keepFolder?: unknown;
  };
  if (typeof projectFolder !== "string" || typeof workerId !== "string") {
    sendJson(res, 400, { error: "projectFolder and workerId are required strings." });
    return;
  }
  if (keepFolder !== undefined && typeof keepFolder !== "boolean") {
    sendJson(res, 400, { error: "keepFolder must be a boolean when present." });
    return;
  }

  try {
    const result = await removeWorker(
      deps.writer,
      {
        projectFolder,
        workerId,
        ...(typeof keepFolder === "boolean" ? { keepFolder } : {}),
      },
      deps.setupDeps,
    );
    sendJson(res, 200, { ok: true, result });
  } catch (err: unknown) {
    const error = err as {
      code?: string;
      message?: string;
      folder?: string;
      branch?: string;
      rollbackFailed?: boolean;
      rollbackError?: string;
    };
    let rawCode = error.code ?? "internal_error";
    if (rawCode === "ENOENT") rawCode = "project_not_found";
    if (rawCode === "internal_error" && typeof error.message === "string") {
      if (/worker not found/i.test(error.message)) rawCode = "worker_not_found";
      else if (/project not found/i.test(error.message)) rawCode = "project_not_found";
    }
    const code = rawCode;
    const status =
      error.rollbackFailed
        ? 500
        : code === "worker_worktree_dirty" ||
          code === "worker_unmerged_commits" ||
          code === "worker_worktree_remove_failed" ||
          code === "seat_busy"
          ? 409
          : code === "project_not_found" || code === "worker_not_found"
            ? 404
            : 500;
    sendJson(res, status, {
      ok: false,
      error: {
        code,
        message: error.message ?? "Unknown error",
        ...(error.folder !== undefined ? { folder: error.folder } : {}),
        ...(error.branch !== undefined ? { branch: error.branch } : {}),
        ...(error.rollbackFailed !== undefined ? { rollbackFailed: error.rollbackFailed } : {}),
        ...(error.rollbackError !== undefined ? { rollbackError: error.rollbackError } : {}),
      },
    });
  }
}

async function handleSeatEligibility(
  req: IncomingMessage,
  res: ServerResponse,
  deps: RegistryRouteDeps,
): Promise<void> {
  try {
    if (deps.registryPath) await readRegistryFresh(deps.registryPath);
  } catch (err: unknown) {
    if (err instanceof ProjectRegistryUnavailableError) {
      sendJson(res, 503, {
        ok: false,
        code: PROJECT_REGISTRY_ERROR_CODE,
        failure: err.failure,
        error: err.message,
        ...(err.registryPath !== undefined ? { registryPath: err.registryPath } : {}),
      });
      return;
    }
    throw err;
  }
  const body = await readBody(req);
  if (!body.ok) {
    sendJson(res, body.status, { error: body.message });
    return;
  }

  let parsed: unknown;
  try {
    parsed = body.text.length === 0 ? null : JSON.parse(body.text);
  } catch {
    sendJson(res, 400, { error: "Invalid JSON body." });
    return;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    sendJson(res, 400, { error: "Body must be a JSON object." });
    return;
  }

  const ELIG_KEYS = ["projectFolder", "seats"] as const;
  if (hasUnknownFields(parsed as Record<string, unknown>, ELIG_KEYS)) {
    sendJson(res, 400, { error: "Payload contains unsupported or extra fields." });
    return;
  }

  const { projectFolder, seats } = parsed as {
    projectFolder?: unknown;
    seats?: unknown;
  };
  if (typeof projectFolder !== "string") {
    sendJson(res, 400, { error: "projectFolder is a required string." });
    return;
  }
  if (!Array.isArray(seats)) {
    sendJson(res, 400, { error: "seats is a required array." });
    return;
  }

  const validSeats: SeatEligibilityUpdate[] = [];
  for (const seat of seats) {
    if (seat === null || typeof seat !== "object" || Array.isArray(seat)) {
      sendJson(res, 400, { error: "Each seat must be a JSON object." });
      return;
    }
    const row = seat as Record<string, unknown>;
    const { id, standby, reviewer } = row;
    if (typeof id !== "string") {
      sendJson(res, 400, { error: "Each seat must have an id string." });
      return;
    }
    if (hasUnknownFields(row, ["id", "standby", "reviewer"])) {
      sendJson(res, 400, { error: "Payload contains unsupported or extra fields." });
      return;
    }
    if (standby !== undefined && typeof standby !== "boolean") {
      sendJson(res, 400, { error: "Each seat's standby must be a boolean when present." });
      return;
    }
    if (reviewer !== undefined && reviewer !== null && reviewer !== "primary" && reviewer !== "backup") {
      sendJson(res, 400, { error: "Each seat's reviewer must be primary, backup, or null when present." });
      return;
    }
    validSeats.push({
      id,
      ...(standby !== undefined ? { standby } : {}),
      ...(reviewer !== undefined ? { reviewer } : {}),
    });
  }

  try {
    await deps.writer.rmw((list) => {
      setSeatEligibility(list, projectFolder, validSeats);
      return { list, result: undefined };
    });
  } catch (err: unknown) {
    const error = err as { code?: string; message?: string };
    const message = error.message ?? "Unknown error";
    if (error.code === "duplicate_reviewer_assignment" || /unknown worker seat/i.test(message)) {
      sendJson(res, 400, { error: message });
      return;
    }
    if (/project not found/i.test(message)) {
      sendJson(res, 404, { error: message });
      return;
    }
    sendJson(res, 500, { error: message });
    return;
  }

  if (!deps.registryPath) {
    sendJson(res, 200, []);
    return;
  }

  let updatedList: ProjectEntry[];
  try {
    updatedList = await readRegistryFresh(deps.registryPath);
  } catch (err: unknown) {
    if (err instanceof ProjectRegistryUnavailableError) {
      sendJson(res, 503, {
        ok: false,
        code: PROJECT_REGISTRY_ERROR_CODE,
        failure: err.failure,
        error: err.message,
        ...(err.registryPath !== undefined ? { registryPath: err.registryPath } : {}),
      });
      return;
    }
    throw err;
  }
  sendJson(res, 200, updatedList);
}

/* ------------------------------------------------------------------ */
/*  Prepare a seat for a profile                                       */
/* ------------------------------------------------------------------ */

/**
 * The seat's configured model is the SEAT's, not the seed profile's.
 *
 * `prepare_worker` seeds a seat's environment for a harness. The profile it is
 * given is a seeding vehicle: a provider-catalog pick (Nous Portal,
 * OpenRouter, an OpenCode Zen model with no profile) has no profile of its own,
 * so the add flow seeds with a generic profile on the same harness. Writing
 * that profile's model over the seat silently turned a Nous Portal seat into
 * local Qwen once.
 *
 * So by default the seat keeps its own model. The profile's model is written
 * only when:
 *   - the seat has no model of its own (nothing to clobber — the original
 *     seeding case, and what the default fleet relies on), or
 *   - the seat is being moved to a DIFFERENT harness, where the model it
 *     currently holds belongs to the harness it is leaving and cannot be kept
 *     coherently, or
 *   - the caller passes `adoptProfileModel: true`, which is the roster's "Set
 *     profile" action deliberately re-pointing a seat at a profile's identity.
 * The default is the safe one: a caller that says nothing never clobbers.
 */
function seatModelAfterPrepare(
  entry: ProjectEntry,
  seatId: string,
  profile: { harness: string; model: string },
  adoptProfileModel: boolean,
): string {
  // The resolved model passes through the shared legacy table (shared/models.json)
  // for the profile's harness before it is written, so a seat keeping a retired
  // id (Grok 4.6, a Gemini 3.x Flash, a retired Codex or Claude id) or taking
  // the profile's is persisted with the current id. Current ids and provider
  // models pass through byte-identical.
  const normalize = (model: string): string => legacyModelUpgrade(profile.harness, model);
  if (adoptProfileModel) return normalize(profile.model);
  const workers = Array.isArray(entry.workers) ? entry.workers : [];
  const seat = workers.find((row) => row.id === seatId);
  const seatModel = typeof seat?.model === "string" ? seat.model.trim() : "";
  if (seatModel.length === 0) return normalize(profile.model);
  const seatHarness = typeof seat?.harness === "string" ? seat.harness.trim().toLowerCase() : "";
  const profileHarness = profile.harness.trim().toLowerCase();
  if (seatHarness.length > 0 && seatHarness !== profileHarness) return normalize(profile.model);
  return normalize(seatModel);
}

async function handlePrepareWorker(
  req: IncomingMessage,
  res: ServerResponse,
  deps: RegistryRouteDeps,
): Promise<void> {
  const body = await readBody(req);
  if (!body.ok) {
    sendJson(res, body.status, { error: body.message });
    return;
  }

  let parsed: unknown;
  try {
    parsed = body.text.length === 0 ? null : JSON.parse(body.text);
  } catch {
    sendJson(res, 400, { error: "Invalid JSON body." });
    return;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    sendJson(res, 400, { error: "Body must be a JSON object." });
    return;
  }

  const PREPARE_KEYS = [
    "projectFolder",
    "seatId",
    "profileId",
    "adoptProfileModel",
  ] as const;
  if (hasUnknownFields(parsed as Record<string, unknown>, PREPARE_KEYS)) {
    sendJson(res, 400, { error: "Payload contains unsupported or extra fields." });
    return;
  }

  const { projectFolder, seatId, profileId, adoptProfileModel } = parsed as {
    projectFolder?: unknown;
    seatId?: unknown;
    profileId?: unknown;
    adoptProfileModel?: unknown;
  };
  if (
    typeof projectFolder !== "string" ||
    typeof seatId !== "string" ||
    typeof profileId !== "string" ||
    projectFolder.length === 0 ||
    seatId.length === 0 ||
    profileId.length === 0
  ) {
    sendJson(res, 400, { error: "projectFolder, seatId, and profileId are required strings." });
    return;
  }
  if (adoptProfileModel !== undefined && typeof adoptProfileModel !== "boolean") {
    sendJson(res, 400, { error: "adoptProfileModel must be a boolean when present." });
    return;
  }

  if (!deps.registryPath) {
    sendJson(res, 404, { error: "Unknown seat." });
    return;
  }

  let list: ProjectEntry[];
  try {
    list = await readRegistryFresh(deps.registryPath);
  } catch (err: unknown) {
    if (err instanceof ProjectRegistryUnavailableError) {
      sendJson(res, 503, {
        ok: false,
        code: PROJECT_REGISTRY_ERROR_CODE,
        failure: err.failure,
        error: err.message,
        ...(err.registryPath !== undefined ? { registryPath: err.registryPath } : {}),
      });
      return;
    }
    throw err;
  }
  const normalized = normalizeFolder(projectFolder);
  const project = list.find((entry) => normalizeFolder(entry.folder) === normalized);
  const worker = project?.workers.find((row) => row.id === seatId);
  if (!project || !worker) {
    sendJson(res, 404, { error: "Unknown seat." });
    return;
  }

  try {
    const profiles = await deps.loadProfiles?.();
    const profile = profiles?.profiles.find((item) => item.id === profileId);
    if (!profile) {
      sendJson(res, 400, { error: "Select a known worker profile before preparing this seat." });
      return;
    }
    // A seat has one owner regardless of its stale or selected harness.
    for (const harness of ["claude", "codex", "grok", "opencode", "muse", "antigravity"]) {
      await deps.activity.ensureIdle(worker.folder, harness);
    }
    const report = await prepareSeat(deps.setupDeps, {
      projectFolder: project.folder,
      seatFolder: worker.folder,
      harness: profile.harness,
    });
    await deps.writer.rmw((current) => {
      const entry = current.find((row) => normalizeFolder(row.folder) === normalized);
      if (!entry) {
        throw new Error("Unknown seat.");
      }
      setWorkerLastProfile(entry, seatId, profileId, {
        harness: profile.harness,
        model: seatModelAfterPrepare(entry, seatId, profile, adoptProfileModel === true),
      });
      return { list: current, result: undefined };
    });
    sendJson(res, 200, { ok: true, report });
  } catch (err: unknown) {
    const error = err as { code?: string; message?: string; seat?: unknown };
    if (error.code === "seat-prepare-failed") {
      sendJson(res, 409, {
        ok: false,
        error: {
          code: "seat-prepare-failed",
          message: error.message ?? "seat-prepare-failed",
          ...(error.seat !== undefined ? { report: error.seat } : {}),
        },
      });
      return;
    }
    if (typeof error.message === "string" && /unknown seat|worker not found/i.test(error.message)) {
      sendJson(res, 404, { error: "Unknown seat." });
      return;
    }
    sendJson(res, 500, { error: error.message ?? "Unknown error" });
  }
}

/* ------------------------------------------------------------------ */
/*  Main entry point                                                   */
/* ------------------------------------------------------------------ */

/**
 * Handle registry write routes. Returns true if the route was matched
 * and a response was sent; false if the route is not a registry route.
 */
export async function handleRegistryRoute(
  req: IncomingMessage,
  res: ServerResponse,
  route: RouteMatch,
  deps: RegistryRouteDeps,
): Promise<boolean> {
  const { method, path, url } = route;

  if (PROJECT_MUTATIONS.has(path)) {
    await handleProjectMutation(req, res, route, deps);
    return true;
  }

  if (method === "GET" && path === "/projects/workers") {
    await handleListWorkers(res, url, deps);
    return true;
  }

  if (method === "POST" && path === "/projects/workers/add") {
    await handleAddWorker(req, res, deps);
    return true;
  }

  if (method === "POST" && path === "/projects/workers/cancel") {
    await handleCancelWorker(req, res, deps);
    return true;
  }

  if (method === "POST" && path === "/projects/workers/remove") {
    await handleRemoveWorker(req, res, deps);
    return true;
  }

  if (method === "POST" && path === "/projects/seat-eligibility") {
    await handleSeatEligibility(req, res, deps);
    return true;
  }

  if (method === "POST" && path === "/projects/workers/prepare") {
    await handlePrepareWorker(req, res, deps);
    return true;
  }

  return false;
}

const PROJECT_MUTATIONS = new Set<string>(PROJECT_MUTATION_PATHS);

async function handleProjectMutation(
  req: IncomingMessage, res: ServerResponse, route: RouteMatch, deps: RegistryRouteDeps,
): Promise<void> {
  if (route.method !== "POST") {
    res.setHeader("Allow", "POST");
    sendJson(res, 405, { error: "Method not allowed." });
    return;
  }
  const raw = await readBody(req);
  if (!raw.ok) {
    sendJson(res, raw.status, { error: raw.message });
    return;
  }
  let payload: unknown;
  try { payload = JSON.parse(raw.text); } catch { /* handled below */ }
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    sendJson(res, 400, { error: "bad json" });
    return;
  }
  const {
    folder, name, order, pinned, create_folder, delete_files,
    create_github_repo, createGithubRepo, github_visibility, githubVisibility,
  } = payload as Record<string, unknown>;
  const { writer, setupDeps } = deps;
  try {
    switch (route.path) {
      case "/projects/order":
        if (!Array.isArray(order) || !order.every((value) => typeof value === "string")) throw new Error("bad json");
        await setProjectOrder(writer, order);
        break;
      case "/projects/scaffold": {
        if (typeof folder !== "string" || typeof name !== "string" || typeof create_folder !== "boolean") throw new Error("bad json");
        if (create_github_repo !== undefined && typeof create_github_repo !== "boolean") throw new Error("bad json");
        if (createGithubRepo !== undefined && typeof createGithubRepo !== "boolean") throw new Error("bad json");
        const rawVisibility = github_visibility ?? githubVisibility;
        if (rawVisibility !== undefined && rawVisibility !== "private" && rawVisibility !== "public") {
          throw new Error("bad json");
        }
        const wantGithubRepo = create_github_repo === true || createGithubRepo === true;
        const { workers, seat_eligibility, next_worker_number, githubWarning, ...project } =
          await scaffoldProject(writer, name, folder, create_folder, setupDeps.git, setupDeps.now, deps.devRoot, {
            createGithubRepo: wantGithubRepo,
            ...(rawVisibility ? { githubVisibility: rawVisibility } : {}),
            ...(deps.gh ? { gh: deps.gh } : {}),
          });
        sendJson(res, 200, {
          ...project,
          order: project.order ?? null,
          fleet_order: project.fleet_order ?? [],
          fleet_disabled: project.fleet_disabled ?? [],
          ...(workers?.length ? { workers } : {}),
          ...(seat_eligibility?.length ? { seat_eligibility } : {}),
          ...(typeof next_worker_number === "number" || (next_worker_number && Object.keys(next_worker_number).length)
            ? { next_worker_number } : {}),
          ...(githubWarning ? { githubWarning } : {}),
        });
        return;
      }
      case "/projects/pinned":
        if (typeof folder !== "string" || typeof pinned !== "boolean") throw new Error("bad json");
        await setProjectPinned(writer, folder, pinned);
        break;
      case "/projects/delete":
        if (typeof folder !== "string" || typeof delete_files !== "boolean") throw new Error("bad json");
        await deleteProject(writer, folder, delete_files, setupDeps.git, setupDeps.now);
        break;
      case "/projects/touch":
        if (typeof folder !== "string") throw new Error("bad json");
        await touchProject(writer, folder, setupDeps.now);
        break;
    }
    sendJson(res, 200, { ok: true });
  } catch (error) {
    sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
  }
}
