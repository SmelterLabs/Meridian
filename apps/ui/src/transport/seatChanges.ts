import { requestBridge } from "./http";
import { HttpTransportError } from "./types";
import { resolveBridgeUrl, type BridgeLocation } from "../settings/bridgeClient";

import type {
  SeatChangesBase,
  SeatChangesCounts,
  SeatChangesCoverage,
  SeatChangesFile,
  SeatChangesFileDiff,
  SeatChangesFileStatus,
  SeatChangesResponse,
  SeatChangesSharedPath,
  SeatChangesTruncation,
} from "../../../../shared/contracts/seat-changes";

export type {
  SeatChangesBase,
  SeatChangesCounts,
  SeatChangesCoverage,
  SeatChangesFile,
  SeatChangesFileDiff,
  SeatChangesFileStatus,
  SeatChangesResponse,
  SeatChangesSharedPath,
  SeatChangesTruncation,
};

export type SeatChangesClientErrorCode =
  | "connection_failed"
  | "invalid_request"
  | "invalid_response"
  | "request_failed";

export class SeatChangesClientError extends Error {
  readonly name = "SeatChangesClientError";

  constructor(
    message: string,
    readonly code: SeatChangesClientErrorCode,
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface SeatChangesClientOptions {
  readonly fetchImpl?: typeof fetch;
  readonly token?: string | null;
  readonly baseUrl?: string;
  readonly location?: BridgeLocation;
  readonly signal?: AbortSignal;
}

export interface SeatChangesRequest {
  readonly folder: string;
  readonly path?: string;
}

const CONNECTION_FAILED_MESSAGE = "Couldn't reach the seat-changes service. Try again.";
const INVALID_RESPONSE_MESSAGE =
  "The seat-changes service returned an invalid response. Try again.";

const FILE_STATUSES: readonly SeatChangesFileStatus[] = [
  "modified",
  "added",
  "deleted",
  "renamed",
  "untracked",
  "copied",
  "unmerged",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isNullableCount(value: unknown): value is number | null {
  return value === null || isNonNegativeInt(value);
}

function isFileStatus(value: unknown): value is SeatChangesFileStatus {
  return FILE_STATUSES.some((status) => status === value);
}

function stringArray(value: unknown): readonly string[] | null {
  if (!Array.isArray(value)) return null;
  if (!value.every((entry): entry is string => typeof entry === "string")) return null;
  return [...value];
}

function normalizeFile(value: unknown): SeatChangesFile | null {
  if (!isRecord(value)) return null;
  if (typeof value.path !== "string" || value.path.length === 0) return null;
  if (!(value.oldPath === null || typeof value.oldPath === "string")) return null;
  if (!isFileStatus(value.status)) return null;
  if (typeof value.staged !== "boolean" || typeof value.unstaged !== "boolean") return null;
  if (!isNullableCount(value.additions) || !isNullableCount(value.deletions)) return null;
  if (typeof value.binary !== "boolean") return null;
  return {
    path: value.path,
    oldPath: value.oldPath,
    status: value.status,
    staged: value.staged,
    unstaged: value.unstaged,
    additions: value.additions,
    deletions: value.deletions,
    binary: value.binary,
  };
}

function normalizeSharedPath(value: unknown): SeatChangesSharedPath | null {
  if (!isRecord(value)) return null;
  if (typeof value.path !== "string" || value.path.length === 0) return null;
  const seats = stringArray(value.seats);
  if (!seats || seats.length === 0) return null;
  return { path: value.path, seats };
}

function normalizeFileDiff(value: unknown): SeatChangesFileDiff | null {
  if (value === null) return null;
  if (!isRecord(value)) return null;
  if (typeof value.path !== "string" || value.path.length === 0) return null;
  if (
    typeof value.available !== "boolean" ||
    typeof value.binary !== "boolean" ||
    typeof value.untracked !== "boolean"
  ) {
    return null;
  }
  if (typeof value.diff !== "string") return null;
  if (typeof value.truncated !== "boolean") return null;
  if (!isNonNegativeInt(value.byteCap)) return null;
  return {
    path: value.path,
    available: value.available,
    binary: value.binary,
    untracked: value.untracked,
    diff: value.diff,
    truncated: value.truncated,
    byteCap: value.byteCap,
  };
}

/**
 * Validate an unknown JSON body as a seat-changes response. Anything that
 * is not the contract shape is an invalid response, never a partial guess.
 */
export function parseSeatChangesResponse(body: unknown): SeatChangesResponse {
  const invalid = (): SeatChangesClientError =>
    new SeatChangesClientError(INVALID_RESPONSE_MESSAGE, "invalid_response");
  if (!isRecord(body)) throw invalid();
  if (body.schema !== "meridian-seat-changes/v1") throw invalid();
  for (const key of ["folder", "projectFolder", "seatId", "branch", "headSha", "generatedAt"] as const) {
    if (typeof body[key] !== "string" || (body[key] as string).length === 0) throw invalid();
  }
  if (typeof body.detachedHead !== "boolean") throw invalid();
  if (!isRecord(body.base) || typeof body.base.ref !== "string" || typeof body.base.sha !== "string") {
    throw invalid();
  }
  if (!isNonNegativeInt(body.ahead) || !isNonNegativeInt(body.behind)) throw invalid();
  if (
    !isRecord(body.counts) ||
    !isNonNegativeInt(body.counts.dirty) ||
    !isNonNegativeInt(body.counts.untracked) ||
    !isNonNegativeInt(body.counts.ignored)
  ) {
    throw invalid();
  }
  if (!Array.isArray(body.files)) throw invalid();
  const files: SeatChangesFile[] = [];
  for (const entry of body.files) {
    const file = normalizeFile(entry);
    if (!file) throw invalid();
    files.push(file);
  }
  if (!Array.isArray(body.sharedPaths)) throw invalid();
  const sharedPaths: SeatChangesSharedPath[] = [];
  for (const entry of body.sharedPaths) {
    const shared = normalizeSharedPath(entry);
    if (!shared) throw invalid();
    sharedPaths.push(shared);
  }
  if (!("file" in body)) throw invalid();
  const file = normalizeFileDiff(body.file);
  if (body.file !== null && !file) throw invalid();
  if (
    !isRecord(body.coverage) ||
    body.coverage.scope !== "worktree-vs-head" ||
    typeof body.coverage.partial !== "boolean"
  ) {
    throw invalid();
  }
  const notes = stringArray(body.coverage.notes);
  if (!notes) throw invalid();
  if (
    !isRecord(body.truncation) ||
    typeof body.truncation.filesCapped !== "boolean" ||
    !isNonNegativeInt(body.truncation.totalFiles) ||
    !isNonNegativeInt(body.truncation.fileCap)
  ) {
    throw invalid();
  }
  return {
    schema: "meridian-seat-changes/v1",
    folder: body.folder as string,
    projectFolder: body.projectFolder as string,
    seatId: body.seatId as string,
    branch: body.branch as string,
    detachedHead: body.detachedHead,
    headSha: body.headSha as string,
    base: { ref: body.base.ref as string, sha: body.base.sha as string },
    ahead: body.ahead,
    behind: body.behind,
    counts: {
      dirty: body.counts.dirty as number,
      untracked: body.counts.untracked as number,
      ignored: body.counts.ignored as number,
    },
    files,
    sharedPaths,
    file,
    generatedAt: body.generatedAt as string,
    coverage: { scope: "worktree-vs-head", partial: body.coverage.partial, notes },
    truncation: {
      filesCapped: body.truncation.filesCapped as boolean,
      totalFiles: body.truncation.totalFiles as number,
      fileCap: body.truncation.fileCap as number,
    },
  };
}

/**
 * Future GET /seat-changes route: read-only seat Git overview, with an
 * optional bounded diff for one selected path. The route is not wired yet;
 * this client defines its shape ahead of the integration window.
 */
export async function getSeatChanges(
  options: SeatChangesClientOptions,
  request: SeatChangesRequest,
): Promise<SeatChangesResponse> {
  if (!request || typeof request.folder !== "string" || request.folder.length === 0) {
    throw new SeatChangesClientError("folder must be a non-empty string", "invalid_request");
  }
  if (request.path !== undefined && (typeof request.path !== "string" || request.path.length === 0)) {
    throw new SeatChangesClientError("path must be a non-empty string", "invalid_request");
  }
  const query =
    `folder=${encodeURIComponent(request.folder)}` +
    (request.path !== undefined ? `&path=${encodeURIComponent(request.path)}` : "");
  const url = `${resolveBridgeUrl(options.baseUrl, options.location).replace(/\/+$/, "")}/seat-changes?${query}`;
  let res: Response;
  try {
    res = await requestBridge(url, {
      method: "GET",
      signal: options.signal,
    }, options);
  } catch (error) {
    if (error instanceof HttpTransportError) {
      const message = error.message;
      throw new SeatChangesClientError(message, "request_failed", error.status);
    }
    throw new SeatChangesClientError(CONNECTION_FAILED_MESSAGE, "connection_failed");
  }

  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new SeatChangesClientError(INVALID_RESPONSE_MESSAGE, "invalid_response", res.status);
  }
  return parseSeatChangesResponse(body);
}
