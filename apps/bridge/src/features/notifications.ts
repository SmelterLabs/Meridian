import { isListedProject } from "../../../../shared/listed-project.js";
import type { ProjectChatSessionSummary } from "../../../../shared/contracts/project-chat.js";
import { readBodyBuffer, sendJson } from "../http-util.js";
import { makePushKeys, sendPush } from "../notifications/push.js";
import { NotificationService } from "../notifications/service.js";
import { NotificationError, NotificationStore } from "../notifications/store.js";
import { defaultProjectRegistryPath, readProjectRegistryRows } from "../project-registry.js";
import { allowedMethodsFor } from "../routes-table.js";
import type { FeatureContext, FeatureHandler } from "./context.js";

const BODY_LIMIT = 8192;
const word = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 64;

/** `/notifications`: the devices that are told when a task needs the person, and what each page on a screen says. */
export function createNotificationsFeature(
  { options, config, requireAuth, log }: FeatureContext,
  listTasks: (project: string) => Promise<readonly ProjectChatSessionSummary[]>,
) {
  const registryPath = options.registryPath ?? defaultProjectRegistryPath();
  const service = new NotificationService({
    store: new NotificationStore(config.appDataDir, makePushKeys),
    send: options.sendPush ?? sendPush,
    listProjects: async () => (await readProjectRegistryRows(registryPath)).flatMap((row) =>
      typeof row.key === "string" && row.key && isListedProject(row) ? [{ key: row.key, name: typeof row.name === "string" && row.name ? row.name : row.key }] : []),
    listTasks,
    log,
    timing: options.notificationTiming,
  });

  const handle: FeatureHandler = async (req, res, { method, path }) => {
    if (!requireAuth(req, res)) return true;
    const allowed = allowedMethodsFor(path);
    if (method !== allowed) {
      req.resume();
      res.setHeader("Allow", allowed);
      sendJson(res, 405, { error: "Method not allowed." });
      return true;
    }
    try {
      if (method === "GET") {
        sendJson(res, 200, { ...await service.state() });
        return true;
      }
      const raw = await readBodyBuffer(req, Math.min(config.maxBodyBytes, BODY_LIMIT));
      if (!Buffer.isBuffer(raw)) throw new NotificationError(raw.status, raw.message);
      let body: Record<string, unknown> | null = null;
      try { body = JSON.parse(raw.toString("utf8")) as Record<string, unknown> | null; } catch { /* refused below */ }
      if (!body || typeof body !== "object") throw new NotificationError(400, "Invalid JSON body.");
      if (path === "/notifications/devices") {
        const id = await service.add(body);
        sendJson(res, 200, { ...await service.state(), id });
        return true;
      }
      if (!word(body.id)) throw new NotificationError(400, "Name the device.");
      if (path === "/notifications/devices/remove") {
        await service.remove(body.id);
        sendJson(res, 200, { ...await service.state() });
      } else if (path === "/notifications/test") {
        await service.test(body.id);
        sendJson(res, 200, { ok: true });
      } else {
        if (!word(body.page) || typeof body.visible !== "boolean") throw new NotificationError(400, "Say which page, and whether it is on the screen.");
        // A device that is not in the list was removed, here or from another one: its page then turns itself off.
        const known = await service.knows(body.id);
        if (known) service.presence.says(body.id, body.page, body.visible);
        sendJson(res, 200, { known });
      }
    } catch (error) {
      if (error instanceof NotificationError) sendJson(res, error.status, { error: error.message });
      else {
        log(`[notifications] ${path} failed: ${error instanceof Error ? error.message : String(error)}`);
        sendJson(res, 503, { error: "The notification settings could not be read or saved. Try again in a moment." });
      }
    }
    return true;
  };
  return { handle, service };
}
