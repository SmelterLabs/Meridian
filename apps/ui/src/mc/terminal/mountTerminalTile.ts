import type { Dispatch, MutableRefObject, RefObject, SetStateAction } from "react";
import { detectEnvironment } from "../../transport";
import { getTheme, subscribeTheme } from "../../theme/theme";
import { DENSITIES, getAppearance, monoFamily, subscribeAppearance } from "../../theme/appearance";
import { Terminal } from "@xterm/xterm";
import { SerializeAddon } from "@xterm/addon-serialize";
import { registerTerminal, unregisterTerminal } from "../terminalRegistry";
import { lastKnownGrid, type Grid } from "../gridGeometry";
import { createPtyWriteCoalescer } from "../ptyWriteCoalescer";
import { tryLoadWebglAddon } from "../webglRenderer";
import { terminalThemeFor } from "../terminalTheme";
import { watchColorSchemeMode } from "../colorSchemeReport";
import { createTerminalLayout } from "./terminalLayout";
import { bindTerminalInput, connectTerminalOwnership, subscribeTerminalOutput, transport } from "./terminalConnection";
import { releaseOwnership } from "../viewerOwnership";
import type { HeldTerminalReplies } from "../heldTerminalReplies";

import type { TerminalTileProps, TileOwnership } from "../TerminalTile";

/** Scrollback lines each tile keeps; the export capped-note derives from it. */
export const TERMINAL_SCROLLBACK = 2000;

type LaunchProps = Pick<TerminalTileProps,
  "id" | "program" | "cwd" | "model" | "effort" | "permissionMode" | "resume" | "terminalRole" |
  "profileId" | "accountId" | "kickoff" | "serialized" | "panelApi" | "onAutoClose" |
  "onStatusChange" | "terminalKind" | "onNotice">;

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
  /** Asks before text with line breaks goes to a program that would run each line. */
  confirmPaste: (text: string) => Promise<boolean>;
  ownershipRef: MutableRefObject<TileOwnership>;
  heldRepliesRef: MutableRefObject<HeldTerminalReplies>;
  sendHeldRepliesRef: MutableRefObject<(() => void) | null>;
  dropWaitingKeysRef: MutableRefObject<(() => void) | null>;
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
  id, program, cwd, model, effort, permissionMode, resume, terminalRole, profileId, accountId,
  fast, kickoff, attach, serialized, panelApi, onAutoClose, onStatusChange,
  terminalKind, onNotice, hostRef, hasStartedRef, generationRef, termRef,
  searchOpen, setScanEpoch, setDeadLabel, setDead, setSearchOpen, confirmPaste, ownershipRef, heldRepliesRef,
  sendHeldRepliesRef, dropWaitingKeysRef, reportColorSchemeRef, reconcileRef, reclaimRef, applyOwnership,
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

  const baseSize = 13;
  const defaultFamily = "Consolas, 'Cascadia Mono', monospace";
  const term = new Terminal({
    fontFamily: defaultFamily,
    fontSize: baseSize + DENSITIES[getAppearance().density],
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

  // From mount until the `pty_start` this tile sends has been answered, the
  // terminal it claims may not exist yet (see the claim's failure handling).
  let awaitingOwnStart = browserViewer && !attach && !hasStartedRef.current && !isObservingOnly();
  const { viewerId, runClaim, ackLedger } = connectTerminalOwnership({
    id, reclaimRef, ownershipRef, applyOwnership, demoteOnConflict, blockWithReason,
    isObservingOnly, cleanups, isDisposed: () => disposed, isAwaitingOwnStart: () => awaitingOwnStart,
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

  const { repaintNudge, initialPaintReady, debouncer, termResize, reconcilePtySize, applyLayout, flushLayout, refitFont, measureGrid } =
    createTerminalLayout({
      id, host, term, attach, seed, browserViewer, clearSeedParam,
      demoteOnConflict, isReadOnly, isDisposed: () => disposed, hasStartLatchFired: () => startLatchFired,
      fireStartLatch: (grid) => fireStartLatch(grid),
    });

  // xterm measures synchronously on a font change. Wait for a bundled face
  // before selecting it so the fallback's cell width never sticks.
  const updateFont = () => {
    const appearance = getAppearance();
    const size = baseSize + DENSITIES[appearance.density];
    const family = monoFamily(appearance) || defaultFamily;
    const apply = () => {
      if (disposed || appearance !== getAppearance()) return;
      if (term.options.fontFamily === family && term.options.fontSize === size) return;
      term.options.fontFamily = family;
      term.options.fontSize = size;
      refitFont();
    };
    const spec = `${size}px ${family}`;
    const fonts = host.ownerDocument?.fonts;
    if (fonts && !fonts.check(spec)) void fonts.load(spec).then(apply, apply);
    else apply();
  };
  updateFont();
  cleanups.push(subscribeAppearance(updateFont));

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

  // Text written into this terminal ahead of its program (the line a Restart
  // under another account announces). xterm parses a write later, so the
  // start waits for these before it reads the cursor.
  let aheadWrites: Promise<void> = Promise.resolve();
  /**
   * Where this terminal's cursor is as its program starts, 1-based, as xterm
   * would report it. Sent with `pty_start` so the Runtime can answer the
   * console's opening cursor question at once with the answer this terminal
   * would give; the console draws the program's first output from there, so
   * text already on screen is not drawn over. Null leaves the question to this
   * terminal: a seeded tile (its seed is written without a completion signal)
   * and a screen that has scrolled or is not the normal one.
   */
  const cursorAtStart = (): { row: number; col: number } | null => {
    const active = term.buffer?.active;
    if ((seed && seed.length > 0) || !active || active.type !== "normal" || active.baseY !== 0) return null;
    const row = active.cursorY + 1;
    const col = active.cursorX + 1;
    if (!Number.isInteger(row) || !Number.isInteger(col) || row < 1 || col < 1 || row > term.rows || col > term.cols) {
      return null;
    }
    return { row, col };
  };

  const fireStartLatch = (gridFromPush?: Grid | null) => {
    if (startLatchFired || disposed || hasStartedRef.current) return;
    startLatchFired = true;
    hasStartedRef.current = true;
    if (startLatchTimeoutId) {
      clearTimeout(startLatchTimeoutId);
      startLatchTimeoutId = null;
    }

    // This tile's own frame first; another tile's grid only when this one
    // cannot be measured yet.
    const ownGrid = gridFromPush ?? measureGrid();
    // A later layout at this same grid changes nothing and so records nothing:
    // record it here for tiles that cannot measure themselves.
    if (ownGrid) lastKnownGrid.set(ownGrid);
    const chosenGrid = ownGrid ?? lastKnownGrid.get() ?? { cols: 80, rows: 24 };

    (async () => {
      await listenersReady;
      await aheadWrites;
      if (disposed) return;
      // The program draws for the grid it is started with, and its output can
      // arrive before this tile owns the terminal and adopts the size: hold
      // that grid from the first byte, or wide output wraps in a narrow xterm.
      if (chosenGrid.cols !== term.cols || chosenGrid.rows !== term.rows) {
        term.resize(chosenGrid.cols, chosenGrid.rows);
      }
      const cursor = cursorAtStart();
      try {
        const startArgs: Record<string, unknown> = {
          id,
          program,
          cwd,
          model: model ?? "",
          effort: effort ?? "",
          permissionMode: permissionMode ?? "",
          resume: resume ?? "",
          ...(terminalRole ? { terminalRole } : {}),
          // Optional: the profile whose account the Bridge launches under.
          ...(profileId ? { profileId } : {}),
          ...(accountId ? { accountId } : {}),
          fast,
          rows: chosenGrid.rows,
          cols: chosenGrid.cols,
          kickoff: kickoff ?? "",
          ...(cursor ? { cursorRow: cursor.row, cursorCol: cursor.col } : {}),
        };
        if (terminalKind) {
          startArgs.terminalKind = terminalKind;
        }
        const rawResult = await transport().call("pty_start", startArgs);
        awaitingOwnStart = false;
        if (disposed) {
          const processId = typeof rawResult === "string" ? rawResult : id;
          onNotice?.(
            `Terminal ${program} started after panel was closed (session ${processId})`,
          );
          return;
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
        // the user can read it and use Restart.
        console.error("Failed to start pty", e);
        const message = e instanceof Error && e.message ? e.message : String(e ?? "unknown error");
        term.write(`\r\n\x1b[31m[failed to start ${program}: ${message}]\x1b[0m\r\n`);
        // No claim follows a start that failed, so ask once more: the answer
        // shows why the tile is read-only, as the claim at mount used to.
        if (awaitingOwnStart) {
          awaitingOwnStart = false;
          if (!disposed) runClaim(false);
        }
      }
    })();
  };

  const handle = {
    serialize: () => serializer.serialize(),
    layoutTile: (width: number, height: number) => {
      applyLayout(width, height);
    },
    write: (data: string) => {
      if (disposed) return;
      const parsed = new Promise<void>((resolve) => term.write(data, () => resolve()));
      aheadWrites = aheadWrites.then(() => parsed);
    },
    flushLayout,
  };
  registerTerminal(id, handle);

  bindTerminalInput({
    id, host, term, cleanups, reportColorScheme, reportColorSchemeRef, sendHeldRepliesRef, dropWaitingKeysRef,
    heldRepliesRef, ownershipRef, demoteOnConflict, isReadOnly, isObservingOnly, setSearchOpen, confirmPaste, markBackendDead,
  });

  // A reload or tab close never runs React cleanup, so the owner would
  // stay with this dead document and the next page would open every tile
  // read-only ("owned by <old viewer>"). Free the terminal as the page goes away.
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
    // The holder frees its terminal; observers and legacy tiles release nothing.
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
