import { cancelCliUpdates, getCliUpdates, refreshCliUpdates, runCliUpdates, type CliId, type CliUpdatesSnapshot } from "../transport/cliUpdates";

/** How often an open panel reads again while an update waits for Meridian's own work to finish. */
export const WAITING_POLL_MS = 3000;
export const isWaiting = (data: CliUpdatesSnapshot | null | undefined): boolean =>
  Boolean(data?.rows.some((row) => row.state === "waiting"));

export interface CliUpdatesClient {
  get(signal: AbortSignal): Promise<CliUpdatesSnapshot>;
  refresh(signal: AbortSignal): Promise<CliUpdatesSnapshot>;
  run(ids: readonly CliId[] | undefined, signal: AbortSignal): Promise<CliUpdatesSnapshot>;
  cancel?(ids: readonly CliId[] | undefined, signal: AbortSignal): Promise<CliUpdatesSnapshot>;
}
const bridgeClient: CliUpdatesClient = {
  get: (signal) => getCliUpdates({ signal }),
  refresh: (signal) => refreshCliUpdates({ signal }),
  run: (ids, signal) => runCliUpdates({ signal }, ids),
  cancel: (ids, signal) => cancelCliUpdates({ signal }, ids),
};
export interface CliUpdatesViewState {
  readonly open: boolean;
  readonly pending: boolean;
  readonly mutationPending: boolean;
  readonly trusted: boolean;
  readonly data: CliUpdatesSnapshot | null;
  readonly error: string | null;
}

export class CliUpdatesController {
  private state: CliUpdatesViewState = { open: false, pending: false, mutationPending: false, trusted: false, data: null, error: null };
  private listeners = new Set<() => void>();
  private snapshotListeners = new Set<(snapshot: CliUpdatesSnapshot) => void>();
  private epoch = 0;
  private read: AbortController | null = null;
  private mutation: AbortController | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  constructor(private client: CliUpdatesClient = bridgeClient) {}
  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) this.close();
    };
  };
  onSnapshot = (listener: (snapshot: CliUpdatesSnapshot) => void) => {
    this.snapshotListeners.add(listener);
    return () => {
      this.snapshotListeners.delete(listener);
    };
  };
  private set(patch: Partial<CliUpdatesViewState>) {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }
  private stopRead() {
    ++this.epoch;
    this.read?.abort();
    this.read = null;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
  open = () => {
    if (this.state.open) return;
    this.set({ open: true });
    this.reconcile();
  };
  close = () => {
    this.stopRead();
    this.mutation?.abort();
    this.set({ open: false, pending: false, trusted: false });
  };
  private accept(data: CliUpdatesSnapshot) {
    this.set({ data, trusted: data.error === null, error: data.error, pending: false });
    for (const listener of this.snapshotListeners) listener(data);
    if (this.state.open && (data.running || isWaiting(data)) && !this.state.mutationPending) {
      // A quiet read: the rows stay as they are until the next reading arrives.
      this.timer = setTimeout(() => { this.timer = null; this.reconcile(true); }, data.running ? 1000 : WAITING_POLL_MS);
    }
  }
  /** `quiet` is `true` only for the controller's own follow-up reads; a click passes its event. */
  reconcile = (quiet?: unknown) => {
    if (!this.state.open) return;
    this.stopRead();
    const epoch = this.epoch;
    const controller = new AbortController();
    this.read = controller;
    // Following an update that waits must not grey the panel out every few seconds: Cancel stays pressable.
    if (quiet !== true || !isWaiting(this.state.data) || this.state.data?.running) this.set({ pending: true, trusted: false, error: null });
    void Promise.resolve().then(() => this.client.get(controller.signal)).then(
      (data) => {
        if (epoch !== this.epoch || !this.state.open) return;
        this.read = null;
        this.accept(data);
      },
      (failure: unknown) => {
        if (epoch !== this.epoch || !this.state.open) return;
        this.read = null;
        this.set({ pending: false, trusted: false, error: failure instanceof Error ? failure.message : String(failure) });
      },
    );
  };
  canRun = () => this.state.open && this.state.trusted && !this.state.pending && !this.state.mutationPending && !this.state.data?.running;
  refresh = () => {
    if (!this.state.open || this.state.pending || this.state.mutationPending || this.state.data?.running) return;
    this.mutate((signal) => this.client.refresh(signal));
  };
  run = (ids?: readonly CliId[]) => {
    if (!this.canRun()) return;
    const eligible = this.state.data?.rows.filter((row) => row.canUpdate).map((row) => row.id) ?? [];
    if (!eligible.length || (ids && (!ids.length || !ids.every((id) => eligible.includes(id))))) return;
    this.mutate((signal) => this.client.run(ids, signal));
  };
  /** Stops waiting for a CLI's armed update. Allowed whenever the panel is open and nothing else is being sent. */
  cancel = (ids?: readonly CliId[]) => {
    const cancel = this.client.cancel;
    if (!cancel || !this.state.open || this.state.mutationPending) return;
    this.mutate((signal) => cancel(ids, signal));
  };
  private mutate(request: (signal: AbortSignal) => Promise<CliUpdatesSnapshot>) {
    this.stopRead();
    const epoch = this.epoch;
    const controller = new AbortController();
    this.mutation = controller;
    this.set({ mutationPending: true, trusted: false, error: null });
    // Keep the POST promise across close/reopen, even when a client ignores abort.
    // Aborting the HTTP request on close cannot cancel server admission.
    // Reopening may read, but a second mutation stays locked until this one settles and is reconciled.
    void Promise.resolve().then(() => request(controller.signal)).then(
      (data) => {
        this.mutation = null;
        this.set({ mutationPending: false });
        if (!this.state.open) return;
        if (epoch !== this.epoch) this.reconcile();
        else this.accept(data);
      },
      (failure: unknown) => {
        this.mutation = null;
        this.set({ mutationPending: false, trusted: false });
        if (!this.state.open) return;
        if (epoch !== this.epoch) this.reconcile();
        else this.set({ error: `${failure instanceof Error ? failure.message : String(failure)} Update status may be uncertain; reconcile before retrying.` });
      },
    );
  }
}

export const cliUpdatesController = new CliUpdatesController();
