import type { Dispatch, MutableRefObject, RefObject, SetStateAction } from "react";
import { detectEnvironment } from "../../transport";
import { getTheme, subscribeTheme } from "../../theme/theme";
import { Terminal } from "@xterm/xterm";
import { SerializeAddon } from "@xterm/addon-serialize";
import { registerTerminal, unregisterTerminal } from "../terminalRegistry";
import { terminalFontSize } from "../homeBase";
import { lastKnownGrid, type Grid } from "../gridGeometry";
import { createPtyWriteCoalescer } from "../ptyWriteCoalescer";
import { tryLoadWebglAddon } from "../webglRenderer";
import { terminalThemeFor } from "../terminalTheme";
import { watchColorSchemeMode } from "../colorSchemeReport";
import { createTerminalLayout, DEFAULT_FONT_SIZE } from "./terminalLayout";
import { bindTerminalInput, connectTerminalOwnership, subscribeTerminalOutput, transport } from "./terminalConnection";
import { releaseOwnership } from "../viewerOwnership";
import {
  isSameRegisteredSeat,
  validateRegisteredStartResult,
} from "../registeredSeat";
import type { HeldTerminalReplies } from "../heldTerminalReplies";

import type { TerminalTileProps, TileOwnership } from "../TerminalTile";

/** Scrollback lines each tile keeps; the export capped-note derives from it. */
export const TERMINAL_SCROLLBACK = 2000;

type LaunchProps = Pick<TerminalTileProps,
  "id" | "program" | "cwd" | "model" | "effort" | "permissionMode" | "resume" | "seatRole" |
  "profileId" | "accountId" | "kickoff" | "serialized" | "panelApi" | "onAutoClose" |
  "onStatusChange" | "registeredSeat" | "terminalKind" | "onAdoptSession" | "onNotice">;

export type MountTerminalTileOptions = LaunchProps & {
  fast: boolean;
  attach: boolean;
  hostRef: RefObject<HTMLDivElement | null>;
  hasStartedRef: MutableRefObject<boolean>;
  generationRef: MutableRefObject<string | undefined>;
  termRef: MutableRefObject<Terminal | null>;
  searchOpen: boolean;
  setScanEpoch: Dispatch<SetStateAction<number>>;
  setDeadLabel: (label: string) => void;
  setDead: (dead: boolean) => void;
  setSearchOpen: (open: boolean) => void;
  ownershipRef: MutableRefObject<TileOwnership>;
  heldRepliesRef: MutableRefObject<HeldTerminalReplies>;
  sendHeldRepliesRef: MutableRefObject<(() => void) | null>;
  reportColorSchemeRef: MutableRefObject<(() => void) | null>;
  reconcileRef: MutableRefObject<(() => void) | null>;
  reclaimRef: MutableRefObject<((takeover: boolean) => void) | null>;
  applyOwnership: (role: TileOwnership["role"], holder: string | null, epoch: number, reason?: string | null) => void;
  demoteOnConflict: (error: unknown) => boolean;
  blockWithReason: (error: unknown) => void;
  isReadOnly: () => boolean;
  isObservingOnly: () => boolean;
};

export function mountTerminalTile({
  id, program, cwd, model, effort, permissionMode, resume, seatRole, profileId, accountId,
  fast, kickoff, attach, serialized, panelApi, onAutoClose, onStatusChange, registeredSeat,
  terminalKind, onAdoptSession, onNotice, hostRef, hasStartedRef, generationRef, termRef,
  searchOpen, setScanEpoch, setDeadLabel, setDead, setSearchOpen, ownershipRef, heldRepliesRef,
  sendHeldRepliesRef, reportColorSchemeRef, reconcileRef, reclaimRef, applyOwnership,
  demoteOnConflict, blockWithReason, isReadOnly, isObservingOnly,
}: MountTerminalTileOptions) {
  const host = hostRef.current;
  if (!host) return;
  let disposed = false;
  const cleanups: Array<() => void> = [];
  const browserViewer = detectEnvironment() === "browser";
  // Capture seed from this effect run only — `serialized` is intentionally
  // omitted from deps so updateParameters({ serialized: undefined }) cannot remount.
  const seed = attach ? undefined : serialized; // attached sessions replay from WebSocket

  const term = new Terminal({
    fontFamily: "Consolas, 'Cascadia Mono', monospace",
    fontSize: terminalFontSize(cwd, DEFAULT_FONT_SIZE, seatRole),
    scrollback: TERMINAL_SCROLLBACK,
    theme: terminalThemeFor(getTheme()),
    minimumContrastRatio: 4.5,
    windowsPty: { backend: "conpty", buildNumber: 26200 },
  });
  // Mode 2031 colour-scheme updates; see colorSchemeReport.ts. The report is
  // sent through a ref because writeToPty is defined further down.
  let colorSchemeUpdates = false;
  const reportColorScheme = () => {
    if (colorSchemeUpdates) reportColorSchemeRef.current?.();
  };
  cleanups.push(subscribeTheme(() => {
    term.options.theme = terminalThemeFor(getTheme());
    reportColorScheme();
  }));
  cleanups.push(watchColorSchemeMode(term, (enabled) => {
    colorSchemeUpdates = enabled;
    reportColorScheme();
  }).dispose);
  const serializer = new SerializeAddon();
  term.loadAddon(serializer);
  term.open(host);
  termRef.current = term;
  // A recreated terminal (cwd/identity change) invalidates open
  // search rows: bump the epoch so the bar rescans instead of
  // revealing dead indexes. Read here, never a dep: the effect
  // must not re-run on search state.
  if (searchOpen) setScanEpoch((epoch) => epoch + 1);
  const webgl = tryLoadWebglAddon(term);
  cleanups.push(() => webgl.dispose());

  const { viewerId, runClaim, ackLedger } = connectTerminalOwnership({
    id, reclaimRef, ownershipRef, applyOwnership, demoteOnConflict, blockWithReason,
    isObservingOnly, cleanups, isDisposed: () => disposed,
  });

  let backendFailureMarked = false;
  const markBackendDead = (action: string, error: unknown) => {
    if (disposed || backendFailureMarked) return;
    backendFailureMarked = true;
    console.error(`Terminal backend ${action} failed`, error);
    setDeadLabel("Terminal backend unavailable");
    setDead(true);
    onStatusChange?.("dead");
  };

  const clearSeedParam = () => {
    try {
      panelApi?.updateParameters({ serialized: undefined });
    } catch {
      // ignore — panel may already be gone
    }
  };
  if (attach && serialized) clearSeedParam();

  const { repaintNudge, initialPaintReady, debouncer, termResize, reconcilePtySize, applyLayout, flushLayout } =
    createTerminalLayout({
      id, cwd, seatRole, host, term, attach, seed, browserViewer, clearSeedParam,
      demoteOnConflict, isReadOnly, isDisposed: () => disposed, hasStartLatchFired: () => startLatchFired,
      fireStartLatch: (grid) => fireStartLatch(grid),
    });

  const writeCoalescer = createPtyWriteCoalescer((bytes, onComplete) => {
    term.write(bytes, onComplete);
  });

  let postStartReconcileTimeoutId: any = null;

  reconcileRef.current = reconcilePtySize;

  const listenersReady = subscribeTerminalOutput({
    id, term, ackLedger, initialPaintReady, writeCoalescer, onAutoClose, generationRef, setDead,
    onStatusChange, cleanups, attach, browserViewer, reconcilePtySize, markBackendDead,
    isDisposed: () => disposed,
  });

  let startLatchFired = false;
  let startLatchTimeoutId: any = null;

  const fireStartLatch = (gridFromPush?: Grid | null) => {
    if (startLatchFired || disposed || hasStartedRef.current) return;
    startLatchFired = true;
    hasStartedRef.current = true;
    if (startLatchTimeoutId) {
      clearTimeout(startLatchTimeoutId);
      startLatchTimeoutId = null;
    }

    const chosenGrid = gridFromPush ?? lastKnownGrid.get() ?? { cols: 80, rows: 24 };

    (async () => {
      await listenersReady;
      if (disposed) return;
      try {
        const startArgs: Record<string, unknown> = {
          id,
          program,
          cwd,
          model: model ?? "",
          effort: effort ?? "",
          permissionMode: permissionMode ?? "",
          resume: resume ?? "",
          ...(seatRole ? { seatRole } : {}),
          // Optional: the profile whose account the Bridge launches under.
          ...(profileId ? { profileId } : {}),
          ...(accountId ? { accountId } : {}),
          fast,
          rows: chosenGrid.rows,
          cols: chosenGrid.cols,
          kickoff: kickoff ?? "",
        };
        if (registeredSeat) {
          startArgs.registeredSeat = registeredSeat;
        }
        if (terminalKind) {
          startArgs.terminalKind = terminalKind;
        }
        const rawResult = await transport().call("pty_start", startArgs);
        if (disposed) {
          let isCreated = false;
          let processId = id;
          if (registeredSeat) {
            const validated = validateRegisteredStartResult(rawResult);
            if (validated && !validated.reused) {
              isCreated = true;
              processId = validated.id;
            }
          } else if (typeof rawResult === "string") {
            isCreated = true;
            processId = rawResult;
          } else if (typeof rawResult === "object" && rawResult !== null && !(rawResult as Record<string, unknown>).reused) {
            isCreated = true;
            processId = ((rawResult as Record<string, unknown>).id as string) ?? id;
          }
          if (isCreated) {
            onNotice?.(
              `Terminal ${program} started after panel was closed (session ${processId})`,
            );
          }
          return;
        }
        if (registeredSeat) {
          const validated = validateRegisteredStartResult(rawResult);
          if (!validated) {
            throw new Error(`Invalid registered start result: ${JSON.stringify(rawResult)}`);
          }
          if (!isSameRegisteredSeat(registeredSeat, validated.registered_seat)) {
            throw new Error(
              `Registered seat mismatch: requested ${registeredSeat.projectFolder}/${registeredSeat.seatId}, got ${validated.registered_seat.project_folder}/${validated.registered_seat.seat_id}`,
            );
          }
          if (validated.reused || validated.id !== id) {
            onAdoptSession?.(validated);
            return;
          }
          // Created registered result with unchanged id: update parent identity
          onAdoptSession?.(validated);
        }
        if (browserViewer && !attach && !isObservingOnly()) runClaim(false);
        repaintNudge.ptySized(chosenGrid);

        postStartReconcileTimeoutId = window.setTimeout(() => {
          postStartReconcileTimeoutId = null;
          reconcilePtySize();
        }, 1000);
      } catch (e) {
        // A refused spawn must not leave a blank tile: write the Bridge's or
        // runtime's own sentence into the terminal and leave the tile open so
        // the maintainer can read it and use Restart.
        console.error("Failed to start pty", e);
        const message = e instanceof Error && e.message ? e.message : String(e ?? "unknown error");
        term.write(`\r\n\x1b[31m[failed to start ${program}: ${message}]\x1b[0m\r\n`);
      }
    })();
  };

  const handle = {
    serialize: () => serializer.serialize(),
    layoutTile: (width: number, height: number) => {
      applyLayout(width, height);
    },
    write: (data: string) => {
      if (!disposed) term.write(data);
    },
    flushLayout,
  };
  registerTerminal(id, handle);

  bindTerminalInput({
    id, host, term, cleanups, reportColorScheme, reportColorSchemeRef, sendHeldRepliesRef,
    heldRepliesRef, ownershipRef, demoteOnConflict, isReadOnly, isObservingOnly, setSearchOpen, markBackendDead,
  });

  // A reload or tab close never runs React cleanup, so the owner seat would
  // stay with this dead document and the next page would open every tile
  // read-only ("owned by <old viewer>"). Free the seat as the page goes away.
  const onPageHide = () => {
    if (ownershipRef.current.role === "owner") {
      void releaseOwnership(transport(), id, viewerId);
    }
  };
  const pageWindow = typeof window !== "undefined" ? window : null;
  if (pageWindow && typeof pageWindow.addEventListener === "function") {
    pageWindow.addEventListener("pagehide", onPageHide);
    cleanups.push(() => pageWindow.removeEventListener("pagehide", onPageHide));
  }

  if (!attach) {
    startLatchTimeoutId = setTimeout(() => {
      startLatchTimeoutId = null;
      fireStartLatch(null);
    }, 150);
  }

  return () => {
    // The holder frees its seat; observers and legacy tiles release nothing.
    if (ownershipRef.current.role === "owner") {
      void releaseOwnership(transport(), id, viewerId);
    }
    reconcileRef.current = null;
    reclaimRef.current = null;
    disposed = true;
    termRef.current = null;
    if (startLatchTimeoutId) {
      clearTimeout(startLatchTimeoutId);
      startLatchTimeoutId = null;
    }
    if (postStartReconcileTimeoutId) {
      clearTimeout(postStartReconcileTimeoutId);
      postStartReconcileTimeoutId = null;
    }
    writeCoalescer.dispose();
    ackLedger.reset();
    termResize.dispose();
    repaintNudge.dispose();
    cleanups.forEach((c) => c());
    unregisterTerminal(id, handle);
    term.dispose();
    debouncer.dispose();
  };
}
