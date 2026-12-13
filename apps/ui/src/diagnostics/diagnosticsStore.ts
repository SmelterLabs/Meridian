import { getDiagnostics, type DiagnosticsResponse } from "../transport/diagnostics";
import { readBuildInfo } from "../buildTag";

/**
 * Diagnostics store (moved out of Titlebar.tsx with the view it feeds).
 *
 * A read-only support snapshot. It fetches only when the Diagnostics section
 * is shown and on Refresh — never on a timer. Two reads per fetch: the plain
 * GET /diagnostics for the view, and `?export=1` for the sanitized copy, so
 * the clipboard only ever receives the Bridge's metadata-only export.
 */
export interface DiagnosticsLoader {
  load(signal: AbortSignal): Promise<DiagnosticsResponse>;
  loadExport(signal: AbortSignal): Promise<DiagnosticsResponse>;
}

const bridgeDiagnosticsLoader: DiagnosticsLoader = {
  async load(signal) {
    const report = await getDiagnostics({ signal });
    // Only this tab knows which bundle it loaded. Never send its identity back to the Bridge.
    const local = readBuildInfo();
    const version = local.version.replace(/^v/, "") || null;
    const sha = local.sha.replace(/-dirty$/, "") || null;
    const date = local.date || null;
    const ui = { version, sha, date, dirty: local.sha.endsWith("-dirty") ? true : null, source: sha && version && date ? "stamped" : "unstamped" } as const;
    return { ...report, build: { ...report.build, ui } };
  },
  loadExport: (signal) => getDiagnostics({ signal, sanitized: true }),
};

export interface DiagnosticsPanelState {
  readonly loading: boolean;
  readonly data: DiagnosticsResponse | null;
  readonly exported: DiagnosticsResponse | null;
  readonly error: string | null;
  readonly stale: boolean;
  readonly copy: { readonly state: "idle" | "copied" | "failed"; readonly message: string | null };
}

const IDLE_DIAGNOSTICS: DiagnosticsPanelState = {
  loading: false,
  data: null,
  exported: null,
  error: null,
  stale: false,
  copy: { state: "idle", message: null },
};

let diagnosticsState = IDLE_DIAGNOSTICS;
let diagnosticsLoader = bridgeDiagnosticsLoader;
let diagnosticsInFlight: AbortController | null = null;
const diagnosticsListeners = new Set<() => void>();

function setDiagnostics(patch: Partial<DiagnosticsPanelState>): void {
  diagnosticsState = { ...diagnosticsState, ...patch };
  for (const listener of diagnosticsListeners) listener();
}

export function subscribeDiagnostics(listener: () => void): () => void {
  diagnosticsListeners.add(listener);
  return () => {
    diagnosticsListeners.delete(listener);
  };
}

export function getDiagnosticsState(): DiagnosticsPanelState {
  return diagnosticsState;
}

function errorText(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure);
}

export function refreshDiagnostics(): void {
  diagnosticsInFlight?.abort();
  const controller = new AbortController();
  diagnosticsInFlight = controller;
  setDiagnostics({ loading: true, exported: null, stale: diagnosticsState.data !== null, copy: { state: "idle", message: null } });
  void Promise.allSettled([diagnosticsLoader.load(controller.signal), diagnosticsLoader.loadExport(controller.signal)]).then(
    ([view, exported]) => {
      if (controller.signal.aborted) return;
      setDiagnostics({
        loading: false,
        data: view.status === "fulfilled" ? view.value : diagnosticsState.data,
        stale: view.status === "rejected" && diagnosticsState.data !== null,
        error: view.status === "rejected" ? errorText(view.reason) : null,
        // A failed export read never leaves an older export to copy.
        exported: exported.status === "fulfilled" ? exported.value : null,
      });
    },
  );
}

/** The section was shown: fetch now (and only now). */
export function showDiagnostics(): void {
  refreshDiagnostics();
}

/** The section was hidden: stop any read and clear transient copy state. */
export function hideDiagnostics(): void {
  diagnosticsInFlight?.abort();
  diagnosticsInFlight = null;
  setDiagnostics({ loading: false, copy: { state: "idle", message: null } });
}

export async function copyDiagnosticsExport(exported: DiagnosticsResponse): Promise<void> {
  try {
    const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    if (!clipboard?.writeText) throw new Error("the clipboard is unavailable here.");
    await clipboard.writeText(JSON.stringify(exported, null, 2));
    setDiagnostics({ copy: { state: "copied", message: "Copied the sanitized export to the clipboard." } });
  } catch (failure) {
    setDiagnostics({ copy: { state: "failed", message: `Copy failed: ${errorText(failure)}` } });
  }
}

/** Test seam: idle panel, cleared cache, and an optional injected loader. */
export const diagnosticsPanelForTests = {
  reset(loader: DiagnosticsLoader = bridgeDiagnosticsLoader): void {
    diagnosticsInFlight?.abort();
    diagnosticsInFlight = null;
    diagnosticsLoader = loader;
    diagnosticsState = IDLE_DIAGNOSTICS;
    for (const listener of diagnosticsListeners) listener();
  },
};
