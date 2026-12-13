import type { DiagnosticsLastError, DiagnosticsResponse } from "./diagnostics.js";
import { defaultSpawnCli, type ChatSpawnFn } from "./project-chat/cli-drivers.js";
import { BRIDGE_NATIVE_ROUTES, isTermhostProxyPath } from "./routes-table.js";

/** Per Bridge lifetime. Keep only product-authored descriptions, never logs or request data. */
export class DiagnosticErrors {
  private readonly entries: DiagnosticsLastError[] = [];
  private readonly failedChecks = new Set<string>();

  snapshot(): DiagnosticsLastError[] {
    return this.entries.slice();
  }

  private record(kind: "Bridge" | "Runtime" | "CLI", message: string) {
    this.entries.unshift({ kind, message, at: new Date().toISOString() });
    if (this.entries.length > 10) this.entries.pop();
  }

  requestFailed(path: string, status: number) {
    const route = BRIDGE_NATIVE_ROUTES.find((spec) => spec.path === path)?.path;
    if (path === "/pty/start") {
      this.record("Runtime", `Terminal launch failed (HTTP ${status}).`);
    } else if (!route && isTermhostProxyPath(path)) {
      this.record("Runtime", `Runtime request failed (HTTP ${status}).`);
    } else {
      this.record("Bridge", `${route ?? "Request"} failed (HTTP ${status}).`);
    }
  }

  /** Repeated refreshes of one outage should not displace earlier failures. */
  checkRuntime(health: DiagnosticsResponse["health"], listUnavailable: boolean) {
    const check = (failed: boolean, message: string) => {
      if (!failed) {
        this.failedChecks.delete(message);
        return;
      }
      if (!this.failedChecks.has(message)) this.record("Runtime", message);
      this.failedChecks.add(message);
    };
    check(health.runtimeHttp.state === "unreachable", "The Runtime did not respond.");
    check(health.runtimeHttp.state === "mismatch", "A different service answered on the Runtime port.");
    check(health.runtimeWs.state === "unreachable", "The terminal connection port did not respond.");
    check(health.runtimeHttp.state === "ok" && listUnavailable, "Could not read open terminals.");
  }

  /** Covers both thrown spawn failures and Node's asynchronous pre-spawn error event. */
  watchLaunches(spawn: ChatSpawnFn = defaultSpawnCli): ChatSpawnFn {
    return (request) => {
      const failed = (error: NodeJS.ErrnoException) => {
        const reason = error?.code === "ENOENT" ? "Check the installation and working folder."
          : error?.code === "EACCES" || error?.code === "EPERM" ? "Access was denied." : "";
        this.record("CLI", `Could not start ${request.provider}. ${reason}`.trim());
      };
      try {
        const child = spawn(request);
        child.once("error", failed);
        child.once("spawn", () => child.off("error", failed));
        return child;
      } catch (error) {
        failed(error as NodeJS.ErrnoException);
        throw error;
      }
    };
  }
}
