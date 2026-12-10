import { requestBridge } from "./http";
import { HttpTransportError } from "./types";
import { resolveBridgeUrl, type BridgeLocation } from "../settings/bridgeClient";

import type {
  ProjectOverlapsBase,
  ProjectOverlapsCoverage,
  ProjectOverlapsPath,
  ProjectOverlapsResponse,
  ProjectOverlapsSeat,
  ProjectOverlapsSeatState,
} from "../../../../shared/contracts/project-overlaps";

export type {
  ProjectOverlapsBase,
  ProjectOverlapsCoverage,
  ProjectOverlapsPath,
  ProjectOverlapsResponse,
  ProjectOverlapsSeat,
  ProjectOverlapsSeatState,
};

export type ProjectOverlapsClientErrorCode =
  | "connection_failed"
  | "invalid_request"
  | "invalid_response"
  | "request_failed";

export class ProjectOverlapsClientError extends Error {
  readonly name = "ProjectOverlapsClientError";

  constructor(
    message: string,
    readonly code: ProjectOverlapsClientErrorCode,
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface ProjectOverlapsClientOptions {
  readonly fetchImpl?: typeof fetch;
  readonly token?: string | null;
  readonly baseUrl?: string;
  readonly location?: BridgeLocation;
  readonly signal?: AbortSignal;
}

export interface ProjectOverlapsRequest {
  readonly projectKey: string;
}

const CONNECTION_FAILED_MESSAGE = "Couldn't reach the project overlap service. Try again.";
const INVALID_RESPONSE_MESSAGE = "The project overlap service returned an invalid response. Try again.";
/** Public error text is shown as-is, so it is bounded here too. */
const ERROR_TEXT_CAP = 300;

const SEAT_STATES: readonly ProjectOverlapsSeatState[] = ["scanned", "capped", "failed", "skipped"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function nullableString(value: unknown): value is string | null {
  return value === null || isNonEmptyString(value);
}

function stringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  if (!value.every((entry): entry is string => typeof entry === "string")) return null;
  return [...value];
}

function normalizeBase(value: unknown): ProjectOverlapsBase | null | undefined {
  if (value === null) return null;
  if (!isRecord(value) || !isNonEmptyString(value.ref) || !isNonEmptyString(value.sha)) return undefined;
  return { ref: value.ref, sha: value.sha };
}

function normalizeSeat(value: unknown): ProjectOverlapsSeat | null {
  if (!isRecord(value)) return null;
  if (!isNonEmptyString(value.seatId) || !isNonEmptyString(value.label)) return null;
  if (!SEAT_STATES.some((state) => state === value.state)) return null;
  if (!nullableString(value.branch) || !nullableString(value.headSha)) return null;
  if (typeof value.detachedHead !== "boolean") return null;
  const base = normalizeBase(value.base);
  if (base === undefined) return null;
  if (!(value.changedPaths === null || isNonNegativeInt(value.changedPaths))) return null;
  if (!nullableString(value.observedAt) || !nullableString(value.note)) return null;
  return {
    seatId: value.seatId,
    label: value.label,
    state: value.state as ProjectOverlapsSeatState,
    branch: value.branch,
    detachedHead: value.detachedHead,
    headSha: value.headSha,
    base,
    changedPaths: value.changedPaths,
    observedAt: value.observedAt,
    note: value.note,
  };
}

function normalizeOverlap(value: unknown, seatIds: ReadonlySet<string>): ProjectOverlapsPath | null {
  if (!isRecord(value) || !isNonEmptyString(value.path) || typeof value.renamed !== "boolean") return null;
  const seats = stringArray(value.seats);
  // A shared path names at least two distinct seats, all of them in the seat list.
  if (!seats || seats.length < 2 || new Set(seats).size !== seats.length) return null;
  if (!seats.every((seat) => seatIds.has(seat))) return null;
  return { path: value.path, seats, renamed: value.renamed };
}

/**
 * Validate an unknown JSON body as a project-overlaps response. Anything that
 * is not the contract shape is an invalid response, never a partial guess.
 */
export function parseProjectOverlapsResponse(body: unknown): ProjectOverlapsResponse {
  const invalid = (): ProjectOverlapsClientError =>
    new ProjectOverlapsClientError(INVALID_RESPONSE_MESSAGE, "invalid_response");
  if (!isRecord(body)) throw invalid();
  if (body.schema !== "meridian-project-overlaps/v1" || body.scope !== "worktree-vs-head") throw invalid();
  if (!isNonEmptyString(body.projectKey) || !isNonEmptyString(body.generatedAt)) throw invalid();
  if (!Array.isArray(body.seats) || !Array.isArray(body.overlaps)) throw invalid();
  const seats: ProjectOverlapsSeat[] = [];
  for (const entry of body.seats) {
    const seat = normalizeSeat(entry);
    if (!seat || seats.some((known) => known.seatId === seat.seatId)) throw invalid();
    seats.push(seat);
  }
  const seatIds = new Set(seats.map((seat) => seat.seatId));
  const overlaps: ProjectOverlapsPath[] = [];
  for (const entry of body.overlaps) {
    const overlap = normalizeOverlap(entry, seatIds);
    if (!overlap) throw invalid();
    overlaps.push(overlap);
  }
  const coverage = body.coverage;
  if (
    !isRecord(coverage) ||
    !isNonNegativeInt(coverage.registeredSeats) ||
    !isNonNegativeInt(coverage.scannedSeats) ||
    !isNonNegativeInt(coverage.omittedSeats) ||
    typeof coverage.partial !== "boolean"
  ) {
    throw invalid();
  }
  // The counts must describe the seats actually listed: every registry entry is listed or omitted,
  // and the scanned count is exactly the listed seats that were read.
  const read = seats.filter((seat) => seat.state === "scanned" || seat.state === "capped").length;
  if (seats.length + coverage.omittedSeats !== coverage.registeredSeats || coverage.scannedSeats !== read) {
    throw invalid();
  }
  // "Complete" is only believable when every registry entry was listed and fully scanned.
  if (!coverage.partial && (coverage.omittedSeats > 0 || seats.some((seat) => seat.state !== "scanned"))) {
    throw invalid();
  }
  const notes = stringArray(coverage.notes);
  if (!notes) throw invalid();
  return {
    schema: "meridian-project-overlaps/v1",
    projectKey: body.projectKey,
    generatedAt: body.generatedAt,
    scope: "worktree-vs-head",
    overlaps,
    seats,
    coverage: {
      registeredSeats: coverage.registeredSeats,
      scannedSeats: coverage.scannedSeats,
      omittedSeats: coverage.omittedSeats,
      partial: coverage.partial,
      notes,
    },
  };
}

/**
 * GET /project-overlaps?project=<registered key>: one bounded read-only scan
 * of the project's registered seats. The response must name the requested
 * project; an answer for any other project is invalid.
 */
export async function getProjectOverlaps(
  options: ProjectOverlapsClientOptions,
  request: ProjectOverlapsRequest,
): Promise<ProjectOverlapsResponse> {
  if (!request || !isNonEmptyString(request.projectKey)) {
    throw new ProjectOverlapsClientError("projectKey must be a non-empty string", "invalid_request");
  }
  const url =
    `${resolveBridgeUrl(options.baseUrl, options.location).replace(/\/+$/, "")}` +
    `/project-overlaps?project=${encodeURIComponent(request.projectKey)}`;
  let res: Response;
  try {
    res = await requestBridge(url, { method: "GET", signal: options.signal }, options);
  } catch (error) {
    if (options.signal?.aborted) throw error;
    if (error instanceof HttpTransportError) {
      const message = typeof error.body.error === "string" ? error.body.error.slice(0, ERROR_TEXT_CAP) : "";
      throw new ProjectOverlapsClientError(message || `Bridge HTTP ${error.status}`, "request_failed", error.status);
    }
    throw new ProjectOverlapsClientError(CONNECTION_FAILED_MESSAGE, "connection_failed");
  }

  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new ProjectOverlapsClientError(INVALID_RESPONSE_MESSAGE, "invalid_response", res.status);
  }
  const parsed = parseProjectOverlapsResponse(body);
  if (parsed.projectKey !== request.projectKey) {
    throw new ProjectOverlapsClientError(INVALID_RESPONSE_MESSAGE, "invalid_response", res.status);
  }
  return parsed;
}
