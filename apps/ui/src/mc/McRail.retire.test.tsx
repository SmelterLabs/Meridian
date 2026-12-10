/** McRail: guarded permanent retire and delete for inactive worker seats. Shared setup: McRail.fixture.tsx. */
import {
  invokeMock,
  textOf,
  textContent,
  renderRail,
  rerenderRail,
  runEffects,
  findNode,
  findNodes,
} from "./McRail.fixture";
import { afterEach, describe, it, expect, vi, beforeEach } from "vitest";
import type { ReactNode } from "react";
import { HttpTransportError } from "../transport/types";
import { RETIRE_SEAT_EVENT } from "./TerminalTab";

describe("McRail guarded permanent retire/delete for inactive worker seats", () => {
  const seatProject = {
    name: "Atlas",
    folder: "C:\\dev\\Atlas",
    createdAt: "",
    lastActiveAt: "",
    workers: [
      { id: "atlas-codex", harness: "codex", folder: "C:\\dev\\Atlas-codex", label: "Atlas Codex" },
      {
        id: "atlas-opencode6",
        harness: "opencode",
        folder: "C:\\dev\\Atlas-opencode6",
        label: "Atlas Opencode 6",
        model: "llama.cpp/qwen3.8-27b",
      },
      {
        id: "atlas-opencode7",
        harness: "opencode",
        folder: "C:\\dev\\Atlas-opencode7",
        label: "Atlas Opencode 7",
        model: "openrouter/some/model",
      },
    ],
    seat_eligibility: [
      { id: "atlas-opencode6", standby: false },
      { id: "atlas-codex", standby: false },
      { id: "atlas-opencode7", standby: false },
    ],
  } as any;

  function mockInvoke(handlers: {
    pty_list_sessions?: unknown | (() => unknown);
    remove_worker?:
      | unknown
      | Error
      | ((args: Record<string, unknown>) => unknown | Promise<unknown>);
  } = {}) {
    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === "pty_list_sessions") {
        const next = handlers.pty_list_sessions;
        if (typeof next === "function") return next();
        if (next instanceof Error) throw next;
        return next ?? [];
      }
      if (command === "remove_worker") {
        const next = handlers.remove_worker;
        if (typeof next === "function") return next(args ?? {});
        if (next instanceof Error) throw next;
        return next;
      }
      return undefined;
    });
  }

  beforeEach(() => {
    invokeMock.mockClear();
    mockInvoke();
    // The rail subscribes to the seat tile's retire event on window; node has none.
    (globalThis as any).window = new EventTarget();
  });

  afterEach(() => {
    delete (globalThis as any).window;
  });

  /**
   * Arm the retire confirmation the way a seat tile's ✕ menu does: mount the
   * rail (running its effects — that is where it subscribes to the window
   * event), dispatch meridian:retire-seat for the seat's worktree folder,
   * unmount, and hand back the re-rendered tree.
   */
  function armRetire(opts: any, folder: string) {
    renderRail(opts);
    const unmount = runEffects();
    window.dispatchEvent(new CustomEvent(RETIRE_SEAT_EVENT, { detail: { folder } }));
    unmount();
    return rerenderRail(opts);
  }

  /** The eligibility row for a seat, by its label — proof the seat is still on the rail. */
  function seatRow(tree: ReactNode, label: string) {
    return findNodes(tree, (node) => node.props?.className?.includes("mc-fleet-prefs-row")).find(
      (row) => textContent(row).includes(label),
    );
  }

  it("keeps nothing destructive on the row: Reopen stays inline and the rail's rows carry no menu at all", () => {
    const onOpenWorker = vi.fn();
    const opts = {
      fleetProject: seatProject,
      rows: [{ id: "atlas-codex", harness: "codex", folder: "C:\\dev\\Atlas-codex", model: "" }] as any,
      onOpenWorker,
      onSeatEligibilityChange: vi.fn(),
    };
    const tree = renderRail(opts);

    expect(findNodes(tree, (n) => n.props?.className?.includes("mc-fleet-retire-btn"))).toHaveLength(0);
    // The rail's Workers list is plain: the Role menu lives in the settings
    // window, and no retire/close menu renders on a row.
    expect(findNodes(tree, (n) => n.props?.["aria-haspopup"] === "menu")).toHaveLength(0);
    expect(findNode(tree, (n) => n.props?.role === "menu")).toBeFalsy();
    expect(textContent(tree)).not.toMatch(/Kill All|Stop all|Stop every|mc-kill-btn|daemon_shutdown/i);

    const rows = findNodes(tree, (node) => node.props?.className?.includes("mc-fleet-prefs-row"));
    const row0Reopen = findNode(rows[0], (n) => n.props?.className?.includes("mc-fleet-reopen-btn"));
    expect(textOf(row0Reopen)).toBe("Reopen");
    row0Reopen.props.onClick({ stopPropagation: vi.fn() });
    expect(onOpenWorker).toHaveBeenCalledWith(expect.objectContaining({ id: "atlas-opencode6" }));
    expect(invokeMock).not.toHaveBeenCalledWith("remove_worker", expect.anything());
  });

  it("arms the confirm only for a registered seat of the fleet project, matching the folder however it is spelled", () => {
    const opts = {
      fleetProject: seatProject,
      rows: [] as any,
      onRefreshProjects: vi.fn(),
      onWorkerRemoved: vi.fn(),
      onSeatEligibilityChange: vi.fn(),
    };
    const dialogIn = (tree: ReactNode) => findNode(tree, (node) => node.props?.role === "dialog");

    // Not a seat of this project: nothing opens.
    expect(dialogIn(armRetire(opts, "C:\\dev\\Atlas-nope"))).toBeFalsy();
    // No fleet project: nothing to match against.
    expect(dialogIn(armRetire({ ...opts, fleetProject: undefined }, "C:\\dev\\Atlas-opencode6"))).toBeFalsy();

    // Path-normalised: forward slashes, case and a trailing slash still name the seat.
    const dialog = dialogIn(armRetire(opts, "c:/dev/atlas-opencode6/"));
    expect(dialog).toBeTruthy();
    expect(textOf(findNode(dialog, (n) => n.props?.className === "mc-kill-modal-title"))).toContain(
      "Atlas Opencode 6",
    );
    // Arming is not deleting.
    expect(invokeMock).not.toHaveBeenCalledWith("remove_worker", expect.anything());
    expect(opts.onWorkerRemoved).not.toHaveBeenCalled();
  });

  it("the seat tile's retire event opens the guarded confirm with the required warning text, and Cancel closes without deleting", () => {
    const opts = {
      fleetProject: seatProject,
      rows: [] as any,
      onOpenWorker: vi.fn(),
      onRefreshProjects: vi.fn(),
      onWorkerRemoved: vi.fn(),
      onSeatEligibilityChange: vi.fn(),
    };

    let tree = armRetire(opts, "C:\\dev\\Atlas-opencode6");
    const dialog = findNode(tree, (node) => node.props?.role === "dialog");
    expect(dialog).toBeTruthy();

    // Required confirm warning text — unchanged by the move onto the tile.
    const title = textOf(findNode(dialog, (n) => n.props?.className === "mc-kill-modal-title"));
    expect(title).toContain("Permanently delete Atlas Opencode 6?");
    const body = textOf(findNode(dialog, (n) => n.props?.className === "mc-kill-modal-body"));
    expect(body).toContain(
      "Removes its worktree and recycles its number. This is different from Close/Reopen.",
    );

    // Cancel closes dialog without calling remove_worker
    const cancelBtn = findNode(
      dialog,
      (n) => n.type === "button" && textOf(n) === "Cancel",
    );
    expect(cancelBtn).toBeTruthy();
    cancelBtn.props.onClick();

    tree = rerenderRail(opts);
    expect(findNode(tree, (node) => node.props?.role === "dialog")).toBeFalsy();
    expect(invokeMock).not.toHaveBeenCalledWith("remove_worker", expect.anything());
    expect(opts.onWorkerRemoved).not.toHaveBeenCalled();
  });

  it("a PTY that appears after the retire modal is armed prevents remove_worker", async () => {
    mockInvoke({
      pty_list_sessions: [
        { id: "pty-late", folder: "C:\\dev\\Atlas-opencode6" },
      ],
      remove_worker: {
        removed: seatProject.workers[1],
        folder: seatProject.workers[1].folder,
        folderDeleted: true,
      },
    });
    const opts = {
      fleetProject: seatProject,
      rows: [] as any,
      ptySessions: [] as any,
      onRefreshProjects: vi.fn(),
      onWorkerRemoved: vi.fn(),
      onSeatEligibilityChange: vi.fn(),
    };

    let tree = armRetire(opts, "C:\\dev\\Atlas-opencode6");
    await findNode(tree, (n) => n.type === "button" && textOf(n) === "Confirm").props.onClick();

    expect(invokeMock).toHaveBeenCalledWith("pty_list_sessions");
    expect(invokeMock).not.toHaveBeenCalledWith("remove_worker", expect.anything());
    expect(opts.onWorkerRemoved).not.toHaveBeenCalled();
    tree = rerenderRail(opts);
    expect(findNode(tree, (node) => node.props?.role === "dialog")).toBeTruthy();
    expect(textContent(findNode(tree, (n) => n.props?.role === "alert"))).toContain(
      "still has a live terminal",
    );
  });

  it("PTY-read failure at confirm refuses remove_worker", async () => {
    mockInvoke({
      pty_list_sessions: new Error("pty down"),
      remove_worker: {
        removed: seatProject.workers[1],
        folder: seatProject.workers[1].folder,
        folderDeleted: true,
      },
    });
    const opts = {
      fleetProject: seatProject,
      rows: [] as any,
      ptySessions: [] as any,
      onRefreshProjects: vi.fn(),
      onWorkerRemoved: vi.fn(),
      onSeatEligibilityChange: vi.fn(),
    };

    let tree = armRetire(opts, "C:\\dev\\Atlas-opencode6");
    await findNode(tree, (n) => n.type === "button" && textOf(n) === "Confirm").props.onClick();

    expect(invokeMock).not.toHaveBeenCalledWith("remove_worker", expect.anything());
    expect(opts.onWorkerRemoved).not.toHaveBeenCalled();
    tree = rerenderRail(opts);
    expect(findNode(tree, (node) => node.props?.role === "dialog")).toBeTruthy();
    expect(textContent(findNode(tree, (n) => n.props?.role === "alert"))).toContain(
      "Could not confirm live terminals",
    );
    expect(textContent(findNode(tree, (n) => n.props?.role === "alert"))).toContain(
      "Retry retirement",
    );
  });

  it("keep-folder confirm also re-checks live PTY and refuses without remove_worker", async () => {
    const ptyBox: { current: unknown[] } = { current: [] };
    mockInvoke({
      pty_list_sessions: () => ptyBox.current,
      remove_worker: (args: Record<string, unknown>) => {
        if (!args.keepFolder) {
          throw new Error(
            JSON.stringify({
              ok: false,
              error: {
                code: "worker_worktree_dirty",
                message: "1 uncommitted file in seat folder — nothing was deleted",
              },
            }),
          );
        }
        return {
          removed: seatProject.workers[1],
          folder: seatProject.workers[1].folder,
          folderDeleted: false,
        };
      },
    });
    const opts = {
      fleetProject: seatProject,
      rows: [] as any,
      onRefreshProjects: vi.fn(),
      onWorkerRemoved: vi.fn(),
      onSeatEligibilityChange: vi.fn(),
    };

    let tree = armRetire(opts, "C:\\dev\\Atlas-opencode6");
    await findNode(tree, (n) => n.type === "button" && textOf(n) === "Confirm").props.onClick();
    tree = rerenderRail(opts);
    const keepFolderBtn = findNode(
      tree,
      (n) => n.type === "button" && textOf(n) === "Remove row, keep folder",
    );
    expect(keepFolderBtn).toBeTruthy();
    ptyBox.current = [{ id: "pty-late", folder: "C:\\dev\\Atlas-opencode6" }];
    await keepFolderBtn.props.onClick();
    expect(invokeMock).not.toHaveBeenCalledWith(
      "remove_worker",
      expect.objectContaining({ keepFolder: true }),
    );
    expect(opts.onWorkerRemoved).not.toHaveBeenCalled();
  });

  it("keep-folder confirm fails closed when the PTY re-check cannot be read", async () => {
    let ptyCalls = 0;
    mockInvoke({
      pty_list_sessions: () => {
        ptyCalls += 1;
        if (ptyCalls > 1) throw new Error("pty down");
        return [];
      },
      remove_worker: (args: Record<string, unknown>) => {
        if (!args.keepFolder) {
          throw new Error(
            JSON.stringify({
              ok: false,
              error: {
                code: "worker_worktree_dirty",
                message: "1 uncommitted file in seat folder — nothing was deleted",
              },
            }),
          );
        }
        return {
          removed: seatProject.workers[1],
          folder: seatProject.workers[1].folder,
          folderDeleted: false,
        };
      },
    });
    const opts = {
      fleetProject: seatProject,
      rows: [] as any,
      onRefreshProjects: vi.fn(),
      onWorkerRemoved: vi.fn(),
      onSeatEligibilityChange: vi.fn(),
    };

    let tree = armRetire(opts, "C:\\dev\\Atlas-opencode6");
    // Mounting the rail polls pty_list_sessions once; count only the confirm's own checks.
    ptyCalls = 0;
    await findNode(tree, (n) => n.type === "button" && textOf(n) === "Confirm").props.onClick();
    tree = rerenderRail(opts);
    const keepFolderBtn = findNode(
      tree,
      (n) => n.type === "button" && textOf(n) === "Remove row, keep folder",
    );
    expect(keepFolderBtn).toBeTruthy();
    await keepFolderBtn.props.onClick();
    expect(invokeMock).not.toHaveBeenCalledWith(
      "remove_worker",
      expect.objectContaining({ keepFolder: true }),
    );
    expect(opts.onWorkerRemoved).not.toHaveBeenCalled();
    tree = rerenderRail(opts);
    expect(findNode(tree, (node) => node.props?.role === "dialog")).toBeTruthy();
    expect(textContent(findNode(tree, (n) => n.props?.role === "alert"))).toContain(
      "Could not confirm live terminals",
    );
  });

  it("confirming retirement calls remove_worker, refreshes projects, and notifies workerRemoved", async () => {
    const removedWorker = seatProject.workers[1]; // atlas-opencode6
    mockInvoke({
      remove_worker: {
        removed: removedWorker,
        folder: removedWorker.folder,
        folderDeleted: true,
        recycledNumber: 6,
      },
    });

    const opts = {
      fleetProject: seatProject,
      rows: [] as any,
      onRefreshProjects: vi.fn().mockResolvedValue(undefined),
      onWorkerRemoved: vi.fn(),
      onSeatEligibilityChange: vi.fn(),
    };

    let tree = armRetire(opts, "C:\\dev\\Atlas-opencode6");
    const dialog = findNode(tree, (node) => node.props?.role === "dialog");
    const confirmBtn = findNode(
      dialog,
      (n) => n.type === "button" && textOf(n) === "Confirm",
    );
    expect(confirmBtn).toBeTruthy();

    await confirmBtn.props.onClick();

    expect(invokeMock).toHaveBeenCalledWith("remove_worker", {
      projectFolder: seatProject.folder,
      workerId: "atlas-opencode6",
    });
    expect(opts.onRefreshProjects).toHaveBeenCalledOnce();
    expect(opts.onWorkerRemoved).toHaveBeenCalledWith(
      expect.objectContaining({ id: "atlas-opencode6" }),
    );

    tree = rerenderRail(opts);
    expect(findNode(tree, (node) => node.props?.role === "dialog")).toBeFalsy();
  });

  it("retires an idle seat that still has an open tile, closing the tile only once the backend agrees", async () => {
    const removedWorker = seatProject.workers[0];
    mockInvoke({
      remove_worker: {
        removed: removedWorker,
        folder: removedWorker.folder,
        folderDeleted: true,
        recycledNumber: 1,
      },
    });
    const opts = {
      fleetProject: seatProject,
      rows: [
        { id: "atlas-codex", harness: "codex", folder: "C:\\dev\\Atlas-codex", model: "" },
      ] as any,
      onRefreshProjects: vi.fn().mockResolvedValue(undefined),
      onWorkerRemoved: vi.fn(),
      onSeatEligibilityChange: vi.fn(),
    };
    let tree = renderRail(opts);
    // The idle row reads literally idle — no profile text from the open tile.
    const idleRow = findNodes(
      tree,
      (node) => node.props?.className?.includes("mc-fleet-prefs-row"),
    ).find((row) => textContent(row).includes("Atlas Codex"));
    expect(textOf(findNode(idleRow, (n) => n.props?.className === "mc-fleet-name"))).toBe(
      "Atlas Codex",
    );

    tree = armRetire(opts, "C:\\dev\\Atlas-codex");
    const confirmBtn = findNode(
      findNode(tree, (node) => node.props?.role === "dialog"),
      (n) => n.type === "button" && textOf(n) === "Confirm",
    );
    await confirmBtn.props.onClick();
    expect(opts.onWorkerRemoved).toHaveBeenCalled();
    expect(invokeMock).toHaveBeenCalledWith("remove_worker", {
      projectFolder: seatProject.folder,
      workerId: "atlas-codex",
    });
    // The tile is closed by the removal callback, and that callback is now
    // gated on the Bridge: announcing it first meant a refused removal still
    // closed the tile and dropped the seat. It fires once, after the call.
    const closeCall = opts.onWorkerRemoved.mock.invocationCallOrder[0];
    const removeIdx = invokeMock.mock.calls.findIndex((c) => c[0] === "remove_worker");
    expect(removeIdx).toBeGreaterThanOrEqual(0);
    const removeCall = invokeMock.mock.invocationCallOrder[removeIdx];
    expect(removeCall).toBeLessThan(closeCall);
    expect(opts.onWorkerRemoved).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["worker_worktree_dirty", "1 uncommitted file in seat folder — nothing was deleted"],
    ["worker_unmerged_commits", "2 commits are not in main — nothing was deleted"],
  ])("surfaces the %s refusal and offers the keep-folder escape hatch", async (code, message) => {
    mockInvoke({
      remove_worker: (args: Record<string, unknown>) => {
        if (!args.keepFolder) {
          throw new Error(JSON.stringify({ ok: false, error: { code, message } }));
        }
        return {
          removed: seatProject.workers[1],
          folder: seatProject.workers[1].folder,
          folderDeleted: false,
        };
      },
    });

    const opts = {
      fleetProject: seatProject,
      rows: [] as any,
      onRefreshProjects: vi.fn().mockResolvedValue(undefined),
      onWorkerRemoved: vi.fn(),
      onSeatEligibilityChange: vi.fn(),
    };

    let tree = armRetire(opts, "C:\\dev\\Atlas-opencode6");

    // Confirm the initial remove
    await findNode(tree, (n) => n.type === "button" && textOf(n) === "Confirm").props.onClick();

    // Shows alert and offers keep-folder button
    tree = rerenderRail(opts);
    const alert = findNode(tree, (n) => n.props?.role === "alert");
    expect(textContent(alert)).toContain(message);
    // Refused: nothing was deleted, and the seat is still on the rail.
    expect(opts.onRefreshProjects).not.toHaveBeenCalled();
    expect(seatRow(tree, "Atlas Opencode 6")).toBeTruthy();

    const keepFolderBtn = findNode(
      tree,
      (n) => n.type === "button" && textOf(n) === "Remove row, keep folder",
    );
    expect(keepFolderBtn).toBeTruthy();

    await keepFolderBtn.props.onClick();

    expect(invokeMock).toHaveBeenLastCalledWith("remove_worker", {
      projectFolder: seatProject.folder,
      workerId: "atlas-opencode6",
      keepFolder: true,
    });
    expect(opts.onWorkerRemoved).toHaveBeenCalledWith(
      expect.objectContaining({ id: "atlas-opencode6" }),
    );
  });

  // The HTTP transport throws HttpTransportError (message = the Bridge's
  // sentence, body = the envelope). The retire modal must surface the code,
  // the branch, and the keep-folder escape hatch from that envelope.
  it("an HttpTransportError refusal renders the code, the branch, and the keep-folder escape hatch", async () => {
    const envelope = {
      ok: false,
      error: {
        code: "worker_unmerged_commits",
        message:
          "2 commits on this seat's branch are not yet in main — nothing was deleted",
        branch: "slice/20260920-sampleapp-fix",
      },
    };
    mockInvoke({
      remove_worker: new HttpTransportError(envelope.error.message, 409, envelope),
    });

    const opts = {
      fleetProject: seatProject,
      rows: [] as any,
      onRefreshProjects: vi.fn().mockResolvedValue(undefined),
      onWorkerRemoved: vi.fn(),
      onSeatEligibilityChange: vi.fn(),
    };

    let tree = armRetire(opts, "C:\\dev\\Atlas-opencode6");
    await findNode(tree, (n) => n.type === "button" && textOf(n) === "Confirm").props.onClick();

    tree = rerenderRail(opts);
    const alert = findNode(tree, (n) => n.props?.role === "alert");
    expect(alert).toBeTruthy();
    expect(textContent(alert)).toContain(
      "worker_unmerged_commits: 2 commits on this seat's branch",
    );
    expect(textContent(alert)).toContain("Branch: slice/20260920-sampleapp-fix");
    // Refused: nothing was deleted and the parent was never told.
    expect(opts.onWorkerRemoved).not.toHaveBeenCalled();
    expect(opts.onRefreshProjects).not.toHaveBeenCalled();
    expect(seatRow(tree, "Atlas Opencode 6")).toBeTruthy();
    // The code survived the transport, so the escape hatch renders.
    expect(
      findNode(
        tree,
        (n) => n.type === "button" && textOf(n) === "Remove row, keep folder",
      ),
    ).toBeTruthy();
  });

  it("close remains non-destructive: Reopen opens the existing seat and close does not call remove_worker", () => {
    const onOpenWorker = vi.fn();
    const onClose = vi.fn();
    // 1 live terminal row and 2 inactive registered seats
    const liveRows = [
      { id: "chat:C:\\dev\\Atlas-opencode6:opencode", harness: "opencode", folder: "C:\\dev\\Atlas-opencode6", model: "" },
    ];
    const opts = {
      fleetProject: seatProject,
      rows: liveRows as any,
      onOpenWorker,
      onClose,
      onSeatEligibilityChange: vi.fn(),
    };

    const tree = renderRail(opts);

    // Closing a live session calls onClose only — does NOT call remove_worker
    const closeBtn = findNode(tree, (n) => n.props?.className === "mc-close");
    expect(closeBtn).toBeTruthy();
    closeBtn.props.onClick({ stopPropagation: vi.fn() });
    expect(onClose).toHaveBeenCalledWith("chat:C:\\dev\\Atlas-opencode6:opencode");
    expect(invokeMock).not.toHaveBeenCalledWith("remove_worker", expect.anything());

    // Reopen button on the closed seat opens the existing seat non-destructively
    const reopenBtn = findNode(tree, (n) => n.props?.className?.includes("mc-fleet-reopen-btn"));
    expect(reopenBtn).toBeTruthy();
    reopenBtn.props.onClick({ stopPropagation: vi.fn() });
    expect(onOpenWorker).toHaveBeenCalledWith(
      expect.objectContaining({ id: "atlas-codex" }),
    );
    expect(invokeMock).not.toHaveBeenCalledWith("remove_worker", expect.anything());
  });

  /**
   * The caller's roster, modelled the way MissionControl actually behaves: the
   * removal callback closes the seat's tiles and takes the seat off the parent's
   * list. Counting it is how the reviewer caught 2 -> 1 on a refusal.
   */
  function callerRoster() {
    const seats = seatProject.workers.map((worker: any) => worker.id);
    const onWorkerRemoved = vi.fn((worker: any) => {
      const index = seats.indexOf(worker?.id);
      if (index >= 0) seats.splice(index, 1);
    });
    return { seats, onWorkerRemoved };
  }

  it("a 409-dirty refusal keeps the seat and fires no removal callback at all", async () => {
    mockInvoke({
      remove_worker: new Error(
        JSON.stringify({
          ok: false,
          error: {
            code: "worker_worktree_dirty",
            message: "1 uncommitted file in seat folder — nothing was deleted",
          },
        }),
      ),
    });
    const roster = callerRoster();
    const opts = {
      fleetProject: seatProject,
      rows: [] as any,
      onRefreshProjects: vi.fn().mockResolvedValue(undefined),
      onWorkerRemoved: roster.onWorkerRemoved,
      onSeatEligibilityChange: vi.fn(),
    };

    expect(roster.seats).toHaveLength(3);

    let tree = armRetire(opts, "C:\\dev\\Atlas-opencode6");
    await findNode(tree, (n) => n.type === "button" && textOf(n) === "Confirm").props.onClick();

    expect(invokeMock).toHaveBeenCalledWith("remove_worker", {
      projectFolder: seatProject.folder,
      workerId: "atlas-opencode6",
    });
    // The backend refused, so the parent was never told anything happened.
    expect(opts.onWorkerRemoved).not.toHaveBeenCalled();
    expect(roster.seats).toEqual(["atlas-codex", "atlas-opencode6", "atlas-opencode7"]);
    expect(opts.onRefreshProjects).not.toHaveBeenCalled();

    tree = rerenderRail(opts);
    // The seat is still on the rail, and the reason is on screen.
    expect(seatRow(tree, "Atlas Opencode 6")).toBeTruthy();
    expect(textContent(findNode(tree, (n) => n.props?.role === "alert"))).toContain(
      "nothing was deleted",
    );
  });

  it("a refused keep-folder removal keeps the seat and fires no removal callback either", async () => {
    mockInvoke({
      remove_worker: new Error(
        JSON.stringify({
          ok: false,
          error: {
            code: "worker_worktree_dirty",
            message: "1 uncommitted file in seat folder — nothing was deleted",
          },
        }),
      ),
    });
    const roster = callerRoster();
    const opts = {
      fleetProject: seatProject,
      rows: [] as any,
      onRefreshProjects: vi.fn().mockResolvedValue(undefined),
      onWorkerRemoved: roster.onWorkerRemoved,
      onSeatEligibilityChange: vi.fn(),
    };

    let tree = armRetire(opts, "C:\\dev\\Atlas-opencode6");
    await findNode(tree, (n) => n.type === "button" && textOf(n) === "Confirm").props.onClick();

    tree = rerenderRail(opts);
    const keepFolderBtn = findNode(
      tree,
      (n) => n.type === "button" && textOf(n) === "Remove row, keep folder",
    );
    expect(keepFolderBtn).toBeTruthy();

    // The escape hatch is refused too — the seat went busy in the meantime.
    mockInvoke({
      remove_worker: new Error(
        JSON.stringify({
          ok: false,
          error: { code: "worker_active", message: "Seat is busy in active turn" },
        }),
      ),
    });
    await keepFolderBtn.props.onClick();

    expect(invokeMock).toHaveBeenLastCalledWith("remove_worker", {
      projectFolder: seatProject.folder,
      workerId: "atlas-opencode6",
      keepFolder: true,
    });
    expect(opts.onWorkerRemoved).not.toHaveBeenCalled();
    expect(roster.seats).toEqual(["atlas-codex", "atlas-opencode6", "atlas-opencode7"]);
    expect(opts.onRefreshProjects).not.toHaveBeenCalled();

    tree = rerenderRail(opts);
    expect(seatRow(tree, "Atlas Opencode 6")).toBeTruthy();
    expect(textContent(findNode(tree, (n) => n.props?.role === "alert"))).toContain(
      "Seat is busy in active turn",
    );
  });

  it("a successful removal notifies the parent exactly once, and only after remove_worker resolves", async () => {
    let settle!: (value: unknown) => void;
    mockInvoke({
      remove_worker: () =>
        new Promise((resolve) => {
          settle = resolve;
        }),
    });
    const roster = callerRoster();
    const opts = {
      fleetProject: seatProject,
      rows: [] as any,
      onRefreshProjects: vi.fn().mockResolvedValue(undefined),
      onWorkerRemoved: roster.onWorkerRemoved,
      onSeatEligibilityChange: vi.fn(),
    };

    const tree = armRetire(opts, "C:\\dev\\Atlas-opencode6");
    const pending = findNode(
      tree,
      (n) => n.type === "button" && textOf(n) === "Confirm",
    ).props.onClick();
    await vi.waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("remove_worker", expect.anything());
    });

    // In flight: the call has gone out and the parent still has every seat.
    expect(opts.onWorkerRemoved).not.toHaveBeenCalled();
    expect(roster.seats).toHaveLength(3);

    settle({ removed: seatProject.workers[1], folder: seatProject.workers[1].folder, folderDeleted: true });
    await pending;

    expect(opts.onWorkerRemoved).toHaveBeenCalledTimes(1);
    expect(opts.onWorkerRemoved).toHaveBeenCalledWith(
      expect.objectContaining({ id: "atlas-opencode6" }),
    );
    expect(roster.seats).toEqual(["atlas-codex", "atlas-opencode7"]);
    expect(rerenderRail(opts)).toBeTruthy();
  });
});
