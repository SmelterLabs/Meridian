import { useLayoutEffect, useState, useEffect, useSyncExternalStore } from "react";
import type { IDockviewPanelProps } from "dockview-react";
import { TerminalTile } from "./TerminalTile";
import type { TerminalExportPayload } from "./terminalExport";
import { SliceStrip } from "./SliceStrip";
import { getTerminal } from "./terminalRegistry";
import { getActivityFreshness, subscribeActivityFreshness } from "../transport/workerActivity";
import { getWorkerActivity, subscribeWorkerActivity } from "./workerActivity";
import type { RegisteredSeatIdentity, TerminalKind, RegisteredStartResult } from "./registeredSeat";

export type TermParams = {
  harness: string;
  folder: string;
  model?: string;
  profileId?: string | null;
  /** The Bridge-managed account the CLI logs in to (claude/codex only). */
  accountId?: string | null;
  effort?: string;
  permissionMode?: string;
  resume?: string;
  seatRole?: string;
  /** User's global Fast toggle. Omitted stays on standard speed. */
  fast?: boolean;
  sessionId: string;
  attach?: boolean;
  persistent?: boolean;
  serialized?: string;
  stageActive?: boolean;
  registeredSeat?: RegisteredSeatIdentity;
  terminalKind?: TerminalKind;
  attachmentIntent?: "normal" | "observe";
  generation?: string;
  onRespawn?: () => void;
  onAutoClose?: (termination?: Promise<void>, exitSessionId?: string, exitGeneration?: string) => void;
  onStatusChange?: (status: "live" | "dead") => void;
  onAdoptSession?: (result: RegisteredStartResult) => void;
  onNotice?: (message: string) => void;
};

/**
 * Download plumbing for the tile transcript export (slice F-B). The tile
 * stays callback-only; the panel turns the payload into a local UTF-8
 * plain-text download. No upload, no network, no auto-export.
 */
export interface TranscriptDownloadEnv {
  createAnchor: () => HTMLAnchorElement;
  createURL: (blob: Blob) => string;
  revokeURL: (url: string) => void;
  delayRevoke: (callback: () => void) => void;
}

const browserDownloadEnv: TranscriptDownloadEnv = {
  createAnchor: () => document.createElement("a"),
  createURL: (blob: Blob) => URL.createObjectURL(blob),
  revokeURL: (url: string) => URL.revokeObjectURL(url),
  // Revoking in a later task: the click dispatch must own the URL first.
  delayRevoke: (callback: () => void) => {
    setTimeout(callback, 1000);
  },
};

/** Bounded local filename for a transcript: terminal-<seat>-L<from>-<to>.txt. */
export function transcriptFilename(seatId: string, from: number, to: number): string {
  const safe =
    seatId
      .replace(/[^a-zA-Z0-9-_]/g, "_")
      .replace(/_+/g, "_")
      .replace(/^_|_$/g, "")
      .slice(0, 32) || "seat";
  return `terminal-${safe}-L${from}-${to}.txt`;
}

export function downloadTranscriptFile(
  text: string,
  filename: string,
  env: TranscriptDownloadEnv = browserDownloadEnv,
): { ok: true } | { ok: false; error: string } {
  try {
    const anchor = env.createAnchor();
    const url = env.createURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
    anchor.href = url;
    anchor.download = filename;
    anchor.click();
    env.delayRevoke(() => env.revokeURL(url));
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Panel body: the slice strip as a full-width row directly under the tab
 * header, then the terminal filling the rest (the maintainer, 2026-10-03: in the header
 * the strip got only the leftover width beside the badge and was unreadable).
 * The strip mounts only when the row carries slice metadata, so its arrival or
 * departure changes the terminal's height; the tile re-measures its host on
 * `flushLayout`, nudged here on that change.
 */
export function TerminalPanel(props: IDockviewPanelProps<TermParams>) {
  const [params, setParams] = useState(props.params);
  useEffect(() => {
    setParams((prev) => ({ ...prev, ...props.params }));
  }, [props.params]);
  useEffect(() => {
    const disposable = props.api?.onDidParametersChange?.((newParams) => {
      const fullParams = props.api?.getParameters?.<TermParams>();
      setParams((prev) => ({
        ...prev,
        ...(fullParams ?? {}),
        ...((newParams as Partial<TermParams>) ?? {}),
      }));
    });
    return () => {
      disposable?.dispose?.();
    };
  }, [props.api]);

  const {
    harness,
    folder,
    model,
    profileId,
    accountId,
    effort,
    permissionMode,
    resume,
    seatRole,
    fast,
    sessionId,
    attach,
    serialized,
    registeredSeat,
    terminalKind,
    attachmentIntent,
    generation,
    onRespawn,
    onAutoClose,
    onStatusChange,
    onAdoptSession,
    onNotice,
  } = params;

  const activity = useSyncExternalStore(
    subscribeWorkerActivity,
    () => getWorkerActivity(sessionId),
    () => getWorkerActivity(sessionId),
  );
  const observation = useSyncExternalStore(subscribeActivityFreshness,
    () => getActivityFreshness(activity.executionId), () => getActivityFreshness(activity.executionId));
  const hasSlice = observation.revision === activity.revision && !!observation.slice;
  useLayoutEffect(() => {
    getTerminal(sessionId)?.flushLayout();
  }, [sessionId, hasSlice]);
  const [exportError, setExportError] = useState<string | null>(null);
  const handleExport = (payload: TerminalExportPayload) => {
    setExportError(null);
    const result = downloadTranscriptFile(
      payload.text,
      transcriptFilename(sessionId, payload.lines.from, payload.lines.to),
    );
    if (!result.ok) setExportError(`Export failed: ${result.error}`);
  };
  return (
    <div className="mc-panel-body">
      {exportError && (
        <div className="mc-stage-error" role="alert">{exportError}</div>
      )}
      <SliceStrip activity={activity} />
      <div className="mc-panel-terminal">
        <TerminalTile
          key={sessionId}
          id={sessionId}
          activity={activity}
          program={harness}
          cwd={folder}
          model={model}
          effort={effort}
          permissionMode={permissionMode}
          resume={resume}
          seatRole={seatRole}
          profileId={profileId}
          accountId={accountId}
          fast={fast}
          attach={attach}
          serialized={serialized}
          registeredSeat={registeredSeat}
          terminalKind={terminalKind}
          attachmentIntent={attachmentIntent}
          generation={generation}
          panelApi={props.api}
          onRespawn={onRespawn}
          onAutoClose={onAutoClose}
          onStatusChange={onStatusChange}
          onAdoptSession={onAdoptSession}
          onNotice={onNotice}
          onExport={handleExport}
        />
      </div>
    </div>
  );
}
