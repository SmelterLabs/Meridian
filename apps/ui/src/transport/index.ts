import { HttpTransport } from "./http";
import { type Transport, TransportUnavailableError } from "./types";

export { HttpTransport } from "./http";
export { bootstrapDaemonToken, requestBridge } from "./http";
export { type Transport, TransportUnavailableError } from "./types";

/** Meridian is browser-served (the Bridge owns the origin), so the transport
 * environment is always "browser". The Tauri IPC transport lived in Atlas and
 * was deleted in the extraction — the "tauri" arm of this union is kept only
 * so environment-parameterized helpers (zoomPolicy) keep compiling. */
export type TransportEnvironment = "tauri" | "browser";

export class NullTransport implements Transport {
  call<T = unknown>(
    name: string,
    _args?: Record<string, unknown>,
  ): Promise<T> {
    return Promise.reject(new TransportUnavailableError(name));
  }

  async subscribe(
    _topic: string,
    _cb: (payload: unknown) => void,
  ): Promise<() => void> {
    return () => {};
  }

  assetUrl(path: string): string {
    return path;
  }
}

export function detectEnvironment(): TransportEnvironment {
  return "browser";
}

/** No secondary OS windows in the browser — popouts are window.open tabs, so
 * enumeration is always empty. The structural type keeps callers compiling
 * without the Tauri WebviewWindow. */
export type WebviewWindowLite = { label: string; setFocus: () => unknown };
export function safeGetAllWebviewWindows(): Promise<WebviewWindowLite[]> {
  return Promise.resolve([]);
}

let singleton: Transport | undefined;

export function getTransport(): Transport {
  if (singleton) return singleton;
  // Browser: talk to the Bridge over HTTP + one muxed WS. NullTransport is the
  // final fallback only if HttpTransport can't even bootstrap (no fetch).
  try {
    singleton = new HttpTransport();
  } catch {
    singleton = new NullTransport();
  }
  return singleton;
}
