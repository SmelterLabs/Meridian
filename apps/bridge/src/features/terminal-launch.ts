import { type IncomingMessage, type ServerResponse } from "node:http";
import { readBodyBuffer, sendJson } from "../http-util.js";
import { ensureOpencodeTerminalConfig, type OpencodeTerminalConfigDeps } from "../opencode-terminal-config.js";
import { injectAccountIntoPtyStart, PtyAccountResolutionError } from "../pty-start.js";
import { createPtyWriteOrder, readWriteOrder } from "../pty-write-order.js";
import { createTermhostProxy, TERMHOST_PROXY_MAX_BODY_BYTES } from "../termhost-proxy.js";
import { CliUpdatesManager } from "../cli-updates.js";
import type { FeatureContext } from "./context.js";

const MAX_PTY_START_BODY_BYTES = 256 * 1024;

export function createTerminalLaunch(
  { options, log }: FeatureContext,
  cliUpdatesManager: CliUpdatesManager,
  termhostProxy: ReturnType<typeof createTermhostProxy>,
  /** The OpenCode providers of the local servers running now; an OpenCode terminal is started knowing them. */
  localProviders?: OpencodeTerminalConfigDeps["localProviders"],
) {
  async function handlePtyStart(req: IncomingMessage, res: ServerResponse, pathWithSearch: string): Promise<void> {
    if (cliUpdatesManager.holdsStarts()) {
      sendJson(res, 503, { error: "CLI update is in progress.", code: "cli_update_in_progress" });
      return;
    }
    cliUpdatesManager.incrementInFlightStarts();
    let definitive = false;
    try {
      const body = await readBodyBuffer(req, MAX_PTY_START_BODY_BYTES);
      if (!Buffer.isBuffer(body)) {
        sendJson(res, body.status, { error: body.message });
        definitive = true;
        return;
      }
      let forwarded: Buffer;
      try {
        forwarded = await injectAccountIntoPtyStart(body, {
          loadProfiles: () => options.profilesStore.tryLoad(),
          bindings: options.accountBindings,
          log,
          ...(options.toolSettings ? { toolSettings: () => options.toolSettings!.get() } : {}),
        });
      } catch (error) {
        if (error instanceof PtyAccountResolutionError) {
          sendJson(res, error.status, { error: error.message, code: error.code });
          definitive = true;
          return;
        }
        throw error;
      }
      await ensureOpencodeTerminalConfig(forwarded, {
        log, ...(localProviders ? { localProviders } : {}),
        ...(options.toolSettings ? { autoApproves: () => options.toolSettings!.autoApproves("opencode") } : {}),
      });
      await termhostProxy(req, res, pathWithSearch, forwarded);
      if (res.statusCode >= 200 && res.statusCode < 500) {
        definitive = true;
      }
    } finally {
      cliUpdatesManager.decrementInFlightStarts();
      if (!definitive) {
        cliUpdatesManager.markUncertainStart();
      }
    }
  }

  async function handleOpencodeModels(req: IncomingMessage, res: ServerResponse, pathWithSearch: string): Promise<void> {
    if (cliUpdatesManager.holdsStarts()) {
      sendJson(res, 503, { error: "CLI update is in progress.", code: "cli_update_in_progress" });
      return;
    }
    cliUpdatesManager.incrementInFlightStarts();
    try {
      await termhostProxy(req, res, pathWithSearch);
    } finally {
      cliUpdatesManager.decrementInFlightStarts();
    }
  }

  const writeOrder = createPtyWriteOrder();

  /** A terminal's writes reach the Runtime in the order the page numbered them (`pty-write-order.ts`). */
  async function handlePtyWrite(req: IncomingMessage, res: ServerResponse, pathWithSearch: string): Promise<void> {
    const body = await readBodyBuffer(req, TERMHOST_PROXY_MAX_BODY_BYTES);
    if (!Buffer.isBuffer(body)) {
      sendJson(res, body.status, { error: body.message });
      return;
    }
    const outcome = await writeOrder.run(readWriteOrder(body), async () => {
      await termhostProxy(req, res, pathWithSearch, body);
      return res.statusCode >= 200 && res.statusCode < 300;
    });
    // The Runtime took this write the first time it arrived; the page gets the answer it missed.
    if (outcome === "repeat") sendJson(res, 200, { ok: true });
  }

  return {
    async handleRuntime(req: IncomingMessage, res: ServerResponse, method: string, path: string, pathWithSearch: string) {
      if (method === "POST" && path === "/pty/start") {
        await handlePtyStart(req, res, pathWithSearch);
        return true;
      }
      if (method === "POST" && path === "/pty/write") {
        await handlePtyWrite(req, res, pathWithSearch);
        return true;
      }
      if (path === "/opencode/models") {
        if (method !== "POST") {
          res.setHeader("Allow", "POST");
          sendJson(res, 405, { error: "Method not allowed" });
          return true;
        }
        await handleOpencodeModels(req, res, pathWithSearch);
        return true;
      }
      return false;
    },
  };
}
