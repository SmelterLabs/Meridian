import {
  applyAppUpdate,
  checkAppUpdate,
  getAppUpdateStatus,
  setAppUpdateChannel,
  switchBackAppUpdate,
  type AppUpdateApplyResponse,
  type AppUpdateChannel,
  type AppUpdateStatus,
} from "../transport/appUpdate";
import { isDocumentVisible, onPageResume } from "../visibility";
import { syncTabTitle } from "./runningVersion";

export interface AppUpdateViewState {
  readonly status: AppUpdateStatus | null;
  readonly loading: boolean;
  readonly checking: boolean;
  readonly switchingChannel: boolean;
  readonly applying: boolean;
  readonly dialogOpen: boolean;
  /** The separate confirmation for going back to the latest release. */
  readonly switchBackOpen: boolean;
  readonly error: string | null;
  readonly appliedMessage: string | null;
}

export interface AppUpdateClient {
  getStatus: () => Promise<AppUpdateStatus>;
  check: () => Promise<AppUpdateStatus>;
  setChannel: (channel: AppUpdateChannel) => Promise<AppUpdateStatus>;
  apply: () => Promise<AppUpdateApplyResponse>;
  switchBack: (tag: string) => Promise<AppUpdateApplyResponse>;
}

const defaultClient: AppUpdateClient = {
  getStatus: () => getAppUpdateStatus(),
  check: () => checkAppUpdate(),
  setChannel: (channel) => setAppUpdateChannel(channel),
  apply: () => applyAppUpdate(),
  switchBack: (tag) => switchBackAppUpdate(tag),
};

const INITIAL_STATE: AppUpdateViewState = {
  status: null,
  loading: false,
  checking: false,
  switchingChannel: false,
  applying: false,
  dialogOpen: false,
  switchBackOpen: false,
  error: null,
  appliedMessage: null,
};

/** How often an open page asks the Bridge to check again. */
export const APP_UPDATE_POLL_MS = 5 * 60 * 1000;
/** Coming back to the page (visible again, or focused) checks at once, but not within this long of the last check. */
export const APP_UPDATE_RETURN_CHECK_MS = 60 * 1000;

function errorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return "App update request failed.";
}

export class AppUpdateController {
  private state: AppUpdateViewState = INITIAL_STATE;
  private readonly listeners = new Set<() => void>();
  private initialized = false;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private lastCheckAt = Number.NEGATIVE_INFINITY;
  private stopListening: (() => void) | null = null;

  constructor(
    private readonly client: AppUpdateClient = defaultClient,
    /** Told of every status that arrives; the app's own controller keeps the tab title in step. */
    private readonly onStatus?: (status: AppUpdateStatus) => void,
  ) {}

  getSnapshot = (): AppUpdateViewState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    if (typeof window !== "undefined") {
      this.startPolling();
    }
    return () => {
      this.listeners.delete(listener);
    };
  };

  private setState(patch: Partial<AppUpdateViewState>): void {
    this.state = { ...this.state, ...patch };
    if (patch.status) this.onStatus?.(patch.status);
    for (const listener of this.listeners) listener();
  }

  startPolling(intervalMs = APP_UPDATE_POLL_MS): void {
    if (this.initialized) return;
    this.initialized = true;
    void this.loadInitial();
    if (typeof window === "undefined") return;
    if (intervalMs > 0) {
      this.pollTimer = setInterval(() => {
        void this.check(true);
      }, intervalMs);
    }
    const offResume = onPageResume(this.onPageReturn);
    window.addEventListener("focus", this.onPageReturn);
    this.stopListening = () => {
      offResume();
      window.removeEventListener("focus", this.onPageReturn);
    };
  }

  stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.stopListening?.();
    this.stopListening = null;
  }

  /** The page is in front again: an update merged meanwhile should show now, not at the next poll. */
  private readonly onPageReturn = (): void => {
    if (!isDocumentVisible()) return;
    if (Date.now() - this.lastCheckAt < APP_UPDATE_RETURN_CHECK_MS) return;
    void this.check(true);
  };

  async loadInitial(): Promise<void> {
    if (this.state.loading) return;
    this.setState({ loading: true });
    try {
      const status = await this.client.getStatus();
      this.setState({ status, loading: false, error: null });
      if (!status.checkedAt) {
        void this.check(true);
      }
    } catch {
      this.setState({ loading: false });
    }
  }

  async check(silent = false): Promise<void> {
    if (this.state.checking || this.state.applying) return;
    this.lastCheckAt = Date.now();
    this.setState({ checking: true, ...(silent ? {} : { error: null, appliedMessage: null }) });
    try {
      const status = await this.client.check();
      this.setState({ status, checking: false, error: status.lastError });
    } catch (error) {
      this.setState({ checking: false, ...(silent ? {} : { error: errorText(error) }) });
    }
  }

  async setChannel(channel: AppUpdateChannel): Promise<void> {
    if (this.state.switchingChannel || this.state.applying) return;
    this.setState({ switchingChannel: true, error: null, appliedMessage: null });
    try {
      const status = await this.client.setChannel(channel);
      this.setState({ status, switchingChannel: false, error: status.lastError });
    } catch (error) {
      this.setState({ switchingChannel: false, error: errorText(error) });
    }
  }

  /** Opens the pre-update dialog and refreshes against the remote, so it shows what is there now. */
  openDialog = (): void => {
    this.setState({ dialogOpen: true, switchBackOpen: false, error: null, appliedMessage: null });
    void this.check(true);
  };

  openSwitchBack = (): void => {
    this.setState({ switchBackOpen: true, dialogOpen: false, error: null, appliedMessage: null });
    void this.check(true);
  };

  closeDialog = (): void => {
    if (this.state.applying) return;
    this.setState({ dialogOpen: false, switchBackOpen: false });
  };

  apply(): Promise<void> {
    return this.move(() => this.client.apply(), "Meridian is now up to date.");
  }

  /** Goes back to the release the open confirmation names; a no-op when there is none. */
  switchBack(): Promise<void> {
    const tag = this.state.status?.switchBack?.tag;
    if (!tag) return Promise.resolve();
    return this.move(() => this.client.switchBack(tag), `Meridian is now on ${tag}.`);
  }

  private async move(request: () => Promise<AppUpdateApplyResponse>, doneText: string): Promise<void> {
    if (this.state.applying) return;
    this.setState({ applying: true, error: null, appliedMessage: null });
    try {
      const res = await request();
      const layerText = res.layers.length > 0
        ? `Rebuilding ${res.layers.join(", ")}. Reload or restart when the build finishes.`
        : doneText;
      this.setState({
        status: res.status,
        applying: false,
        dialogOpen: false,
        switchBackOpen: false,
        error: null,
        appliedMessage: layerText,
      });
    } catch (error) {
      this.setState({ applying: false, error: errorText(error) });
    }
  }
}

export const appUpdateController = new AppUpdateController(defaultClient, syncTabTitle);
