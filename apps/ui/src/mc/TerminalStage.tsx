import React, { useEffect, useImperativeHandle, useRef, useState } from "react";
import { DockviewReact } from "dockview-react";
import { getTransport } from "../transport";
import { readFastMode } from "./fastMode";
import { normPath, type Project } from "./projectModel";
import type {
  DockviewApi,
  DockviewReadyEvent,
  IContextMenuItemComponentProps,
  FloatingGroupDragContext,
  IDockviewPanel,
} from "dockview-react";
import { snapFloating, type Rect } from "./snapFloating";
import {
  layoutSizeFromReference,
  overlayRepair,
  referenceWithContainerWidth,
  type Box,
} from "./overlaySync";
import { TerminalPanel, type TermParams } from "./TerminalPanel";
import { closeTerminal, terminalCloseError, terminateTerminal } from "./terminalClose";
import { TerminalTab } from "./TerminalTab";
import { mcSessionFromPanel, terminalTabTitle, type McSession } from "./railLabel";
import { tileColumns } from "./tileColumns";
import { findPanelBySessionId } from "./panelLookup";
import { accountLabel, type AccountOption } from "./accountChoice";
import { getCachedSeatRoster, requestSeatOpen } from "./seatPresentation";
import { resolveHomeBaseSeatResume, resolveRestartResume, restartSpecWithProjects } from "./restartTile";
import { refreshStageTiles } from "./refreshSeam";
import { MIN_TILE_LAYOUT_WIDTH, type LayoutSize } from "./reflowGuard";
import {
  getTerminal,
  onTerminalOutput,
  onTerminalRegistered,
  TERMINAL_OUTPUT_QUIET_MS,
} from "./terminalRegistry";
import {
  clearWorkerActivity,
  dispatchWorkerActivity,
} from "./workerActivity";
import { startWorkerActivityPoll } from "./workerActivityPoll";
import type { RegisteredSeatIdentity, TerminalKind, RegisteredStartResult } from "./registeredSeat";
import "dockview-react/dist/styles/dockview.css";
import "./missionControl.css";

const transport = getTransport();
const transportInvoke = (cmd: string, args?: Record<string, unknown>) =>
  transport.call(cmd, args);

const components = {
  terminal: TerminalPanel,
};
const tabComponents = {
  terminal: TerminalTab,
};

const BlankWatermark = () => null;

/** Shown when the stage has no tiles. */
export const STAGE_EMPTY_GUIDANCE =
  "No tiles yet — use + Add worker, or open a worker from the rail.";

/**
 * The local line a restart writes into the tile when it comes back under a
 * different account: "── restarting under Codex Work 1 (was Codex Personal) ──".
 * Null when the account is unchanged (or the new identity has none).
 */
export function restartAnnounceLine(
  previousAccountId: string | null | undefined,
  nextAccountId: string | null | undefined,
  accounts: readonly AccountOption[] | undefined,
): string | null {
  if (!nextAccountId || nextAccountId === previousAccountId) return null;
  const label = (id: string | null | undefined) =>
    id ? accountLabel(accounts, id) : "no account";
  return `── restarting under ${label(nextAccountId)} (was ${label(previousAccountId)}) ──`;
}

function FloatMenuItem({ panel, api, close }: IContextMenuItemComponentProps) {
  return (
    <div
      className="dv-context-menu-item"
      onClick={() => {
        api.addFloatingGroup(panel);
        close();
      }}
    >
      Float
    </div>
  );
}

function panelsToSessions(
  api: DockviewApi,
  deadIds: Set<string>,
  outputActiveSessionIds: Set<string>,
): McSession[] {
  return api.panels.map((p) =>
    mcSessionFromPanel(
      { id: p.id, params: (p.params ?? {}) as Record<string, unknown> },
      deadIds,
      { outputActiveSessionIds },
    ),
  );
}

let termSeq = 0;
const nextTermId = () => `term-${++termSeq}-${crypto.randomUUID().slice(0, 8)}`;

let floatSeq = 0;

export type AddTerminalOptions = {
  sessionId?: string;
  attach?: boolean;
  serialized?: string;
  autoClose?: boolean;
  persistent?: boolean;
  effort?: string;
  permissionMode?: string;
  resume?: string;
  profileId?: string | null;
  accountId?: string | null;
  seatRole?: string;
  /** User's global Fast toggle. Omitted reads the current persisted value. */
  fast?: boolean;
  initialRect?: { left: number; top: number; width: number; height: number };
  /** Tab title override; the default is `terminalTabTitle`. */
  title?: string;
  registeredSeat?: RegisteredSeatIdentity;
  terminalKind?: TerminalKind;
  attachmentIntent?: "normal" | "observe";
  generation?: string;
};

/** A fresh identity for `restartTerminal`: everything omitted keeps the panel's own. */
export type RestartOverride = {
  harness?: string;
  model?: string;
  effort?: string;
  profileId?: string | null;
  accountId?: string | null;
  title?: string;
};

export type TerminalStageHandle = {
  addTerminal(
    harness: string,
    folder: string,
    model?: string,
    opts?: AddTerminalOptions
  ): void;
  tidy(): void;
  getApi(): DockviewApi | null;
  /** Kill the pty behind `sessionId` and respawn it in place, optionally under a new identity. */
  restartTerminal(sessionId: string, override?: RestartOverride): Promise<void>;
  dispose?(): void;
};

// Generation token: StrictMode and HMR remount DockviewReact, so onReady (and
// the async reattach bootstrap it kicks off) fires more than once. Only the
// latest generation may add tiles — otherwise a superseded mount's reattach
// pass double-adds every still-live session. Per-instance (useRef) so multiple
// simultaneous stages (different workspaces) do not invalidate each other's
// bootstraps, while still protecting against double-mount of the same stage.

/** Only the active workspace stage may flush layout on meridian:builder-shown. */
export function shouldRefreshOnBuilderShown(stageActive: boolean): boolean {
  return stageActive;
}

/** Overlay reconcile uses getBoundingClientRect — skip when the stage is offscreen. */
export function shouldReconcileOverlay(stageActive: boolean): boolean {
  return stageActive;
}

/** While the reconciler writes overlay styles, ignore MutationObserver re-entry. */
export function shouldSuppressOverlayMutation(suppressing: boolean): boolean {
  return suppressing;
}

/**
 * Worker tiles in the project's Worker eligibility order (row 1 leftmost);
 * tiles whose folder is not a seat follow, in the order they were opened.
 */
export function orderTilesBySeat<P extends { params?: unknown }>(
  tiles: readonly P[],
  seatOrder: readonly string[],
): P[] {
  const rank = new Map(seatOrder.map((folder, index) => [normPath(folder), index]));
  return tiles
    .map((tile, index) => {
      const folder = (tile.params as { folder?: string } | undefined)?.folder;
      const seatRank = folder ? rank.get(normPath(folder)) : undefined;
      return { tile, key: seatRank === undefined ? seatOrder.length + index : seatRank, index };
    })
    .sort((a, b) => a.key - b.key || a.index - b.index)
    .map((entry) => entry.tile);
}

export function TerminalStage(props: {
  /** False when this workspace (or the whole MC surface) is dormant/offscreen. */
  active?: boolean;
  stageRef?: React.Ref<TerminalStageHandle>;
  onSessionsChange?: (s: McSession[]) => void;
  onActiveChange?: (id: string | null) => void;
  /** Shown on the rail. Restart uses this when a close is refused. */
  onStageError?: (message: string) => void;
  bootstrap?: (h: TerminalStageHandle, ctx: { isCurrent: () => boolean }) => void;
  /** Seat folders (normalized) in the project's Worker eligibility order: tidy lays worker tiles out left to right in this order. */
  seatOrder?: readonly string[];
  checkOtherWorkspaceCollision?: (sessionId: string) => boolean;
}): React.JSX.Element {
  const { active = true, stageRef, onSessionsChange, onActiveChange, onStageError, bootstrap, seatOrder, checkOtherWorkspaceCollision } = props;
  const seatOrderRef = useRef<readonly string[]>(seatOrder ?? []);
  seatOrderRef.current = seatOrder ?? [];
  const checkOtherWorkspaceCollisionRef = useRef(checkOtherWorkspaceCollision);
  checkOtherWorkspaceCollisionRef.current = checkOtherWorkspaceCollision;
  const apiRef = useRef<DockviewApi | null>(null);
  const stageReadyGenRef = useRef(0);
  const containerRef = useRef<HTMLDivElement>(null);
  const deadIds = useRef<Set<string>>(new Set());
  /** PTY sessionIds with recent live output (TerminalTile → recordOutputBytes). */
  const outputActiveSessionIds = useRef<Set<string>>(new Set());
  const positions = useRef<Map<string, { left: number; top: number }>>(new Map());
  /** Live mirror of `active` for closures wired once in onReady. */
  const stageActiveRef = useRef(active);
  stageActiveRef.current = active;
  /** Dockview subscriptions outlive a render. Read the latest parent callbacks. */
  const onSessionsChangeRef = useRef(onSessionsChange);
  const onActiveChangeRef = useRef(onActiveChange);
  const onStageErrorRef = useRef(onStageError);
  onSessionsChangeRef.current = onSessionsChange;
  onActiveChangeRef.current = onActiveChange;
  onStageErrorRef.current = onStageError;
  const restartInflightRef = useRef<Map<string, Promise<void>>>(new Map());
  /** Reconcile every panel once when the stage leaves dormancy. */
  const reconcileAllOverlaysRef = useRef<(() => void) | null>(null);
  const [localSessions, setLocalSessions] = useState<McSession[]>([]);
  const readyDisposablesRef = useRef<{ dispose(): void }[]>([]);
  const disposingRef = useRef(false);
  const lastTidiedSizeRef = useRef<LayoutSize | undefined>(undefined);
  const pendingTidyRef = useRef<{
    timer: ReturnType<typeof setTimeout>;
    resizeOnly: boolean;
  } | undefined>(undefined);

  function cancelTidy() {
    const pending = pendingTidyRef.current;
    if (pending) clearTimeout(pending.timer);
    pendingTidyRef.current = undefined;
  }

  function disposeStage() {
    disposingRef.current = true;
    cancelTidy();
    lastTidiedSizeRef.current = undefined;
    readyDisposablesRef.current.forEach((d) => d.dispose());
    readyDisposablesRef.current = [];
  }

  function readPanelFloatingRect(panel: IDockviewPanel): AddTerminalOptions["initialRect"] {
    const host = containerRef.current;
    const floatEl = panel.group.element.closest(".dv-resize-container") as HTMLElement | null;
    if (!host || !floatEl) return undefined;
    const hb = host.getBoundingClientRect();
    const fb = floatEl.getBoundingClientRect();
    return { left: fb.left - hb.left, top: fb.top - hb.top, width: fb.width, height: fb.height };
  }

  function syncSessions() {
    const api = apiRef.current;
    if (!api) return;
    const currentSessions = panelsToSessions(
      api,
      deadIds.current,
      outputActiveSessionIds.current,
    );
    setLocalSessions(currentSessions);
    onSessionsChangeRef.current?.(currentSessions);
    onActiveChangeRef.current?.(api.activePanel?.id ?? null);
  }

  function adoptSession(panelId: string, result: RegisteredStartResult) {
    const api = apiRef.current;
    if (!api || disposingRef.current) return;
    const provisionalPanel = api.getPanel(panelId);
    if (!provisionalPanel) return;

    const provParams = provisionalPanel.params as TermParams;
    const provSessionId = provParams.sessionId;
    const winnerSessionId = result.id;

    // Check cross-workspace collision: reject unexpected copy in another workspace
    if (checkOtherWorkspaceCollisionRef.current?.(winnerSessionId)) {
      onStageErrorRef.current?.(
        `Session ${winnerSessionId} is already open in another workspace`,
      );
      api.removePanel(provisionalPanel);
      return;
    }

    // Check collision: does another panel already represent this session in this stage?
    const existingPanel = findPanelBySessionId(api.panels, winnerSessionId);
    if (existingPanel && existingPanel.id !== panelId) {
      // Focus the existing panel and remove the provisional UI shell without sending pty_close.
      existingPanel.api.setActive();
      api.removePanel(provisionalPanel);
      return;
    }

    // In-place adoption
    const pos = positions.current.get(provSessionId);
    if (pos) {
      positions.current.delete(provSessionId);
      positions.current.set(winnerSessionId, pos);
    }
    if (provSessionId !== winnerSessionId) {
      clearWorkerActivity(provSessionId);
      outputActiveSessionIds.current.delete(provSessionId);
    }

    const newTitle = terminalTabTitle({
      harness: result.launch.harness,
      folder: result.launch.folder,
      model: result.launch.model,
      seatRole: result.launch.seatRole ?? undefined,
    });
    provisionalPanel.api.setTitle(newTitle);

    const isAdoptingDifferent = result.reused || result.id !== provSessionId;
    // Keep the existing callback identity: Tile supplies its actual exit ID and
    // generation, and the callback checks the panel's current identity. Replacing
    // it for metadata-only adoption would dispose xterm and lose painted output.
    const nextParams: TermParams = {
      ...provParams,
      harness: result.launch.harness,
      folder: result.launch.folder,
      model: result.launch.model,
      effort: result.launch.effort,
      permissionMode: result.launch.permissionMode,
      resume: result.launch.resume,
      fast: result.launch.fast,
      profileId: result.launch.profileId,
      accountId: result.launch.accountId,
      seatRole: result.launch.seatRole ?? undefined,
      sessionId: winnerSessionId,
      generation: result.generation,
      registeredSeat: {
        projectFolder: result.registered_seat.project_folder,
        seatId: result.registered_seat.seat_id,
      },
      attach: isAdoptingDifferent ? true : (provParams.attach ?? false),
      attachmentIntent: result.reused ? "observe" : (provParams.attachmentIntent ?? "normal"),
      serialized: undefined,
    };
    provisionalPanel.api.updateParameters(nextParams);
    syncSessions();
  }

  function addTerminal(
    harness: string,
    folder: string,
    model?: string,
    opts?: AddTerminalOptions,
  ) {
    const api = apiRef.current;
    if (!api) return;
    const fast = opts?.fast ?? readFastMode(harness);
    const sessionId = opts?.sessionId ?? crypto.randomUUID();
    // Attach-guard: one panel per pty session, no matter which caller races
    // (redock vs window-gone sweep vs fleet spawn). An existing panel means
    // the session is already on stage — focus it, never add a twin whose ✕
    // would kill the shared process.
    const alreadyStaged = findPanelBySessionId(api.panels, sessionId);
    if (alreadyStaged) {
      alreadyStaged.api.setActive();
      return;
    }
    const id = nextTermId();
    const onRespawn = async () => {
      const api = apiRef.current;
      const panel = api?.getPanel(id);
      if (panel) api?.removePanel(panel);
      const currentParams = panel?.params as TermParams | undefined;
      const resume = await resolveHomeBaseSeatResume({
        harness: currentParams?.harness ?? harness,
        folder: currentParams?.folder ?? folder,
        resume: currentParams?.resume ?? opts?.resume,
        seatRole: currentParams?.seatRole ?? opts?.seatRole,
      }, transportInvoke);
      addTerminal(
        currentParams?.harness ?? harness,
        currentParams?.folder ?? folder,
        currentParams?.model ?? model,
        {
          effort: currentParams?.effort ?? opts?.effort,
          permissionMode: currentParams?.permissionMode ?? opts?.permissionMode,
          resume,
          profileId: currentParams?.profileId ?? opts?.profileId,
          accountId: currentParams?.accountId ?? opts?.accountId,
          seatRole: currentParams?.seatRole ?? opts?.seatRole,
          persistent: currentParams?.persistent ?? opts?.persistent,
          fast: currentParams?.fast ?? readFastMode(currentParams?.harness ?? harness),
          registeredSeat: currentParams?.registeredSeat ?? opts?.registeredSeat,
          terminalKind: currentParams?.terminalKind ?? opts?.terminalKind,
        },
      );
    };
    const onAutoClose = opts?.autoClose
      ? (termination?: Promise<void>, exitSessionId?: string, exitGeneration?: string) => {
        const panel = apiRef.current?.getPanel(id);
        if (!panel) return;
        const currentParams = panel.params as TermParams | undefined;
        if (exitSessionId && currentParams?.sessionId !== exitSessionId) return;
        if (exitGeneration && currentParams?.generation && currentParams.generation !== exitGeneration) return;
        if (!exitSessionId && currentParams?.sessionId !== sessionId) return;
        void closeTerminal(panel, () => disposingRef.current ? undefined : apiRef.current?.getPanel(id), termination)
          .catch((error) => onStageErrorRef.current?.(terminalCloseError(error)));
      }
      : undefined;
    const n = floatSeq++ % 6;

    const rect = opts?.initialRect;
    const left = rect ? rect.left : 28 + n * 30;
    const top = rect ? rect.top : 28 + n * 30;
    const width = rect ? rect.width : 680;
    const height = rect ? rect.height : 440;

    const resolvedTerminalKind: "freeform" | undefined =
      opts?.terminalKind ??
      (opts?.attach || opts?.registeredSeat || opts?.seatRole ? undefined : "freeform");

    api.addPanel({
      id,
      component: "terminal",
      tabComponent: "terminal",
      title: opts?.title ?? terminalTabTitle({ harness, folder, model, seatRole: opts?.seatRole }),
      params: {
        harness,
        folder,
        model,
        profileId: opts?.profileId,
        accountId: opts?.accountId,
        effort: opts?.effort,
        permissionMode: opts?.permissionMode,
        resume: opts?.resume,
        seatRole: opts?.seatRole,
        fast,
        sessionId,
        attach: opts?.attach,
        persistent: opts?.persistent,
        serialized: opts?.serialized,
        stageActive: stageActiveRef.current,
        registeredSeat: opts?.registeredSeat,
        terminalKind: resolvedTerminalKind,
        attachmentIntent: opts?.attachmentIntent,
        generation: opts?.generation,
        onRespawn,
        onAutoClose,
        onStatusChange: (s) => {
          const livePanel = apiRef.current?.getPanel(id);
          const currentSid = (livePanel?.params as TermParams)?.sessionId ?? sessionId;
          if (s === "dead") {
            deadIds.current.add(id);
            // Death is not a finished slice. Drop the working flag only.
            dispatchWorkerActivity(currentSid, { type: "process-dead" });
          }
          syncSessions();
        },
        onAdoptSession: (result: RegisteredStartResult) => {
          adoptSession(id, result);
        },
        onNotice: (message: string) => {
          onStageErrorRef.current?.(message);
        },
      } as TermParams,
      renderer: "always",
      floating: { position: { left, top }, width, height },
    });
    // Home Base desk/router seats record their resume id.
    if (opts?.seatRole && !opts.attach) {
      void transport.call("seats_set_resume", {
        folder,
        role: opts.seatRole,
        resumeId: sessionId,
      }).catch(() => {});
    }
    positions.current.set(sessionId, { left, top });
    scheduleTidy(50);
  }

  /** A panel by its Dockview panel id (what the rail's McSession carries) or
   *  by its pty session id (what the tab's Restart carries). */
  function resolvePanel(idOrSessionId: string): IDockviewPanel | null {
    const api = apiRef.current;
    if (!api) return null;
    return (
      api.panels.find((panel) => panel.id === idOrSessionId) ??
      findPanelBySessionId(api.panels, idOrSessionId) ??
      null
    );
  }

  function readStageSize() {
    const host = containerRef.current;
    if (!host) return;
    const container = { width: host.clientWidth, height: host.clientHeight };
    if (container.width <= MIN_TILE_LAYOUT_WIDTH || container.height <= 0) {
      // Restoring to the previous size still needs a fresh layout.
      lastTidiedSizeRef.current = undefined;
      return;
    }
    return container;
  }

  function stageSizeChanged() {
    const size = readStageSize();
    const last = lastTidiedSizeRef.current;
    return size !== undefined && (size.width !== last?.width || size.height !== last.height);
  }

  function scheduleTidy(delayMs: number, resizeOnly = false) {
    if (disposingRef.current) return;
    // A resize can share the timer, but must preserve pending add/remove work.
    resizeOnly = resizeOnly && pendingTidyRef.current?.resizeOnly !== false;
    cancelTidy();
    const timer = setTimeout(() => {
      pendingTidyRef.current = undefined;
      if (resizeOnly && (!stageActiveRef.current || !stageSizeChanged())) return;
      tidy();
    }, delayMs);
    pendingTidyRef.current = { timer, resizeOnly };
  }

  /** Arrange every floating tile into equal full-height columns across the stage. */
  function tidy() {
    const api = apiRef.current;
    if (!api || disposingRef.current) return;
    const container = readStageSize();
    if (!container || api.panels.length === 0) return;
    const tidyTiles = orderTilesBySeat(api.panels, seatOrderRef.current);
    if (tidyTiles.length === 0) return;
    cancelTidy();
    const rects = tileColumns(tidyTiles.length, container, 0);

    tidyTiles.forEach((p, i) => {
      const prm = p.params as TermParams;
      const sid = prm.sessionId;
      const r = rects[i];
      if (!r) return;
      api.addFloatingGroup(p, { x: r.left, y: r.top, width: r.width, height: r.height });
      positions.current.set(sid, { left: r.left, top: r.top });
    });
    lastTidiedSizeRef.current = container;
  }

  /** Kill the pty behind the panel and respawn it in place. `override` swaps
   *  the identity (for example the account); everything else is preserved.
   *  One restart per original session. A refused close leaves that panel up. */
  function restartTerminal(idOrSessionId: string, override?: RestartOverride): Promise<void> {
    const api = apiRef.current;
    const target = resolvePanel(idOrSessionId);
    if (!api || !target) return Promise.resolve();
    const sessionId = (target.params as TermParams).sessionId;
    const inflight = restartInflightRef.current.get(sessionId);
    if (inflight) return inflight;

    let resolveRun: () => void = () => {};
    let rejectRun: (error: unknown) => void = () => {};
    const run = new Promise<void>((resolve, reject) => {
      resolveRun = resolve;
      rejectRun = reject;
    });
    restartInflightRef.current.set(sessionId, run);

    void (async () => {
      try {
        // Restart resolves the seat exactly as Open does: its project's profile
        // policy (UI-10), and for a registered worker seat the Bridge's
        // POST /seats/open resolution (UI-9).
        const spec = await restartSpecWithProjects(
          api.panels,
          sessionId,
          () => transport.call<Project[]>("projects_list"),
          (seat) => requestSeatOpen((name, args) => transport.call(name, args), seat),
        );
        if (!spec) {
          resolveRun();
          return;
        }
        const panelId = spec.panel.id;
        const initialRect = readPanelFloatingRect(spec.panel);
        const resume = await resolveRestartResume(spec, transportInvoke);
        const stillBeforeClose = apiRef.current?.panels.find((panel) => panel.id === panelId);
        if (
          disposingRef.current ||
          stillBeforeClose !== spec.panel ||
          (stillBeforeClose.params as TermParams).sessionId !== sessionId
        ) {
          resolveRun();
          return;
        }

        const nextAccountId = override?.accountId !== undefined ? override.accountId ?? null : spec.accountId ?? null;
        const previousAccountId = (spec.panel.params as TermParams).accountId ?? null;
        const announce = restartAnnounceLine(
          previousAccountId,
          nextAccountId,
          getCachedSeatRoster().accounts,
        );

        try {
          await terminateTerminal(spec.sessionId);
        } catch (error) {
          onStageErrorRef.current?.(
            "Restart left the original terminal in place because it did not close.",
          );
          rejectRun(error);
          return;
        }

        const liveApi = apiRef.current;
        const stillThere = liveApi?.panels.find((panel) => panel.id === panelId);
        if (!liveApi || disposingRef.current || stillThere !== spec.panel) {
          resolveRun();
          return;
        }
        if ((stillThere.params as TermParams).sessionId !== sessionId) {
          resolveRun();
          return;
        }

        const newSessionId = crypto.randomUUID();
        if (announce) {
          const unsubscribe = onTerminalRegistered((sid) => {
            if (sid !== newSessionId) return;
            unsubscribe();
            getTerminal(sid)?.write?.(`${announce}\r\n`);
          });
          setTimeout(() => unsubscribe(), 10000);
        }
        liveApi.removePanel(stillThere);
        addTerminal(override?.harness ?? spec.harness, spec.folder, override?.model ?? spec.model, {
          effort: override?.effort ?? spec.effort,
          permissionMode: spec.permissionMode,
          resume,
          profileId: override?.profileId !== undefined ? override.profileId : spec.profileId,
          accountId: nextAccountId,
          seatRole: spec.seatRole,
          sessionId: newSessionId,
          initialRect,
          registeredSeat: spec.registeredSeat,
          terminalKind: spec.terminalKind,
          // The Bridge's fast lane, unless the restart swaps the harness.
          ...(spec.fast !== undefined && !override?.harness ? { fast: spec.fast } : {}),
          ...(override?.title ? { title: override.title } : {}),
        });
        resolveRun();
      } catch (error) {
        rejectRun(error);
      } finally {
        restartInflightRef.current.delete(sessionId);
      }
    })();

    return run;
  }

  useImperativeHandle(stageRef, () => ({
    addTerminal,
    tidy,
    getApi: () => apiRef.current,
    restartTerminal,
    dispose: disposeStage,
  }));

  useEffect(() => {
    // The rail resize handle re-tidies on release: the stage width is final
    // by then, and tidy runs through the reflow guard like any other layout.
    const onRailResized = () => tidy();
    const onResize = () => {
      if (!stageActiveRef.current || !stageSizeChanged() || !apiRef.current?.panels.length) return;
      scheduleTidy(90, true);
    };
    const doc = typeof document !== "undefined" ? document : undefined;
    const onVisibilityChange = () => {
      if (doc?.visibilityState !== "visible" || !stageActiveRef.current || !apiRef.current?.panels.length) return;
      lastTidiedSizeRef.current = undefined;
      onResize();
    };
    const host = containerRef.current;
    const observer = host && typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(onResize)
      : undefined;
    if (host) observer?.observe(host);
    window.addEventListener("resize", onResize);
    window.addEventListener("meridian:rail-resized", onRailResized);
    doc?.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      observer?.disconnect();
      doc?.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("meridian:rail-resized", onRailResized);
      disposeStage();
    };
  }, []);

  // The Worker eligibility list is the tile order: a reorder saved from the
  // rail re-tidies the stage so the tiles follow it.
  const seatOrderKey = (seatOrder ?? []).join("|");
  const seatOrderMounted = useRef(false);
  useEffect(() => {
    if (!seatOrderMounted.current) {
      seatOrderMounted.current = true;
      return;
    }
    tidy();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seatOrderKey]);

  useEffect(() => {
    const onRestart = (e: Event) => {
      const sessionId = (e as CustomEvent<{ sessionId?: string }>).detail?.sessionId;
      if (!sessionId) return;
      return restartTerminal(sessionId).catch(() => {
        // The refusal is already on the rail via onStageError.
      });
    };
    window.addEventListener("meridian:restart-terminal", onRestart);
    return () => {
      window.removeEventListener("meridian:restart-terminal", onRestart);
    };
  }, []);

  useEffect(() => {
    const handleBuilderShown = () => {
      if (!shouldRefreshOnBuilderShown(stageActiveRef.current)) return;
      const api = apiRef.current;
      if (!api) return;
      const panels = api.panels.map((p) => ({
        params: p.params as TermParams | undefined,
      }));
      refreshStageTiles(panels);
    };
    window.addEventListener("meridian:builder-shown", handleBuilderShown);
    return () => {
      window.removeEventListener("meridian:builder-shown", handleBuilderShown);
    };
  }, []);

  // When this workspace (or surface) becomes active, run one layout refresh +
  // one overlay reconcile so terminals re-fit after dormancy. Hidden stages
  // must never keep doing this on every surface switch.
  useEffect(() => {
    const api = apiRef.current;
    if (!api) return;
    for (const panel of api.panels) {
      panel.api.updateParameters({ stageActive: active });
    }
    if (!active) return;
    if (api.panels.length && stageSizeChanged()) tidy();
    const panels = api.panels.map((p) => ({
      params: p.params as TermParams | undefined,
    }));
    refreshStageTiles(panels);
    reconcileAllOverlaysRef.current?.();
  }, [active]);

  const handleTransformFloatingGroupDrag = (context: FloatingGroupDragContext) => {
    if (context.group.api.location.type !== "floating") {
      return {
        left: context.proposed.left,
        top: context.proposed.top,
      };
    }
    const sid = (context.group.panels[0]?.params as TermParams | undefined)?.sessionId;
    const proposed = { left: context.proposed.left, top: context.proposed.top };
    const self = { width: context.proposed.width, height: context.proposed.height };
    const others: Rect[] = context.others.map((o) => ({ left: o.left, top: o.top, width: o.width, height: o.height }));
    const container = { width: context.container.width, height: context.container.height };
    const snapped = snapFloating(proposed, self, others, container, 12);
    if (sid) positions.current.set(sid, { left: snapped.left, top: snapped.top }); // remember where it ended up
    return snapped;
  };

  const onReady = (event: DockviewReadyEvent) => {
    stageReadyGenRef.current++;
    const gen = stageReadyGenRef.current;
    const api = event.api;
    disposeStage();
    apiRef.current = api;
    disposingRef.current = false;

    const d1 = api.onDidAddPanel(syncSessions);
    const d2 = api.onDidRemovePanel(() => {
      syncSessions();
      if (!disposingRef.current) scheduleTidy(50);
    });
    const d3 = api.onDidActivePanelChange(() => {
      syncSessions();
    });
    readyDisposablesRef.current.push(d1, d2, d3);

    // Live terminal output → working pulse. TerminalTile already calls
    // recordOutputBytes on PTY data; we mark that session working immediately,
    // keep it working while output continues, and return to live after
    // TERMINAL_OUTPUT_QUIET_MS of silence. Silence is not completion: the
    // worker frame goes idle, or back to a ready / needs-input state that
    // was reported explicitly. It never invents ready.
    const outputQuietTimers = new Map<string, number>();
    const clearOutputQuietTimer = (sessionId: string) => {
      const t = outputQuietTimers.get(sessionId);
      if (t !== undefined) {
        window.clearTimeout(t);
        outputQuietTimers.delete(sessionId);
      }
    };
    const unsubOutput = onTerminalOutput((sessionId) => {
      if (disposingRef.current) return;
      const targetPanel = findPanelBySessionId(api.panels, sessionId);
      if (!targetPanel) return;
      const wasActive = outputActiveSessionIds.current.has(sessionId);
      outputActiveSessionIds.current.add(sessionId);
      dispatchWorkerActivity(sessionId, { type: "output" });
      clearOutputQuietTimer(sessionId);
      outputQuietTimers.set(
        sessionId,
        window.setTimeout(() => {
          outputQuietTimers.delete(sessionId);
          // Late timer after panel removal / stage dispose must not resurrect.
          if (disposingRef.current) return;
          if (!findPanelBySessionId(apiRef.current?.panels ?? [], sessionId)) {
            outputActiveSessionIds.current.delete(sessionId);
            dispatchWorkerActivity(sessionId, { type: "silence" });
            return;
          }
          if (!outputActiveSessionIds.current.has(sessionId)) return;
          outputActiveSessionIds.current.delete(sessionId);
          dispatchWorkerActivity(sessionId, { type: "silence" });
          syncSessions();
        }, TERMINAL_OUTPUT_QUIET_MS),
      );
      if (!wasActive) syncSessions();
    });
    readyDisposablesRef.current.push({
      dispose: () => {
        unsubOutput();
        outputQuietTimers.forEach((t) => window.clearTimeout(t));
        outputQuietTimers.clear();
        for (const sessionId of outputActiveSessionIds.current) {
          dispatchWorkerActivity(sessionId, { type: "silence" });
        }
        outputActiveSessionIds.current.clear();
      },
    });

    const timers = new Map<string, number>();
    const subs = new Map<string, { dispose: () => void }>();
    const lastPanelDims = new Map<string, { width: number; height: number }>();
    const overlayObservers = new Map<string, { dispose: () => void }>();
    const overlayFrames = new Map<string, number>();

    // Every tile's real DOM lives in a `.dv-render-overlay` container whose
    // geometry Dockview copies (rAF-deferred) from the group's in-group
    // placeholder. That copy can be left stale — dockview 7.0.2's _pendingSize
    // re-applies an arbitrarily old size on the next visibility flip (tidy /
    // redock re-parents), resizing the CONTENT without the frame: the tile
    // keeps drawing (and the pty keeps wrapping) at a squeezed width inside a
    // wide frame. This reconciler is the guarantee: 150ms after a panel's
    // dimensions settle, re-derive the overlay geometry from live placeholder
    // rects and re-assert it when the copy drifted. It re-states dockview's own
    // sync from live reads, so it can never invent a size.
    // Suppress MutationObserver re-entry when WE write overlay styles.
    let suppressSelfMutation = false;

    const reconcileOverlay = (panel: IDockviewPanel) => {
      if (!shouldReconcileOverlay(stageActiveRef.current)) return;
      const contentEl = (panel as unknown as {
        view?: { content?: { element?: HTMLElement } };
      }).view?.content?.element;
      const overlayEl = contentEl?.closest?.(".dv-render-overlay") as HTMLElement | null;
      const referenceEl = panel.group?.element?.querySelector?.(
        ".dv-content-container",
      ) as HTMLElement | null;
      const resizeContainerEl = panel.group?.element?.closest?.(
        ".dv-resize-container",
      ) as HTMLElement | null;
      // Dockview briefly reports floating panels as hidden while it reparents
      // them, even though their resize containers already have final geometry.
      // Keep respecting hidden docked tabs, but repair floating overlays through
      // that transition so a late 0px/100px write cannot become visible.
      if (!panel.api.isVisible && !resizeContainerEl) return;
      const rootEl = overlayEl?.parentElement;
      if (!overlayEl || !referenceEl || !rootEl) return;
      const boxOf = (el: HTMLElement): Box => {
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, width: r.width, height: r.height };
      };
      const reference = referenceWithContainerWidth(
        boxOf(referenceEl),
        resizeContainerEl?.clientWidth ?? 0,
      );
      const repair = overlayRepair(reference, boxOf(overlayEl), boxOf(rootEl));
      if (repair) {
        // MutationObserver delivers records as a microtask — keep the flag set
        // until after that delivery so we don't re-trigger ourselves.
        suppressSelfMutation = true;
        overlayEl.style.left = `${repair.left}px`;
        overlayEl.style.top = `${repair.top}px`;
        overlayEl.style.width = `${repair.width}px`;
        overlayEl.style.height = `${repair.height}px`;
        queueMicrotask(() => {
          suppressSelfMutation = false;
        });
      }
      // Re-push from the stage (authority) using the settled content box so a
      // tile cannot keep a pre-layout ~100px-wide grid inside a correctly
      // sized frame.
      const push = layoutSizeFromReference(reference);
      const sId = (panel.params as TermParams)?.sessionId;
      if (push && sId && push.width > MIN_TILE_LAYOUT_WIDTH) {
        getTerminal(sId)?.layoutTile(push.width, push.height);
      }
    };

    const scheduleOverlayReconcile = (panel: IDockviewPanel) => {
      if (!shouldReconcileOverlay(stageActiveRef.current)) return;
      const pending = overlayFrames.get(panel.id);
      if (pending !== undefined) window.cancelAnimationFrame(pending);
      overlayFrames.set(panel.id, window.requestAnimationFrame(() => {
        overlayFrames.delete(panel.id);
        reconcileOverlay(panel);
      }));
    };

    const observeOverlayGeometry = (panel: IDockviewPanel) => {
      if (overlayObservers.has(panel.id)) return;
      if (
        typeof ResizeObserver === "undefined"
        || typeof MutationObserver === "undefined"
      ) return;
      const contentEl = (panel as unknown as {
        view?: { content?: { element?: HTMLElement } };
      }).view?.content?.element;
      const overlayEl = contentEl?.closest?.(".dv-render-overlay") as HTMLElement | null;
      const resizeContainerEl = panel.group?.element?.closest?.(
        ".dv-resize-container",
      ) as HTMLElement | null;
      if (!overlayEl || !resizeContainerEl) return;

      const resizeObserver = new ResizeObserver(() => scheduleOverlayReconcile(panel));
      resizeObserver.observe(overlayEl);
      resizeObserver.observe(resizeContainerEl);
      // A hidden overlay has no observable box, so Dockview's late inline
      // 0px/100px write does not always emit a resize notification. Watching
      // its style catches that exact reparenting race; overlayRepair's
      // tolerance makes the follow-up notification a no-op. Self-writes from
      // reconcileOverlay are suppressed so we don't re-trigger ourselves.
      const styleObserver = new MutationObserver(() => {
        if (shouldSuppressOverlayMutation(suppressSelfMutation)) return;
        scheduleOverlayReconcile(panel);
      });
      styleObserver.observe(overlayEl, { attributes: true, attributeFilter: ["style"] });
      overlayObservers.set(panel.id, {
        dispose: () => {
          resizeObserver.disconnect();
          styleObserver.disconnect();
        },
      });
      scheduleOverlayReconcile(panel);
    };

    reconcileAllOverlaysRef.current = () => {
      for (const panel of api.panels) {
        scheduleOverlayReconcile(panel);
      }
    };

    const wirePanel = (panel: IDockviewPanel) => {
      const id = panel.id;
      const sessionId = (panel.params as TermParams)?.sessionId;
      if (sessionId) {
        const w = panel.api.width;
        const h = panel.api.height;
        if (w > MIN_TILE_LAYOUT_WIDTH && h > 0) {
          lastPanelDims.set(sessionId, { width: w, height: h });
        }
      }

      const sub = panel.api.onDidDimensionsChange((event) => {
        const width = event?.width ?? panel.api.width;
        const height = event?.height ?? panel.api.height;
        const sId = (panel.params as TermParams)?.sessionId;
        // Reflow guard: Dockview reports its ~100px re-parent placeholder
        // through this event during dock/tidy/collapse; a terminal must never
        // adopt it (the tile guards too, this just keeps the noise out).
        if (sId && width > MIN_TILE_LAYOUT_WIDTH && height > 0) {
          lastPanelDims.set(sId, { width, height });
          getTerminal(sId)?.layoutTile(width, height);
        }

        window.clearTimeout(timers.get(id));
        timers.set(id, window.setTimeout(() => {
          reconcileOverlay(panel);
          const settledSessionId = (panel.params as TermParams)?.sessionId;
          // Floating panels report isVisible=false mid-reparent while their
          // resize container already has final geometry (same exception as
          // reconcileOverlay). Always flush after settle when floating.
          const floating = !!(panel.group?.element?.closest?.(".dv-resize-container"));
          if (settledSessionId && (panel.api.isVisible || floating)) {
            getTerminal(settledSessionId)?.flushLayout();
          }
        }, 150));
      });
      subs.set(id, sub);
      type PanelParamEventApi = {
        onDidParametersChange?: (cb: (params: Record<string, unknown>) => void) => { dispose(): void };
      };
      const panelParamApi = panel.api as unknown as PanelParamEventApi;
      if (typeof panelParamApi.onDidParametersChange === "function") {
        const subParams = panelParamApi.onDidParametersChange(() => {
          syncSessions();
        });
        subs.set(`params:${id}`, subParams);
      }

      if (typeof window.requestAnimationFrame === "function") {
        window.requestAnimationFrame(() => observeOverlayGeometry(panel));
      } else {
        observeOverlayGeometry(panel);
      }
    };

    api.panels.forEach(wirePanel);
    const d4 = api.onDidAddPanel((panel: IDockviewPanel) => wirePanel(panel));
    const d5 = api.onDidRemovePanel((panel: IDockviewPanel) => {
      const id = panel.id;
      const prm = panel.params as { sessionId?: string } | undefined;
      const sessionId = prm?.sessionId;
      if (sessionId) {
        lastPanelDims.delete(sessionId);
        positions.current.delete(sessionId);
        // Drop output-active state so a late quiet timer cannot resurrect.
        clearOutputQuietTimer(sessionId);
        outputActiveSessionIds.current.delete(sessionId);
        clearWorkerActivity(sessionId);
      }
      subs.get(id)?.dispose(); subs.delete(id);
      subs.get(`params:${id}`)?.dispose(); subs.delete(`params:${id}`);
      window.clearTimeout(timers.get(id)); timers.delete(id);
      overlayObservers.get(id)?.dispose(); overlayObservers.delete(id);
      const overlayFrame = overlayFrames.get(id);
      if (overlayFrame !== undefined) window.cancelAnimationFrame(overlayFrame);
      overlayFrames.delete(id);
      deadIds.current.delete(id);
    });
    readyDisposablesRef.current.push(d4, d5);
    readyDisposablesRef.current.push({
      dispose: () => {
        overlayObservers.forEach((observer) => observer.dispose());
        overlayObservers.clear();
        overlayFrames.forEach((frame) => window.cancelAnimationFrame(frame));
        overlayFrames.clear();
      },
    });

    const unsub = onTerminalRegistered((sessionId) => {
      const d = lastPanelDims.get(sessionId);
      if (d) {
        getTerminal(sessionId)?.layoutTile(d.width, d.height);
      }
    });
    readyDisposablesRef.current.push({ dispose: unsub });

    if (typeof window !== "undefined" && typeof window.setInterval === "function") {
      readyDisposablesRef.current.push({ dispose: startWorkerActivityPoll() });
    }

    syncSessions();

    if (bootstrap) {
      bootstrap(
        {
          addTerminal,
          tidy,
          getApi: () => apiRef.current,
          restartTerminal,
          dispose: disposeStage,
        },
        { isCurrent: () => gen === stageReadyGenRef.current },
      );
    }
  };

  return (
    <div className="mc-stage" ref={containerRef}>
      {localSessions.length === 0 && (
        <div className="mc-empty" data-testid="mc-stage-empty">
          {STAGE_EMPTY_GUIDANCE}
        </div>
      )}
      <div className="mc-dock">
        <DockviewReact
          className="dockview-theme-light"
          components={components}
          tabComponents={tabComponents}
          watermarkComponent={BlankWatermark}
          transformFloatingGroupDrag={handleTransformFloatingGroupDrag}
          getTabContextMenuItems={() => [{ component: FloatMenuItem }]}
          onReady={onReady}
        />
      </div>
    </div>
  );
}
