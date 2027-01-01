import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { Terminal } from "@xterm/xterm";
import type { TerminalSearchMatch } from "./terminalSearch";
import { exportLines, type TerminalExportPayload } from "./terminalExport";
import { claimFailureReason, fetchOwner, isOwnerConflictError, ownerStateFromPayload, type OwnershipRole } from "./viewerOwnership";
import type { TerminalKind } from "./TerminalPanel";
import { HeldTerminalReplies } from "./heldTerminalReplies";
import { TerminalChrome, readBufferCells, searchSelectingTiles, type TerminalScanTarget } from "./terminal/TerminalChrome";
import { mountTerminalTile, TERMINAL_SCROLLBACK } from "./terminal/mountTerminalTile";
import { transport } from "./terminal/terminalConnection";
import { useConfirmDialog } from "../components/ConfirmDialog";
import "@xterm/xterm/css/xterm.css";

/** Optional Dockview panel API — used only to drop the heavy serialized seed after paint. */
export type TerminalPanelApi = {
  updateParameters: (params: Record<string, unknown>) => void;
};

export type TerminalTileProps = {
  id: string;
  program: string;
  cwd: string;
  model?: string;
  effort?: string;
  permissionMode?: string;
  resume?: string;
  terminalRole?: string;
  /** The profile (harness + model + effort + account) this tile launches
   *  under. Sent as `profile_id` on pty_start so the Bridge launches the CLI
   *  under that profile's account; omitted when the tile has no known profile. */
  profileId?: string | null;
  /** The account the Bridge injects (wire: account_id, read before profile_id). */
  accountId?: string | null;
  /** User's global Fast toggle. Defaults false for premium billing safety. */
  fast?: boolean;
  kickoff?: string;
  /** true = attach to an already-running pty (skip pty_start). */
  attach?: boolean;
  /** xterm buffer to restore on open (pop-out / redock handoff). Bytes preferred. */
  serialized?: string | Uint8Array;
  /** When present, seed is cleared from panel params after the first successful write. */
  panelApi?: TerminalPanelApi;
  onRespawn?: () => void;
  onAutoClose?: (termination: Promise<void>, exitSessionId?: string, exitGeneration?: string) => void;
  onStatusChange?: (status: "live" | "dead") => void;
  /** Tile edge + badge. Defaults quiet so a tile with no report stays idle. */
  /** Receives the sanitized transcript payload; the tile never copies or downloads itself. */
  onExport?: (payload: TerminalExportPayload) => void;
  terminalKind?: TerminalKind;
  attachmentIntent?: "normal" | "observe";
  generation?: string;
  onNotice?: (message: string) => void;
};

export type TileOwnership = {
  role: OwnershipRole;
  holder: string | null;
  epoch: number;
  reason: string | null;
};

export function TerminalTile({
  id,
  program,
  cwd,
  model,
  effort,
  permissionMode,
  resume,
  terminalRole,
  profileId,
  accountId,
  fast = false,
  kickoff,
  attach = false,
  serialized,
  panelApi,
  onRespawn,
  onAutoClose,
  onStatusChange,
  onExport,
  terminalKind,
  attachmentIntent = "normal",
  generation: _generation,
  onNotice,
}: TerminalTileProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const hasStartedRef = useRef(false);
  const generationRef = useRef(_generation);
  generationRef.current = _generation;
  const [dead, setDead] = useState(false);
  const [deadLabel, setDeadLabel] = useState("Process exited");
  const termRef = useRef<Terminal | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  // Bumped when the terminal is recreated while search is open, so
  // the bar drops dead rows and rescans the new instance.
  const [scanEpoch, setScanEpoch] = useState(0);

  const takenControlRef = useRef(false);
  const isObservingOnly = (): boolean => {
    return attachmentIntent === "observe" && !takenControlRef.current;
  };

  // F-E viewer ownership: one resize/input owner per PTY. Only a confirmed
  // claim (or a confirmed owner round-trip after reconnect) makes this tab
  // the owner; conflict parks it as a read-only observer and any other
  // failure blocks it read-only with the reason visible. The ref mirrors the
  // state for the terminal effect, which must not re-run when the role changes.
  const [ownership, setOwnership] = useState<TileOwnership>({ role: "unknown", holder: null, epoch: 0, reason: null });
  const ownershipRef = useRef(ownership);
  // Terminal replies xterm produced while this tile's own claim was still in
  // flight; sent the moment the claim confirms. See heldTerminalReplies.ts.
  const heldRepliesRef = useRef(new HeldTerminalReplies());
  const sendHeldRepliesRef = useRef<(() => void) | null>(null);
  const dropWaitingKeysRef = useRef<(() => void) | null>(null);
  const reportColorSchemeRef = useRef<(() => void) | null>(null);
  const reconcileRef = useRef<(() => void) | null>(null);
  const reclaimRef = useRef<((takeover: boolean) => void) | null>(null);
  const applyOwnership = (
    role: OwnershipRole,
    holder: string | null,
    epoch: number,
    reason: string | null = null,
  ) => {
    // Epoch gate: claim responses and broadcasts apply in epoch order and a
    // delayed pre-takeover snapshot is dropped, never applied over newer info.
    if (epoch < ownershipRef.current.epoch) return;
    const effectiveRole = isObservingOnly() && (role === "owner" || role === "legacy") ? "observer" : role;
    const wasReadOnly = isReadOnly();
    ownershipRef.current = { role: effectiveRole, holder, epoch, reason };
    // Flip stdin only on a real transition: owners leave the default alone.
    const term = termRef.current;
    if (term && term.options) {
      if (effectiveRole === "observer" || effectiveRole === "blocked") term.options.disableStdin = true;
      else if (term.options.disableStdin) term.options.disableStdin = false;
    }
    setOwnership({ role: effectiveRole, holder, epoch, reason });
    // Keys typed before control was lost must not reach the program after it is regained.
    if (isReadOnly()) dropWaitingKeysRef.current?.();
    // Another viewer holds the terminal: its terminal answers the CLI, not ours.
    if (effectiveRole === "observer") heldRepliesRef.current.clear();
    else if (effectiveRole === "owner" || effectiveRole === "legacy") sendHeldRepliesRef.current?.();
    // A promoted tab re-syncs its grid: the owner may have resized the PTY
    // while this tab was observing.
    if (effectiveRole === "owner" && wasReadOnly) reconcileRef.current?.();
  };
  const demoteOnConflict = (error: unknown): boolean => {
    if (!isOwnerConflictError(error)) return false;
    const parsed = ownerStateFromPayload((error as { body?: unknown }).body);
    applyOwnership(
      "observer",
      parsed?.owner ?? ownershipRef.current.holder,
      parsed?.epoch ?? ownershipRef.current.epoch,
    );
    return true;
  };
  const blockWithReason = (error: unknown): void => {
    applyOwnership("blocked", ownershipRef.current.holder, ownershipRef.current.epoch, claimFailureReason(error));
  };
  const isReadOnly = (): boolean => {
    if (isObservingOnly()) return true;
    const role = ownershipRef.current.role;
    return role !== "owner" && role !== "legacy";
  };
  const takeOver = () => {
    takenControlRef.current = true;
    reclaimRef.current?.(true);
  };
  const retryOwnership = () => {
    if (isObservingOnly()) {
      fetchOwner(transport(), id)
        .then((state) => {
          applyOwnership("observer", state.owner, state.epoch);
        })
        .catch((error) => {
          blockWithReason(error);
        });
    } else {
      reclaimRef.current?.(false);
    }
  };

  const getScanTarget = (): TerminalScanTarget | null => {
    const term = termRef.current;
    const active = term?.buffer?.active;
    if (!term || !active) return null;
    return {
      term,
      cols: term.cols,
      rows: term.rows,
      buffer: {
        get length() {
          return active.length;
        },
        getLine: (index: number) => active.getLine(index)?.translateToString(true) ?? "",
        getCells: (index: number) => readBufferCells(active, term.cols, index),
      },
    };
  };

  const revealSearchMatch = (match: TerminalSearchMatch) => {
    const term = termRef.current;
    if (!term) return;
    // xterm fires selection change synchronously inside select(), so the
    // set only needs to cover this call: match navigation must not
    // clobber the clipboard like a real user drag-selection does.
    searchSelectingTiles.add(id);
    try {
      term.scrollToLine(match.line);
      term.clearSelection();
      term.select(match.start, match.line, Math.max(1, match.end - match.start));
    } finally {
      searchSelectingTiles.delete(id);
    }
  };

  const closeSearch = () => {
    setSearchOpen(false);
    termRef.current?.clearSelection();
    termRef.current?.focus();
  };

  const exportTranscript = () => {
    const term = termRef.current;
    const buffer = getScanTarget()?.buffer;
    if (!term || !buffer) return;
    onExport?.(
      exportLines(buffer, {
        scrollbackLimit: TERMINAL_SCROLLBACK,
        viewportRows: term.rows,
      }),
    );
  };

  const onTileKeyDown = (event: KeyboardEvent) => {
    const target = event.target as unknown as {
      closest?: (selector: string) => unknown;
    } | null;
    if (target && typeof target.closest === "function" && target.closest(".mc-search-bar")) {
      return; // The open search bar owns every key pressed inside it.
    }
    if (
      (event.ctrlKey || event.metaKey) &&
      event.shiftKey &&
      !event.altKey &&
      (event.key === "F" || event.key === "f")
    ) {
      event.preventDefault();
      setSearchOpen(true);
    }
  };

  const { confirm, dialog: pasteDialog } = useConfirmDialog();
  const confirmPaste = (text: string) => {
    const lines = text.replace(/[\r\n]+$/, "").split(/\r\n|\r|\n/);
    const one = lines.length === 1;
    return confirm({
      title: one ? "Paste and run this line?" : `Paste and run ${lines.length} lines?`,
      detail: `This terminal runs ${one ? "a line that ends in a line break" : "each line"} as soon as it is pasted.`,
      path: lines.slice(0, 12).map((line) => line.length > 300 ? `${line.slice(0, 300)}… (${line.length} characters)` : line).join("\n") +
        (lines.length > 12 ? `\n… and ${lines.length - 12} more lines` : ""),
      confirmLabel: "Paste and run",
      tone: "danger",
    });
  };

  useEffect(() => {
    return mountTerminalTile({
      id, program, cwd, model, effort, permissionMode, resume, terminalRole, profileId, accountId,
      fast, kickoff, attach, serialized, panelApi, onAutoClose, onStatusChange,
      terminalKind, onNotice, hostRef, hasStartedRef, generationRef, termRef,
      searchOpen, setScanEpoch, setDeadLabel, setDead, setSearchOpen, confirmPaste, ownershipRef, heldRepliesRef,
      sendHeldRepliesRef, dropWaitingKeysRef, reportColorSchemeRef, reconcileRef, reclaimRef, applyOwnership,
      demoteOnConflict, blockWithReason, isReadOnly, isObservingOnly,
    });
    // serialized, model, effort, launch options intentionally omitted: they are
    // captured at start and updating panel params with winning launch snapshot
    // cannot remount the terminal.
  }, [
    id,
    program,
    cwd,
    attach,
    attachmentIntent,
    onAutoClose,
    onStatusChange,
  ]);

  return (
    <>
      <TerminalChrome
        ownership={ownership}
        hostRef={hostRef}
        searchOpen={searchOpen}
        getScanTarget={getScanTarget}
        scanEpoch={scanEpoch}
        revealSearchMatch={revealSearchMatch}
        exportTranscript={exportTranscript}
        closeSearch={closeSearch}
        onTileKeyDown={onTileKeyDown}
        takeOver={takeOver}
        retryOwnership={retryOwnership}
        dead={dead}
        deadLabel={deadLabel}
        onRespawn={onRespawn}
      />
      {pasteDialog}
    </>
  );
}
