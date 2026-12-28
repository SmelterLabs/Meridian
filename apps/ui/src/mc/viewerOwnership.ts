import { HttpTransportError } from "../transport/types";

/**
 * Viewer ownership (slice F-E, updated for Slice I-UI): one resize/input owner
 * per PTY, every other viewer a read-only observer. The runtime enforces this;
 * this module is the UI's half — stable viewer identity, ownership calls, and
 * role resolution.
 *
 * Truthful identity contract:
 * - Identity is unique per live document, minted fresh in memory and stable across
 *   module consumers and reconnects within that live document.
 * - Cloned sessionStorage (from window.open, duplicate tab, opener references, etc.)
 *   must NEVER restore authority.
 * - Reload creates a new document (with a fresh in-memory viewer ID) and may require
 *   the existing "Take control" action if the previous owner still holds the lease.
 * - No identity arbitration machinery is introduced.
 */

/** WS event topic the runtime broadcasts ownership changes on. */
export const OWNER_EVENT = "pty:owner";

/** `code` in the daemon's 409 ownership-conflict bodies. */
export const OWNER_CONFLICT_CODE = "owner_conflict";

/** `code` in the daemon's 404 claim-on-missing-terminal body (not a legacy server). */
export const NO_SUCH_SESSION_CODE = "no_such_session";

/** `code` in the daemon's 400 version-mismatch body. */
export const VERSION_MISMATCH_CODE = "version_mismatch";

/** Must match `VIEWER_PROTOCOL_VERSION` in apps/runtime/src/pty/mod.rs. */
export const VIEWER_PROTOCOL_VERSION = 1;

let viewerOverride: string | null = null;
let fallbackViewer: string | null = null;
let documentViewerMap = new WeakMap<object, string>();

function randomViewerId(): string {
  const cryptoObj = (globalThis as {
    crypto?: {
      randomUUID?: () => string;
      getRandomValues?: <T extends ArrayBufferView | null>(array: T) => T;
    };
  }).crypto;

  if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
    try {
      return cryptoObj.randomUUID();
    } catch {
      // In insecure contexts or certain runtimes randomUUID may throw
    }
  }

  if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
    try {
      const bytes = new Uint8Array(16);
      cryptoObj.getRandomValues(bytes);
      bytes[6] = (bytes[6] & 0x0f) | 0x40; // RFC 4122 v4
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    } catch {
      // Fall through to math fallback
    }
  }

  return `viewer-${Date.now().toString(36)}-${Math.floor(Math.random() * 0xffffff).toString(36)}`;
}

/**
 * Mint or retrieve this live document's stable viewer id in memory.
 * Per-document in memory: stable for module consumers and reconnect within the same document.
 * Cloned sessionStorage must never restore authority.
 */
export function getViewerId(): string {
  if (viewerOverride) return viewerOverride;

  if (typeof document !== "undefined" && document !== null) {
    const doc = document as object;
    let id = documentViewerMap.get(doc);
    if (!id) {
      id = randomViewerId();
      documentViewerMap.set(doc, id);
    }
    return id;
  }

  if (!fallbackViewer) {
    fallbackViewer = randomViewerId();
  }
  return fallbackViewer;
}

/** Test seam — pin the viewer id. */
export function setViewerIdForTesting(id: string): void {
  viewerOverride = id;
}

/** Test seam — drop the pinned and cached ids. */
export function clearViewerIdForTesting(): void {
  viewerOverride = null;
  fallbackViewer = null;
  documentViewerMap = new WeakMap<object, string>();
}

export interface OwnerState {
  owner: string | null;
  epoch: number;
  version: number;
}

export type OwnershipRole = "owner" | "observer" | "unknown" | "legacy" | "blocked";

export function roleFor(state: OwnerState | null, viewerId: string): OwnershipRole {
  if (!state || state.owner === null) return "unknown";
  return state.owner === viewerId ? "owner" : "observer";
}

/** True only for the daemon's typed 409 ownership conflict. */
export function isOwnerConflictError(error: unknown): boolean {
  return (
    error instanceof HttpTransportError &&
    error.status === 409 &&
    error.body?.code === OWNER_CONFLICT_CODE
  );
}

/** True only for the daemon's typed 400 version mismatch. */
export function isVersionMismatchError(error: unknown): boolean {
  return (
    error instanceof HttpTransportError &&
    error.status === 400 &&
    error.body?.code === VERSION_MISMATCH_CODE
  );
}

/**
 * Sort a claim failure: a confirmed conflict parks the tile as an observer,
 * a positively-identified pre-ownership server runs legacy, and EVERYTHING
 * else — mismatch, overload, transport failure, unparsable payload — blocks
 * the tile read-only. The tile never assumes ownership without confirmation.
 */
export type ClaimFailureKind = "conflict" | "legacy" | "blocked";

export function claimFailureKind(error: unknown): ClaimFailureKind {
  if (isOwnerConflictError(error)) return "conflict";
  if (isLegacyServerError(error)) return "legacy";
  return "blocked";
}

/** Banner-safe human reason for a blocked claim. */
export function claimFailureReason(error: unknown): string {
  if (error instanceof HttpTransportError && error.message) return error.message.slice(0, 300);
  if (error instanceof Error && error.message) return error.message.slice(0, 300);
  return "Unknown ownership error";
}

/**
 * True when the claim endpoint is missing because the server predates
 * ownership. A 404 that carries `no_such_session` is the NEW server saying
 * the terminal is gone — that is not a legacy server.
 */
export function isLegacyServerError(error: unknown): boolean {
  return (
    error instanceof HttpTransportError &&
    error.status === 404 &&
    error.body?.code !== NO_SUCH_SESSION_CODE
  );
}

/** True only for the daemon's typed 404: no terminal has this id (yet, or any more). */
export function isNoSuchSessionError(error: unknown): boolean {
  return (
    error instanceof HttpTransportError &&
    error.status === 404 &&
    error.body?.code === NO_SUCH_SESSION_CODE
  );
}

/** Parse a claim/owner/broadcast payload; null when it is not an owner snapshot. */
export function ownerStateFromPayload(payload: unknown): OwnerState | null {
  if (!payload || typeof payload !== "object") return null;
  const { owner, epoch, version } = payload as Record<string, unknown>;
  if (owner !== null && typeof owner !== "string") return null;
  if (typeof epoch !== "number" || !Number.isSafeInteger(epoch)) return null;
  const resolved = version === undefined ? VIEWER_PROTOCOL_VERSION : version;
  if (typeof resolved !== "number" || !Number.isSafeInteger(resolved)) return null;
  return { owner, epoch, version: resolved };
}

/**
 * Minimal transport seam: the generic `Transport["call"]` and the test
 * doubles both satisfy it.
 */
export interface OwnershipCaller {
  call: (name: string, args?: Record<string, unknown>) => Promise<unknown>;
}

type Caller = OwnershipCaller;

function snapshotOrThrow(payload: unknown, where: string): OwnerState {
  const state = ownerStateFromPayload(payload);
  if (!state) throw new Error(`${where} returned an unparsable owner snapshot`);
  return state;
}

/** Claim the terminal, or explicitly take it over from another holder. */
export async function claimOwnership(
  transport: Caller,
  id: string,
  viewerId: string,
  opts: { takeover?: boolean } = {},
): Promise<OwnerState> {
  const payload = await transport.call("pty_claim", {
    id,
    viewer: viewerId,
    version: VIEWER_PROTOCOL_VERSION,
    takeover: opts.takeover === true,
  });
  return snapshotOrThrow(payload, `pty_claim for ${id}`);
}

/** Read one terminal's current owner snapshot. */
export async function fetchOwner(transport: Caller, id: string): Promise<OwnerState> {
  const payload = await transport.call("pty_owner", { id });
  return snapshotOrThrow(payload, `pty_owner for ${id}`);
}

/** Release the terminal. Best-effort teardown: never throws. */
export async function releaseOwnership(
  transport: Caller,
  id: string,
  viewerId: string,
): Promise<void> {
  try {
    await transport.call("pty_release", { id, viewer: viewerId });
  } catch {
    // Teardown races a dying socket; the terminal frees by takeover anyway.
  }
}
