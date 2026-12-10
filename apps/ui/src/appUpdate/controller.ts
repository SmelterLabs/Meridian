import {
  applyAppUpdate,
  checkAppUpdate,
  getAppUpdateStatus,
  setAppUpdateChannel,
  type AppUpdateApplyResponse,
  type AppUpdateChannel,
  type AppUpdateStatus,
} from "../transport/appUpdate";

export interface AppUpdateViewState {
  readonly status: AppUpdateStatus | null;
  readonly loading: boolean;
  readonly checking: boolean;
  readonly switchingChannel: boolean;
  readonly applying: boolean;
  readonly dialogOpen: boolean;
  readonly error: string | null;
  readonly appliedMessage: string | null;
}

export interface AppUpdateClient {
  getStatus: () => Promise<AppUpdateStatus>;
  check: () => Promise<AppUpdateStatus>;
  setChannel: (channel: AppUpdateChannel) => Promise<AppUpdateStatus>;
  apply: () => Promise<AppUpdateApplyResponse>;
}

const defaultClient: AppUpdateClient = {
  getStatus: () => getAppUpdateStatus(),
  check: () => checkAppUpdate(),
  setChannel: (channel) => setAppUpdateChannel(channel),
  apply: () => applyAppUpdate(),
};

const INITIAL_STATE: AppUpdateViewState = {
  status: null,
  loading: false,
  checking: false,
  switchingChannel: false,
  applying: false,
  dialogOpen: false,
  error: null,
  appliedMessage: null,
};

function errorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return "App update request failed.";
}

export class AppUpdateController {
  private state: AppUpdateViewState = INITIAL_STATE;
  private readonly listeners = new Set<() => void>();
  private initialized = false;
  private pollTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly client: AppUpdateClient = defaultClient) {}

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
    for (const listener of this.listeners) listener();
  }

  startPolling(intervalMs = 30 * 60 * 1000): void {
    if (this.initialized) return;
    this.initialized = true;
    void this.loadInitial();
    if (intervalMs > 0 && typeof window !== "undefined") {
      this.pollTimer = setInterval(() => {
        void this.check(true);
      }, intervalMs);
    }
  }

  stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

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

  openDialog = (): void => {
    this.setState({ dialogOpen: true, error: null, appliedMessage: null });
  };

  closeDialog = (): void => {
    if (this.state.applying) return;
    this.setState({ dialogOpen: false });
  };

  async apply(): Promise<void> {
    if (this.state.applying) return;
    this.setState({ applying: true, error: null, appliedMessage: null });
    try {
      const res = await this.client.apply();
      const layerText = res.layers.length > 0
        ? `Rebuilding ${res.layers.join(", ")}. Reload or restart when the build finishes.`
        : "Meridian is now up to date.";
      this.setState({
        status: res.status,
        applying: false,
        dialogOpen: false,
        error: null,
        appliedMessage: layerText,
      });
    } catch (error) {
      this.setState({ applying: false, error: errorText(error) });
    }
  }
}

export const appUpdateController = new AppUpdateController();
