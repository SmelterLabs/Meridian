/**
 * What the Bridge itself is running on each coding CLI, and the hold a CLI update puts on new work.
 *
 * Every chat, task, plan step and review asks `begin` before it starts a CLI process and calls `end` when
 * that process is gone. So the Bridge knows its own processes without matching names, and one hold covers
 * every way a turn can start: while a CLI is held, `begin` waits, and nothing new starts on that CLI.
 */
import type { CliId } from "./cli-update-providers.js";

export type CliUseKind = "chat" | "review" | "plan-step";

/** Why a CLI is held: an update is waiting for running work to end, or the updater is running. */
export type CliHoldReason = "waiting" | "updating";

export interface CliUseOptions {
  readonly kind: CliUseKind;
  /** A chat only: whether it is replying now. A chat that is not is idle, and may be closed for an update. */
  readonly busy?: () => boolean;
  /** Ends the wait for a held CLI: `begin` rejects. */
  readonly signal?: AbortSignal | undefined;
  /** Called once, when the start has to wait for a hold. */
  readonly onHeld?: (reason: CliHoldReason) => void;
}

/** The little of a child process the record needs: its id, and to be told when it has ended. */
export interface TrackedChild {
  readonly pid?: number | undefined;
  once(event: "close", listener: () => void): unknown;
}

export interface CliUse {
  readonly cli: CliId;
  readonly kind: CliUseKind;
  /** Records a process started for this use, so it is never taken for an outside program. */
  track(child: TrackedChild): void;
  /** Closes the use when it is idle; true when it did. Set by a chat once its driver exists. */
  closeIfIdle: (() => boolean) | undefined;
  /** The use is over: its processes are gone. Safe to call twice. */
  end(): void;
}

export interface CliUsage {
  readonly replying: number;
  readonly idle: number;
  readonly reviews: number;
  readonly planSteps: number;
}

/** Work that an update waits for. Idle chats are not: they are closed. */
export function runningWork(usage: CliUsage): number {
  return usage.replying + usage.reviews + usage.planSteps;
}

/** What a held start says while it waits: "Claude is waiting to update" or "Claude is being updated". */
export function heldText(cliName: string, reason: CliHoldReason): string {
  return reason === "waiting" ? `${cliName} is waiting to update` : `${cliName} is being updated`;
}

export class CliHoldAbortedError extends Error {
  constructor() {
    super("Stopped while waiting for a CLI update.");
  }
}

interface LiveUse extends CliUse {
  readonly busy: () => boolean;
}

/** How long a process the Bridge started still counts as its own after it has ended: a helper it started
 *  can outlive it for a moment, and must not be taken for an outside program meanwhile. */
export const OWN_PROCESS_GRACE_MS = 60_000;

export class CliUseRegistry {
  private readonly uses = new Set<LiveUse>();
  private readonly holds = new Map<CliId, { reason: CliHoldReason; waiters: Set<() => void> }>();
  private readonly waiting = new Map<CliId, number>();
  private readonly releaseListeners = new Set<(cli: CliId) => void>();
  /** Every process the Bridge started for a use: alive (no end time) or ended at the time given. */
  private readonly started = new Map<number, number | null>();

  /** Resolves when the CLI may be started: at once, or when its hold is released. */
  async begin(cli: CliId, options: CliUseOptions): Promise<CliUse> {
    let told = false;
    for (let hold = this.holds.get(cli); hold; hold = this.holds.get(cli)) {
      if (options.signal?.aborted) throw new CliHoldAbortedError();
      if (!told) {
        told = true;
        try { options.onHeld?.(hold.reason); } catch { /* A notice never stops the wait. */ }
      }
      const current = hold;
      this.waiting.set(cli, (this.waiting.get(cli) ?? 0) + 1);
      try {
        await new Promise<void>((resolve, reject) => {
          const done = () => {
            options.signal?.removeEventListener("abort", stop);
            current.waiters.delete(done);
            resolve();
          };
          const stop = () => {
            current.waiters.delete(done);
            reject(new CliHoldAbortedError());
          };
          current.waiters.add(done);
          options.signal?.addEventListener("abort", stop, { once: true });
        });
      } finally {
        const left = (this.waiting.get(cli) ?? 1) - 1;
        if (left > 0) this.waiting.set(cli, left);
        else this.waiting.delete(cli);
      }
    }
    // Nothing is awaited between the last look at the hold and the use being counted: a hold placed
    // after this sees the use, and one placed before it made this wait.
    const use: LiveUse = {
      cli,
      kind: options.kind,
      busy: options.busy ?? (() => true),
      closeIfIdle: undefined,
      track: (child) => {
        const pid = child.pid;
        if (typeof pid !== "number") return;
        // Kept by the process's own end, not the use's: the two do not end at the same instant.
        this.started.set(pid, null);
        child.once("close", () => { this.started.set(pid, Date.now()); });
      },
      end: () => { this.uses.delete(use); },
    };
    this.uses.add(use);
    return use;
  }

  /** New work on this CLI waits from now on. Running work is not touched. */
  hold(cli: CliId, reason: CliHoldReason): void {
    const hold = this.holds.get(cli);
    if (hold) hold.reason = reason;
    else this.holds.set(cli, { reason, waiters: new Set() });
  }

  /** Lets everything that waited on this CLI start. Safe to call when it is not held. */
  release(cli: CliId): void {
    const hold = this.holds.get(cli);
    if (!hold) return;
    this.holds.delete(cli);
    for (const wake of [...hold.waiters]) wake();
    for (const listener of this.releaseListeners) {
      try { listener(cli); } catch { /* A listener never keeps a hold from ending. */ }
    }
  }

  /** Told each time a CLI's hold ends. */
  onRelease(listener: (cli: CliId) => void): () => void {
    this.releaseListeners.add(listener);
    return () => { this.releaseListeners.delete(listener); };
  }

  releaseAll(): void {
    for (const cli of [...this.holds.keys()]) this.release(cli);
  }

  held(cli: CliId): CliHoldReason | null {
    return this.holds.get(cli)?.reason ?? null;
  }

  /** How many starts are waiting for this CLI's hold to end. */
  waitingStarts(cli: CliId): number {
    return this.waiting.get(cli) ?? 0;
  }

  usage(cli: CliId): CliUsage {
    let replying = 0, idle = 0, reviews = 0, planSteps = 0;
    for (const use of this.uses) {
      if (use.cli !== cli) continue;
      if (use.kind === "review") reviews++;
      else if (use.kind === "plan-step") planSteps++;
      else if (use.busy()) replying++;
      else idle++;
    }
    return { replying, idle, reviews, planSteps };
  }

  /** Every use of the CLI, running or idle: zero means the Bridge has no process of it left. */
  open(cli: CliId): number {
    let count = 0;
    for (const use of this.uses) if (use.cli === cli) count++;
    return count;
  }

  /** Closes the CLI's idle chats through their own close path. Their processes end a moment later. */
  closeIdle(cli: CliId): number {
    let closed = 0;
    for (const use of [...this.uses]) {
      if (use.cli !== cli || use.kind !== "chat" || use.busy()) continue;
      try {
        if (use.closeIfIdle?.()) closed++;
      } catch {
        // A chat that will not close is still counted as open, and the update waits or says so.
      }
    }
    return closed;
  }

  /** The processes the Bridge started, alive or only just ended, with the Bridge itself: their children
   *  are its own too. */
  ownProcessRoots(now: number = Date.now()): Set<number> {
    const roots = new Set<number>([process.pid]);
    for (const [pid, endedAt] of this.started) {
      if (endedAt !== null && now - endedAt > OWN_PROCESS_GRACE_MS) this.started.delete(pid);
      else roots.add(pid);
    }
    return roots;
  }
}
