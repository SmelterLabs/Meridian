import { formatModelDisplayName } from "../mc/modelDisplayName";
import { normalizePersistedSeatModel, normPath } from "../mc/projectModel";
import {
  seatPresentation,
  type SeatPresentationSeat,
  type SeatRosterSnapshot,
} from "../mc/seatPresentation";

export interface OpenTileSession {
  readonly folder: string;
  readonly harness: string;
  readonly model: string;
  readonly projectFolder?: string | null;
}

function lastSegment(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : path;
}

function projectName(folder: string, projectFolder?: string | null): string {
  if (typeof projectFolder === "string" && projectFolder.trim()) return lastSegment(projectFolder.trim());
  const parts = folder.split(/[\\/]/).filter(Boolean);
  const leaf = parts[parts.length - 1] ?? folder;
  if (parts.length >= 2 && /^w\d+$/i.test(leaf)) return parts[parts.length - 2];
  return leaf;
}

function sameFolder(left: string | null | undefined, right: string): boolean {
  return typeof left === "string" && left.length > 0 && normPath(left) === normPath(right);
}

/**
 * One line per open tile whose live model differs from its seat after
 * `normalizePersistedSeatModel`, on the same harness. Nothing when none do.
 */
export function olderModelTileLines(
  seats: readonly SeatPresentationSeat[],
  sessions: readonly OpenTileSession[],
): string[] {
  const lines: string[] = [];
  for (const session of sessions) {
    const folder = session.folder.trim();
    const harness = session.harness.trim().toLowerCase();
    const rawModel = session.model.trim();
    if (!folder || !harness || !rawModel) continue;
    const seat = seats.find((candidate) => sameFolder(candidate.folder, folder));
    const seatHarness = typeof seat?.harness === "string" ? seat.harness.trim().toLowerCase() : "";
    if (!seat || !seatHarness || seatHarness !== harness) continue;
    const sessionModel = (normalizePersistedSeatModel(harness, rawModel) ?? rawModel).trim();
    const seatRaw = typeof seat.model === "string" ? seat.model.trim() : "";
    const seatModel = (normalizePersistedSeatModel(seat.harness, seatRaw) ?? seatRaw).trim();
    if (!sessionModel || !seatModel || sessionModel === seatModel) continue;
    const project = projectName(folder, session.projectFolder);
    const runningLabel = formatModelDisplayName(sessionModel, { provider: harness });
    const nextLabel = formatModelDisplayName(seatModel, { provider: harness });
    lines.push(`${project} ${seatPresentation(seat).label}: running ${runningLabel}, will start on ${nextLabel}`);
  }
  return lines;
}

function sessionsFromRoster(roster: SeatRosterSnapshot): OpenTileSession[] {
  const sessions: OpenTileSession[] = [];
  for (const session of roster.ptySessions ?? []) {
    if (session.alive === false || session.terminalKind === "freeform") continue;
    if (typeof session.harness !== "string" || typeof session.model !== "string" || typeof session.folder !== "string") continue;
    sessions.push({
      folder: session.folder,
      harness: session.harness,
      model: session.model,
      projectFolder: session.registeredSeat?.projectFolder,
    });
  }
  return sessions;
}

/** Open-tile lines from the roster the rail already publishes. */
export function olderModelTilesFromRoster(roster: SeatRosterSnapshot): string[] {
  return olderModelTileLines(roster.workers, sessionsFromRoster(roster));
}
