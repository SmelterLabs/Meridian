import { readBodyBuffer, sendJson } from "../http-util.js";
import type { SeatOpenDeps } from "../seat-open.js";
import { createSeatRestoreRuntime, SeatRestore, type SeatRestoreRuntime } from "../seat-restore.js";
import { normSeatFolder } from "../../../../shared/seat-launch.js";
import type { FeatureContext, FeatureHandler } from "./context.js";

const POLL_MS = 3_000;

type RestoreContext = Pick<FeatureContext, "termhostOrigin" | "token" | "log" | "requireAuth" | "isClosing"> & {
  readonly config: Pick<FeatureContext["config"], "appDataDir">;
};

export function createSeatRestoreFeature(
  { config, termhostOrigin, token, log, requireAuth, isClosing }: RestoreContext,
  seatOpen: SeatOpenDeps,
  runtime: SeatRestoreRuntime = createSeatRestoreRuntime(termhostOrigin, token),
) {
  const reserved = new Set<string>();
  const restore = new SeatRestore({
    stateDir: config.appDataDir,
    runtime: {
      readyIdentity: () => isClosing() ? Promise.resolve(null) : runtime.readyIdentity(),
      readManifest: () => runtime.readManifest(),
    },
    seatOpen,
    async reserveSeat({ folder }) {
      const key = normSeatFolder(folder);
      if (reserved.has(key)) return null;
      reserved.add(key);
      return () => { reserved.delete(key); };
    },
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let stopped = false;
  let warned = false;

  function poll(): void {
    if (stopped || isClosing()) return;
    running = restore.tick().then(() => { warned = false; }, () => {
      if (!warned) log("[bridge] seat restore could not read or update its state.");
      warned = true;
    }).finally(() => {
      running = undefined;
      if (!stopped && !isClosing()) {
        timer = setTimeout(poll, POLL_MS);
        timer.unref();
      }
    });
  }

  const handle: FeatureHandler = async (req, res, { method, path }) => {
    if (path !== "/seats/restore" && path !== "/seats/restore/settings") return false;
    if (!requireAuth(req, res)) return true;
    const allowed = path === "/seats/restore" ? "GET" : "PUT";
    if (method !== allowed) {
      res.setHeader("Allow", allowed);
      sendJson(res, 405, { error: "Method not allowed." });
      return true;
    }
    try {
      if (method === "GET") {
        sendJson(res, 200, { ...await restore.status() });
        return true;
      }
      const body = await readBodyBuffer(req, 1024);
      if (!Buffer.isBuffer(body)) {
        sendJson(res, body.status, { error: body.message });
        return true;
      }
      let enabled: unknown;
      try {
        const parsed = JSON.parse(body.toString("utf8"));
        if (Object.keys(parsed).length === 1) enabled = parsed.enabled;
      } catch { /* Report the documented body shape below. */ }
      if (typeof enabled !== "boolean") {
        sendJson(res, 400, { error: "Expected an enabled boolean." });
        return true;
      }
      sendJson(res, 200, { ...await restore.setEnabled(enabled) });
    } catch {
      sendJson(res, 503, { error: "Seat restore state is unavailable." });
    }
    return true;
  };

  return {
    handle,
    start() {
      if (running || timer || stopped) return;
      poll();
    },
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await running;
    },
  };
}
