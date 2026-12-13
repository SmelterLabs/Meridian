import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { TaskVisualProofSkipReason, TaskVisualProofStatus } from "../../../../shared/contracts/visual-proof.js";
import { readBodyBuffer, sendJson } from "../http-util.js";
import { defaultProjectRegistryPath, projectPreviewCommand, readProjectRegistryRows, type ProjectRegistryRow } from "../project-registry.js";
import { MAIN_SESSION, ProjectChatError, type ProjectChat } from "../project-chat.js";
import { fields, limitedString } from "../project-chat/acp.js";
import { resolvePreviewCommand, type PreviewRunner } from "../project-chat/preview.js";
import { shouldAutoCaptureUi, type TaskReviewRunner } from "../project-chat/review.js";
import { VisualProofRunner } from "../project-chat/visual-proof.js";
import { allowedMethodsFor } from "../routes-table.js";
import type { FeatureContext, FeatureHandler } from "./context.js";

/**
 * `/project-chat/visual-proof*`: screenshots of a task's UI work, taken by the
 * project's own `review:ui` script.
 *
 * A capture starts by itself when a task's turn ends on a new commit, the
 * project has the script and the task's changes touch UI files; nothing else
 * is needed, and no setting takes part. It gates nothing: a failed capture
 * leaves every button as it was.
 */
export function createVisualProofFeature(
  { config, options, requireAuth, isClosing, log }: FeatureContext,
  chat: ProjectChat,
  review: { readonly runner: Pick<TaskReviewRunner, "visualProofInputs"> },
  preview: {
    readonly runner: PreviewRunner;
    readonly previewKey: (projectKey: string, sessionId: string) => string;
    readonly onTaskStop: (hook: (projectKey: string, sessionId: string) => Promise<void>) => void;
  },
) {
  const runner = new VisualProofRunner(config.appDataDir, { log, ...options.visualProofDeps, preview: preview.runner });
  const registryPath = options.registryPath ?? defaultProjectRegistryPath();
  // A task's capture and the preview a person starts for it share one key, so a capture uses a
  // preview that is already up instead of starting a second server in the same copy.
  const taskKey = preview.previewKey;

  async function projectRow(projectKey: string): Promise<ProjectRegistryRow> {
    const rows = await readProjectRegistryRows(registryPath).catch(() => {
      throw new ProjectChatError(503, "Project registry is unavailable.");
    });
    const matches = rows.filter((row) => row.key === projectKey);
    const folder = matches[0]?.folder;
    if (matches.length !== 1 || typeof folder !== "string" || !isAbsolute(folder) || folder.includes("\0")) {
      throw new ProjectChatError(400, "Unknown project registry key.");
    }
    return matches[0]!;
  }

  async function read(projectKey: string, sessionId: string) {
    const inputs = await review.runner.visualProofInputs(projectKey, sessionId);
    if (!inputs) throw new ProjectChatError(404, "No such task.");
    const eligible = shouldAutoCaptureUi(inputs) && inputs.headSha !== null && inputs.commitCount > 0;
    const skipReason: TaskVisualProofSkipReason | null = eligible
      ? null
      : inputs.headSha === null || inputs.commitCount <= 0
        ? "no-commits"
        : !inputs.harnessCommand ? "no-script" : "no-ui-files";
    return { inputs, eligible, skipReason };
  }

  function status(key: string, state: Awaited<ReturnType<typeof read>>): TaskVisualProofStatus {
    const stored = runner.read(key);
    return {
      eligible: state.eligible,
      skipReason: state.skipReason,
      capturing: runner.isCapturing(key),
      capture: stored
        ? { ...stored, stale: state.inputs.headSha !== null && state.inputs.headSha !== stored.commitSha }
        : null,
    };
  }

  /** Queues a capture of the task's current commit. `force` captures a commit that already has one. */
  async function capture(projectKey: string, sessionId: string, force: boolean): Promise<TaskVisualProofStatus> {
    const row = await projectRow(projectKey);
    const state = await read(projectKey, sessionId);
    const key = taskKey(projectKey, sessionId);
    const { inputs } = state;
    if (!state.eligible || !inputs.headSha || !inputs.harnessCommand) {
      if (force) {
        throw new ProjectChatError(409, state.skipReason === "no-script"
          ? "This project has no review:ui script to take screenshots with."
          : state.skipReason === "no-ui-files"
            ? "This task's changes touch no UI files."
            : "This task has no committed work to capture.");
      }
      return status(key, state);
    }
    if (!existsSync(inputs.folder)) {
      if (force) throw new ProjectChatError(409, "The task's copy cannot be reached right now.");
      return status(key, state);
    }
    // Once per commit: neither a commit already captured nor one being captured is queued again, so a
    // turn that ends without a new commit while its capture still runs does not start a second one.
    if (!force && (runner.read(key)?.commitSha === inputs.headSha || runner.isCapturingCommit(key, inputs.headSha))) {
      return status(key, state);
    }
    // The reads above took a moment. A task that began closing or merging meanwhile has already had
    // its capture cancelled, and one queued now would run in a copy that is being removed. Checked and
    // queued without a pause between, so a close that starts after this still finds it to cancel.
    try {
      chat.taskPreviewFolder(projectKey, sessionId);
    } catch (error) {
      if (force) throw error;
      return status(key, state);
    }
    runner.request(key, {
      folder: inputs.folder,
      commitSha: inputs.headSha,
      harnessCommand: inputs.harnessCommand,
      preview: resolvePreviewCommand(projectPreviewCommand(row), inputs.folder),
    });
    return status(key, state);
  }

  chat.setTaskTurnSettledHandler((projectKey, sessionId) => {
    if (isClosing()) return;
    void capture(projectKey, sessionId, false).catch((error: unknown) => {
      log(`[visual-proof] no capture after the turn: ${error instanceof Error ? error.message : String(error)}`);
    });
  });
  // A harness running in the copy would hold it open, like a preview server does.
  preview.onTaskStop((projectKey, sessionId) => runner.cancel(taskKey(projectKey, sessionId)));
  chat.setTaskClosedProofCleanup((projectKey, sessionId) => {
    void runner.remove(taskKey(projectKey, sessionId));
  });

  const handle: FeatureHandler = async (req, res, { path, method, url }) => {
    if (!requireAuth(req, res)) return true;
    const allowed = allowedMethodsFor(path);
    if (method !== allowed) {
      res.setHeader("Allow", allowed);
      sendJson(res, 405, { error: "Method not allowed." });
      return true;
    }

    try {
      let body: Record<string, unknown> | undefined;
      if (method === "POST") {
        const raw = await readBodyBuffer(req, Math.min(config.maxBodyBytes, 8192));
        if (!Buffer.isBuffer(raw)) throw new ProjectChatError(raw.status, raw.message);
        try { body = fields(JSON.parse(raw.toString("utf8"))); } catch {
          throw new ProjectChatError(400, "Invalid JSON body.");
        }
        if (!body) throw new ProjectChatError(400, "Expected a JSON object.");
      }
      const projectKey = body ? body.project : url.searchParams.get("project");
      const sessionId = body ? body.session : url.searchParams.get("session");
      if (!limitedString(projectKey, 256)) throw new ProjectChatError(400, "A project registry key is required.");
      if (!limitedString(sessionId, 64) || sessionId === MAIN_SESSION) {
        throw new ProjectChatError(400, "A valid task session id is required.");
      }
      if (isClosing() || res.destroyed) throw new ProjectChatError(503, "Visual proof is unavailable.");
      const key = taskKey(projectKey, sessionId);

      if (path === "/project-chat/visual-proof") {
        await projectRow(projectKey);
        sendJson(res, 200, { ok: true, ...status(key, await read(projectKey, sessionId)) });
        return true;
      }
      if (path === "/project-chat/visual-proof/capture") {
        sendJson(res, 200, { ok: true, ...await capture(projectKey, sessionId, true) });
        return true;
      }
      if (path === "/project-chat/visual-proof/image") {
        await projectRow(projectKey);
        const name = url.searchParams.get("name");
        const file = typeof name === "string" ? runner.imagePath(key, name) : null;
        if (!file) throw new ProjectChatError(404, "No such screenshot.");
        const data = await readFile(file).catch(() => {
          throw new ProjectChatError(404, "No such screenshot.");
        });
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Content-Length": data.length,
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
        });
        res.end(data);
        return true;
      }
      throw new ProjectChatError(404, "Not found.");
    } catch (error) {
      if (error instanceof ProjectChatError) {
        sendJson(res, error.status, { ...error.detail, error: error.message });
      } else {
        log(`[visual-proof] request failed: ${error instanceof Error ? error.message : String(error)}`);
        sendJson(res, 500, { error: "Visual proof request failed." });
      }
    }
    return true;
  };

  return { handle, runner, stop: () => runner.dispose() };
}
