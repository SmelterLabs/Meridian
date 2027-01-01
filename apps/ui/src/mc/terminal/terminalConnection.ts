import type { Terminal } from "@xterm/xterm";
import { getTransport } from "../../transport";
import { getTheme } from "../../theme/theme";
import { colorSchemeReport } from "../colorSchemeReport";
import { decodeB64 } from "../decodeB64";
import { PtyAckLedger } from "../ptyAckLedger";
import { ptyDataEvent, ptyExitEvent } from "../ptyEvents";
import type { createPtyWriteCoalescer } from "../ptyWriteCoalescer";
import { createPtyWriteQueue } from "../ptyWriteQueue";
import {
  pickClipboardText,
  pickClipboardHasImage,
  pickPasteAction,
  pickCopyKeyAction,
  pickContextMenuAction,
  writeClipboardText,
  ALT_V,
  cleanPastedText,
  isInsertedText,
  pasteRunsLines,
} from "../respawn";
import { terminateTerminal } from "../terminalClose";
import { recordOutputBytes } from "../terminalRegistry";
import {
  OWNER_EVENT,
  VIEWER_PROTOCOL_VERSION,
  claimFailureKind,
  claimOwnership,
  fetchOwner,
  getViewerId,
  isNoSuchSessionError,
  ownerStateFromPayload,
  roleFor,
} from "../viewerOwnership";
import { searchSelectingTiles } from "./TerminalChrome";
import type { MountTerminalTileOptions } from "./mountTerminalTile";

export const transport = () => getTransport();

type CleanupOptions = { cleanups: Array<() => void>; isDisposed: () => boolean };

export function connectTerminalOwnership({
  id, reclaimRef, ownershipRef, applyOwnership, demoteOnConflict, blockWithReason,
  isObservingOnly, cleanups, isDisposed, isAwaitingOwnStart,
}: Pick<MountTerminalTileOptions,
  "id" | "reclaimRef" | "ownershipRef" | "applyOwnership" | "demoteOnConflict" | "blockWithReason" | "isObservingOnly"
> & CleanupOptions & {
  /** True while this tile has yet to hear back from the `pty_start` it sends itself. Read as a claim is sent. */
  isAwaitingOwnStart: () => boolean;
}) {
  // Claim this tab's terminal, then track holder broadcasts. Only a confirmed
  // claim makes the tile owner: conflict parks it as a read-only observer,
  // a positively-identified pre-ownership server runs legacy, and every
  // other failure blocks it read-only with the reason visible.
  const viewerId = getViewerId();
  const runClaim = (takeover: boolean) => {
    const requestedAtEpoch = ownershipRef.current.epoch;
    // Read when the claim leaves, not when it is answered: the answer to a
    // claim sent before the terminal existed can arrive after `pty_start` has
    // returned, and it is still the answer to that early question.
    const sentBeforeOwnStart = isAwaitingOwnStart();
    claimOwnership(transport(), id, viewerId, { takeover })
      .then((state) => {
        if (isDisposed()) return;
        if (state.version !== VIEWER_PROTOCOL_VERSION) {
          applyOwnership(
            "blocked",
            state.owner,
            state.epoch,
            `Protocol version ${state.version} is not this client's version ${VIEWER_PROTOCOL_VERSION}`,
          );
          return;
        }
        if (roleFor(state, viewerId) === "observer") {
          applyOwnership("observer", state.owner, state.epoch);
        } else if (state.owner === null) {
          applyOwnership("blocked", null, state.epoch, "Empty claim response");
        } else {
          applyOwnership("owner", state.owner, state.epoch);
        }
      })
      .catch((error) => {
        if (isDisposed() || requestedAtEpoch < ownershipRef.current.epoch) return;
        const kind = claimFailureKind(error);
        if (kind === "conflict") {
          // A lost race re-confirms the observer view with the live holder.
          demoteOnConflict(error);
        } else if (kind === "legacy") {
          applyOwnership("legacy", null, ownershipRef.current.epoch);
        } else if (isNoSuchSessionError(error) && sentBeforeOwnStart) {
          // The terminal this tile is about to start does not exist yet, and
          // the claim made when `pty_start` returns settles who owns it.
          // Blocking here switched off xterm's input, and with it the
          // terminal's own answers to a program's first questions, which are
          // meant to be held until that claim confirms. Typing is still
          // dropped meanwhile: the tile stays read-only until it is the owner.
        } else {
          blockWithReason(error);
        }
      });
  };
  reclaimRef.current = runClaim;
  if (isObservingOnly()) {
    fetchOwner(transport(), id)
      .then((state) => {
        if (isDisposed()) return;
        if (state.version !== VIEWER_PROTOCOL_VERSION) {
          applyOwnership(
            "blocked",
            state.owner,
            state.epoch,
            `Protocol version ${state.version} is not this client's version ${VIEWER_PROTOCOL_VERSION}`,
          );
          return;
        }
        applyOwnership("observer", state.owner, state.epoch);
      })
      .catch((error) => {
        if (isDisposed()) return;
        if (claimFailureKind(error) === "legacy") {
          applyOwnership("observer", null, ownershipRef.current.epoch);
        } else {
          blockWithReason(error);
        }
      });
  } else {
    runClaim(false);
  }
  transport()
    .subscribe(OWNER_EVENT, (payload) => {
      if (isDisposed()) return;
      const value = payload as { id?: unknown } | null;
      if (!value || value.id !== id) return;
      const state = ownerStateFromPayload(payload);
      if (!state) return;
      if (state.owner === null) {
        if (isObservingOnly()) {
          applyOwnership("observer", null, state.epoch);
          return;
        }
        // Freed terminal: re-claim once. The runtime serializes simultaneous
        // claims, so exactly one tab promotes and the rest stay observers.
        runClaim(false);
        return;
      }
      if (roleFor(state, viewerId) === "observer" || isObservingOnly()) {
        applyOwnership("observer", state.owner, state.epoch);
      } else if (ownershipRef.current.role === "observer") {
        // A broadcast is not a confirmed claim: re-claim to confirm the
        // terminal instead of promoting on the broadcast alone.
        runClaim(false);
      }
    })
    .then((unsubscribe) => {
      if (isDisposed()) unsubscribe();
      else cleanups.push(unsubscribe);
    })
    .catch(() => {});
  const ackLedger = new PtyAckLedger();

  // After a stream reopen, re-query the owner before allowing input: a
  // disconnected owner that lost the terminal to a takeover must come back as
  // an observer and send nothing until the round-trip confirms its claim.
  // Legacy tiles skip this — a pre-ownership server has nothing to reconcile.
  const liveTransport = transport();
  if (typeof liveTransport.addReconnectListener === "function") {
    const unsubscribeReconnect = liveTransport.addReconnectListener(() => {
      if (isDisposed()) return;
      ackLedger.handleReconnect();
      if (ownershipRef.current.role === "legacy") return;
      applyOwnership(
        "blocked",
        ownershipRef.current.holder,
        ownershipRef.current.epoch,
        "Connection lost — revalidating ownership…",
      );
      fetchOwner(transport(), id)
        .then((state) => {
          if (isDisposed()) return;
          if (state.version !== VIEWER_PROTOCOL_VERSION) {
            applyOwnership(
              "blocked",
              state.owner,
              state.epoch,
              `Protocol version ${state.version} is not this client's version ${VIEWER_PROTOCOL_VERSION}`,
            );
            return;
          }
          if (state.owner === null) {
            if (isObservingOnly()) {
              applyOwnership("observer", null, state.epoch);
              return;
            }
            runClaim(false);
            return;
          }
          if (roleFor(state, viewerId) === "observer" || isObservingOnly()) {
            applyOwnership("observer", state.owner, state.epoch);
          } else {
            applyOwnership("owner", state.owner, state.epoch);
          }
        })
        .catch((error) => {
          if (isDisposed()) return;
          if (claimFailureKind(error) === "legacy") {
            if (isObservingOnly()) {
              applyOwnership("observer", null, ownershipRef.current.epoch);
            } else {
              applyOwnership("legacy", null, ownershipRef.current.epoch);
            }
          } else {
            blockWithReason(error);
          }
        });
    });
    cleanups.push(unsubscribeReconnect);
  }
  return { viewerId, runClaim, ackLedger };
}

export function subscribeTerminalOutput({
  id, term, ackLedger, initialPaintReady, writeCoalescer, onAutoClose, generationRef, setDead,
  onStatusChange, cleanups, isDisposed, attach, browserViewer, reconcilePtySize, markBackendDead,
}: Pick<MountTerminalTileOptions, "id" | "onAutoClose" | "generationRef" | "setDead" | "onStatusChange" | "attach"> &
  CleanupOptions & {
    term: Terminal;
    ackLedger: PtyAckLedger;
    initialPaintReady: Promise<void>;
    writeCoalescer: ReturnType<typeof createPtyWriteCoalescer>;
    browserViewer: boolean;
    reconcilePtySize: () => void;
    markBackendDead: (action: string, error: unknown) => void;
  },
): Promise<void> {
  // Register pty listeners immediately on mount so no output / exit is missed.
  // Captured as a promise so that pty_start can structurally await registration.
  return (async () => {
    if (isDisposed()) return;
    const un1 = await transport().subscribe(ptyDataEvent(id), (payload) => {
      // Capture receipt identity before waiting for the initial daemon grid.
      // A reconnect while that lookup is pending cannot relabel old output.
      const connId = ackLedger.getConnectionId();
      const p = payload as {
        b64: string;
        end?: number;
        replay?: boolean;
        flowVersion?: number;
        generation?: string;
        subscription?: string;
        isSynthetic?: boolean;
      };
      const bytes = decodeB64(p.b64);
      recordOutputBytes(id, bytes.length);
      void initialPaintReady.then(() => {
        if (isDisposed()) return;
        if (bytes.length === 0) return; // empty replay boundary
        if (p.flowVersion === 1) {
          ackLedger.recordSegment({
            renderedLength: bytes.length,
            outputEnd: p.isSynthetic ? undefined : p.end,
            generation: p.generation,
            subscription: p.subscription,
            isSynthetic: p.isSynthetic === true || p.end == null,
            connectionId: connId,
          });
        } else {
          ackLedger.recordSegment({
            renderedLength: bytes.length,
            isLegacy: p.end != null && !p.isSynthetic,
            isSynthetic: p.end == null || p.isSynthetic === true,
            connectionId: connId,
          });
        }
        writeCoalescer.enqueue(bytes, (totalBytes) => {
          const acks = ackLedger.consume(totalBytes);
          for (const ack of acks) {
            transport()
              .call("pty_ack", {
                id,
                end: ack.end,
                flowVersion: 1,
                generation: ack.generation,
                subscription: ack.subscription,
              })
              .catch(() => {});
          }
          if (ackLedger.takeConsumedLegacy()) {
            transport().call("pty_ack", { id }).catch(() => {});
          }
        });
      });
    });
    if (isDisposed()) {
      un1();
      return;
    }
    cleanups.push(un1);

    const un2 = await transport().subscribe(ptyExitEvent(id), () => {
      void initialPaintReady.then(() => {
        if (isDisposed()) return;
        writeCoalescer.flush();
        term.write("\r\n\x1b[2m[process exited]\x1b[0m\r\n");
        const termination = terminateTerminal(id);
        void termination.catch((error) => markBackendDead("close", error));
        if (onAutoClose) {
          const exitGeneration = generationRef.current;
          // Reuse this result even if it settles before the display delay ends.
          // Auto-close must not retry a failed cleanup or send a second kill.
          const autoCloseTimer = setTimeout(() => {
            if (!isDisposed()) onAutoClose(termination, id, exitGeneration);
          }, 2000);
          cleanups.push(() => clearTimeout(autoCloseTimer));
        } else {
          setDead(true);
          onStatusChange?.("dead");
        }
      });
    });
    if (isDisposed()) {
      un2();
      return;
    }
    cleanups.push(un2);

    if (attach) {
      // Send one kick-ack for re-attached pty
      transport().call("pty_ack", { id }).catch(() => {});
      if (browserViewer) reconcilePtySize();
    }
  })();
}

export function bindTerminalInput({
  id, host, term, cleanups, reportColorScheme, reportColorSchemeRef, sendHeldRepliesRef, dropWaitingKeysRef,
  heldRepliesRef, ownershipRef, demoteOnConflict, isReadOnly, isObservingOnly, setSearchOpen, confirmPaste, markBackendDead,
}: Pick<MountTerminalTileOptions,
  "id" | "reportColorSchemeRef" | "sendHeldRepliesRef" | "dropWaitingKeysRef" | "heldRepliesRef" | "ownershipRef" |
  "demoteOnConflict" | "isReadOnly" | "isObservingOnly" | "setSearchOpen" | "confirmPaste"
> & {
  host: HTMLDivElement;
  term: Terminal;
  cleanups: Array<() => void>;
  reportColorScheme: () => void;
  markBackendDead: (action: string, error: unknown) => void;
}) {
  // Everything this terminal sends goes through one queue, which numbers the writes so they reach the program
  // in the order typed (ptyWriteQueue.ts).
  const writes = createPtyWriteQueue({
    send: (data, order) => transport().call("pty_write", { id, data, ...order }),
    onError: (e) => {
      if (!demoteOnConflict(e)) markBackendDead("write", e);
    },
    maySend: () => !isReadOnly(),
  });
  const writeToPty = (data: string) => writes.write(data);
  reportColorSchemeRef.current = () => {
    if (!isReadOnly()) writeToPty(colorSchemeReport(getTheme()));
  };
  sendHeldRepliesRef.current = () => {
    for (const reply of heldRepliesRef.current.take()) writeToPty(reply);
    // Startup colour answers held until now arrive too late for a CLI with
    // a short query timeout; a scheme report makes it ask again.
    reportColorScheme();
  };
  dropWaitingKeysRef.current = () => writes.dropWaiting();
  cleanups.push(() => {
    writes.dispose();
    reportColorSchemeRef.current = null;
    sendHeldRepliesRef.current = null;
    dropWaitingKeysRef.current = null;
    heldRepliesRef.current.clear();
  });

  /** While xterm hands over a paste, which comes back through `onData`. */
  let pasting = false;
  /** The one way pasted text gets to the program, whichever way it was pasted. */
  const pasteText = async (raw: string) => {
    const text = cleanPastedText(raw);
    if (!text || isReadOnly()) return;
    if (pasteRunsLines(text, term.modes.bracketedPasteMode) && !await confirmPaste(text)) return;
    // The answer can come after another viewer has taken the terminal.
    if (isReadOnly()) return;
    pasting = true;
    try { term.paste(text); } finally { pasting = false; }
    term.focus();
  };

  term.onData((data) => {
    // Read-only tiles send nothing (disableStdin normally stops this
    // upstream; this is the second lock for programmatic writes).
    if (isReadOnly()) {
      // One exception, held not sent: a program that asks the terminal a
      // question as it starts gets xterm's answer here before this tile's
      // claim on its own fresh session has confirmed. Dropping it leaves the
      // program without its answer. Keystrokes are never held.
      if (!isObservingOnly() && ownershipRef.current.role !== "observer") {
        heldRepliesRef.current.hold(data);
      }
      return;
    }
    if (!pasting && isInsertedText(data)) {
      void pasteText(data);
      return;
    }
    writeToPty(data);
  });

  // Before xterm's own listener, which would send the text as it is.
  const onPaste = (event: ClipboardEvent) => {
    const text = event.clipboardData?.getData("text/plain") ?? "";
    if (!text) return;
    event.preventDefault();
    event.stopPropagation();
    void pasteText(text);
  };
  host.addEventListener("paste", onPaste, true);
  cleanups.push(() => host.removeEventListener("paste", onPaste, true));

  /**
   * `nativeTextPaste`: the browser's own `paste` event is about to deliver
   * clipboard text (Ctrl+V), so this routine must not paste text a
   * second time and only covers the image case. Right-click paste has no
   * native event, so it pastes text here.
   */
  const pasteFromClipboard = (opts?: { nativeTextPaste?: boolean }) => {
    const nativeTextPaste = opts?.nativeTextPaste === true;
    // Browser-only: the async clipboard API is the single source. There is
    // no plugin fallback.
    const noFallback = () => Promise.reject(new Error("no clipboard fallback in the browser"));
    Promise.all([
      // Image-only clipboard makes the text probes REJECT (no text in that
      // format) — treat that as "no text" or the rejection kills the Alt+V path.
      pickClipboardText(() => navigator.clipboard.readText(), noFallback).catch(() => ""),
      pickClipboardHasImage(
        () => navigator.clipboard.read().then((items) =>
          items.some((item: { types: readonly string[] }) => item.types.some((t) => t.startsWith("image/")))
        ),
        noFallback,
      ),
    ])
      .then(([text, hasImage]) => {
        if (isReadOnly()) return;
        const action = pickPasteAction({ text, hasImage });
        if (action === "paste-text") {
          if (!nativeTextPaste) void pasteText(text);
        } else if (action === "send-alt-v") {
          writeToPty(ALT_V);
        }
        // "none": do nothing (no text, no image)
      })
      .catch(() => {});
  };

  // Copy-on-select: drag-select text → OS clipboard immediately (no Ctrl+C).
  // Prefer getSelection() over hasSelection() — empty/ghost selections must not
  // steal Ctrl+C (that was killing Grok by sending SIGINT when copy "failed").
  const copySelection = (): boolean => {
    const selection = term.getSelection();
    if (!selection) return false;
    writeClipboardText(
      selection,
      (text) => navigator.clipboard.writeText(text),
      () => Promise.reject(new Error("no clipboard fallback in the browser")),
    ).catch((e) => console.warn("Clipboard copy failed", e));
    return true;
  };

  const selectionSub = term.onSelectionChange(() => {
    // Search navigation selects matches programmatically (see
    // searchSelectingTiles): those must not reach the clipboard.
    if (!searchSelectingTiles.has(id)) copySelection();
  });
  cleanups.push(() => selectionSub.dispose());

  term.attachCustomKeyEventHandler((e) => {
    // Tile search owns Ctrl+Shift+F (never plain Ctrl+F, which TUIs
    // use). Returning false keeps xterm from forwarding it to the pty.
    if (
      e.type === "keydown" &&
      (e.ctrlKey || e.metaKey) &&
      e.shiftKey &&
      !e.altKey &&
      (e.key === "F" || e.key === "f")
    ) {
      setSearchOpen(true);
      return false;
    }
    if (
      e.type === "keydown" &&
      (e.ctrlKey || e.metaKey) &&
      !e.altKey &&
      (e.key === "v" || e.key === "V")
    ) {
      // The browser turns this Ctrl+V into a native `paste` event, whose
      // text goes to the program from there (no clipboard permission needed). Pasting the text here as well was
      // the double paste, so this path only handles an
      // image on the clipboard (Alt+V to the CLI). Returning false keeps
      // xterm's keydown handling out of it without preventing the paste.
      pasteFromClipboard({ nativeTextPaste: true });
      return false;
    }
    // Use live selection text, not hasSelection(), so we never pass Ctrl+C
    // through as interrupt when the user thinks they have a selection.
    if (pickCopyKeyAction(e, term.getSelection().length > 0) === "copy") {
      copySelection();
      return false;
    }
    return true;
  });

  const onContextMenu = (e: MouseEvent) => {
    e.preventDefault();
    if (pickContextMenuAction(term.getSelection().length > 0) === "copy") {
      copySelection();
    } else {
      pasteFromClipboard();
    }
  };
  host.addEventListener("contextmenu", onContextMenu);
  cleanups.push(() => host.removeEventListener("contextmenu", onContextMenu));
}
