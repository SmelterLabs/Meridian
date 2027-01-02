import { isAbsolute, join, relative, sep } from "node:path";
import { capacityStatus, remoteStatus, setCapacity } from "../../../../shared/test-capacity.mjs";
import type { AccountPolicyDocument } from "../account-types.js";
import { readBodyBuffer, sendJson, sendRevalidatedJson } from "../http-util.js";
import { defaultProjectRegistryPath, readProjectRegistryRows } from "../project-registry.js";
import { readProjectSettings } from "../project-settings.js";
import { MAIN_SESSION, ProjectChat, ProjectChatError, parseChatAttachments, type ProjectChatDeps } from "../project-chat.js";
import { validPrerequisites } from "../project-chat/draft-dependencies.js";
import { fields, limitedString } from "../project-chat/acp.js";
import { PROJECT_CONTEXT_MAX_BYTES } from "../project-chat/context-brief.js";
import { MAX_PLAN_STEPS, MIN_PLAN_STEPS, parsePlanStepsInput } from "../project-chat/plan-run.js";
import { RequestRate } from "../request-rate.js";
import { allowedMethodsFor } from "../routes-table.js";
import { prepareTask } from "../sessions/prepare-task.js";
import type { FeatureContext, FeatureHandler } from "./context.js";

const SEND_LIMIT = 8 * 1024 * 1024;
const STAMP = /^[0-9a-f]{64}$/;

function insideFolder(folder: string, cwd: string): boolean {
  const path = relative(folder, cwd);
  return !isAbsolute(path) && path.split(sep)[0] !== "..";
}

export function createProjectChatFeature(
  { config, options, requireAuth, isClosing, log, cliUse }: FeatureContext,
  onLanded?: ProjectChatDeps["onLanded"],
  onChatIdle?: ProjectChatDeps["onChatIdle"],
  onTaskDiskChanged?: ProjectChatDeps["onTaskDiskChanged"],
  servedRepo?: ProjectChatDeps["servedRepo"],
  localTurnGate?: ProjectChatDeps["localTurnGate"],
  localModelCatalog?: ProjectChatDeps["localModelCatalog"],
  snapshotProcesses?: ProjectChatDeps["snapshotProcesses"],
  retryPrimary?: ProjectChatDeps["retryPrimary"],
) {
  const registryPath = options.registryPath ?? defaultProjectRegistryPath();
  type RegistryRows = Awaited<ReturnType<typeof readProjectRegistryRows>>;
  const readRows = () => readProjectRegistryRows(registryPath).catch(() => {
    throw new ProjectChatError(503, "Project registry is unavailable.");
  });
  const projectIn = (rows: RegistryRows, key: string) => {
    const matches = rows.filter((row) => row.key === key);
    const folder = matches[0]?.folder;
    if (matches.length !== 1 || typeof folder !== "string" || !isAbsolute(folder) || folder.includes("\0")) {
      throw new ProjectChatError(400, "Unknown project registry key.");
    }
    return { key, folder };
  };
  /** A task's copy is never made inside a project's folder, whatever the task home is set to. Judged by where
   *  this project's copies would go: `<task home>\<key>` can itself be a project's folder. */
  const assertTaskHomeOutsideProjects = (rows: RegistryRows, key: string) => {
    const copies = join(chat.taskHome, key);
    const around = rows.find((row) => {
      return typeof row.folder === "string" && isAbsolute(row.folder) && insideFolder(row.folder, copies);
    });
    if (around) {
      throw new ProjectChatError(409, `Task copies would go in ${copies}, which is inside the folder of the project "${String(around.key)}". Set MERIDIAN_TASK_HOME to a folder outside every project.`);
    }
  };
  const chat: ProjectChat = new ProjectChat(config.appDataDir, {
    projectSettings: key => readProjectSettings(registryPath, key),
    projectRoot: async (key) => {
      const rows = await readRows();
      const root = projectIn(rows, key);
      assertTaskHomeOutsideProjects(rows, key);
      return root;
    },
    toolSettings: options.toolSettings,
    onLanded,
    servedRepo,
    localTurnGate,
    localModelCatalog,
    onChatIdle,
    onTaskDiskChanged,
    accountManager: options.accountManager,
    accountBindings: options.accountBindings,
    retryPrimary,
    modelFleet: options.modelFleet ?? null,
    spawnCli: options.projectChatSpawn,
    cliUse,
    quickPlanRunner: options.quickPlanRunner,
    quickPlanAcpSpawn: options.quickPlanAcpSpawn,
    findProcessesInFolder: options.findProcessesInFolder,
    maxActiveTurns: options.workLimits?.activeTurns,
    snapshotProcesses,
    taskHome: config.taskHome,
    log,
    prepare: (projectFolder, taskFolder) => prepareTask({ projectFolder, taskFolder }),
  });
  let capacity: ReturnType<typeof capacityStatus> = { limit: 0, waiting: [], running: [] };
  let remote: ReturnType<typeof remoteStatus> = { waiting: [], running: [] };
  let refreshAt = 0;
  /** A project's rows as the task list shows them: what the chat knows, and which copies are testing now. */
  const listedSessions = async (key: string) => {
    const sessions = await chat.listSessions(key, chat.pollGit);
    // All projects poll together. Share one snapshot without sending other projects' paths to the page.
    if (!sessions.some(row => row.kind === "task" && row.folder)) return sessions;
    if (Date.now() >= refreshAt) {
      refreshAt = Date.now() + 1000;
      // A busy or unavailable capacity ledger must not hide the task list.
      try {
        capacity = capacityStatus();
        remote = remoteStatus();
      } catch (error) {
        capacity = { limit: 0, waiting: [], running: [] };
        remote = { waiting: [], running: [] };
        log(`[test-capacity] Could not read test slots: ${String(error)}`);
      }
    }
    const { limit, waiting, running } = capacity;
    if (!waiting.length && !running.length && !remote.waiting.length && !remote.running.length) return sessions;
    // Never modify a shared list. The test state belongs to this answer and its ETag.
    return sessions.map(row => {
      const folder = row.folder;
      if (row.kind !== "task" || !folder) return row;
      const inside = (cwd: string) => insideFolder(folder, cwd);
      // A copy that holds a slot or runs remotely is testing, even while another command is in line.
      if (running.some(inside) || remote.running.some(inside)) return { ...row, runningTests: true };
      // Counts only: the holders may be other projects' folders.
      if (waiting.some(inside)) return { ...row, waitingForTests: true, testSlots: { inUse: running.length, limit } };
      return remote.waiting.some(inside) ? { ...row, waitingForTests: true } : row;
    });
  };
  const rate = new RequestRate(options.workLimits?.requestsPerMinute);
  const handle: FeatureHandler = async (req, res, { path, method, url }) => {
    if (!requireAuth(req, res)) return true;
    const allowed = allowedMethodsFor(path);
    if (!allowed.split(", ").includes(method)) {
      res.setHeader("Allow", allowed);
      sendJson(res, 405, { error: "Method not allowed." });
      return true;
    }

    // Each of these can start a CLI. Asked before the body is read, which can be several megabytes.
    if ((path === "/project-chat/send" || path === "/project-chat/session/create") && rate.refuses(res, path)) return true;

    let postProjectKey: string | undefined;
    try {
      let body: Record<string, unknown> | undefined;
      if (method === "POST") {
        const bodyLimit = path === "/project-chat/send" || path === "/project-chat/session/create"
          ? SEND_LIMIT
          : (path === "/project-chat/session/draft" || path === "/project-chat/session/start")
            ? Math.min(config.maxBodyBytes, 65_536)
            : Math.min(config.maxBodyBytes, 8192);
        const raw = await readBodyBuffer(req, bodyLimit);
        if (!Buffer.isBuffer(raw)) throw new ProjectChatError(raw.status, raw.message);
        try { body = fields(JSON.parse(raw.toString("utf8"))); } catch {
          throw new ProjectChatError(400, "Invalid JSON body.");
        }
        if (!body) throw new ProjectChatError(400, "Expected a JSON object.");
      }

      if (path === "/test-capacity") {
        if (body) {
          const { limit } = body;
          if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 64) {
            throw new ProjectChatError(400, "Choose a whole number from 1 to 64.");
          }
          setCapacity(limit);
        }
        const { limit, waiting, running } = capacityStatus();
        sendJson(res, 200, { limit, waiting: waiting.length, running: running.length });
        return true;
      }

      const key = body ? body.project : url.searchParams.get("project");
      if (!limitedString(key, 256)) throw new ProjectChatError(400, "A project registry key is required.");
      const rows = await readRows();
      const root = projectIn(rows, key);
      if (isClosing() || res.destroyed) throw new ProjectChatError(503, "Project chat is unavailable.");
      // A request that can change a task: a list read already running is not handed to callers that ask after it.
      if (method === "POST") {
        postProjectKey = key;
        chat.listChanged(key);
      }

      if (path === "/project-chat/sessions") {
        // Asked every few seconds by every open tab: an unchanged list costs its headers, not its body.
        await sendRevalidatedJson(req, res, { sessions: await listedSessions(key) });
        return true;
      }
      if (path === "/project-chat/status") {
        const rawSession = url.searchParams.get("session");
        if (rawSession !== null && !limitedString(rawSession, 64)) throw new ProjectChatError(400, "Invalid session id.");
        // The Details panel's read, repeated every few seconds: it never waits for GitHub.
        sendJson(res, 200, { ...await chat.projectStatus(root, rawSession ?? undefined, { github: "background", poll: chat.pollGit }) });
        return true;
      }
      if (path === "/project-chat/context") {
        const context = await chat.projectContext(root, url.searchParams.get("prompt") ?? "", url.searchParams.get("model") ?? undefined);
        sendJson(res, 200, { context, bytes: Buffer.byteLength(context), maxBytes: PROJECT_CONTEXT_MAX_BYTES });
        return true;
      }
      if (path === "/project-chat/plan/step") {
        const stepSession = url.searchParams.get("session");
        const rawStep = url.searchParams.get("step") ?? "";
        if (!limitedString(stepSession, 64)) throw new ProjectChatError(400, "Invalid session id.");
        if (!/^\d{1,3}$/.test(rawStep)) throw new ProjectChatError(400, "step must be a 0-based step index.");
        sendJson(res, 200, { ok: true, step: chat.planStepLog(key, stepSession, Number(rawStep)) });
        return true;
      }
      if (path === "/project-chat/earlier") {
        const earlierSession = url.searchParams.get("session");
        const id = url.searchParams.get("id");
        if (earlierSession !== null && !limitedString(earlierSession, 64)) throw new ProjectChatError(400, "Invalid session id.");
        if (!limitedString(id, 64)) throw new ProjectChatError(400, "An earlier session id is required.");
        sendJson(res, 200, { ok: true, messages: chat.earlierSession(key, earlierSession ?? undefined, id, url.searchParams.get("images") === "ref") });
        return true;
      }
      if (path === "/project-chat/image") {
        const imageSession = url.searchParams.get("session");
        const earlier = url.searchParams.get("earlier");
        const id = url.searchParams.get("id");
        if (imageSession !== null && !limitedString(imageSession, 64)) throw new ProjectChatError(400, "Invalid session id.");
        if (earlier !== null && !limitedString(earlier, 64)) throw new ProjectChatError(400, "Invalid earlier session id.");
        if (id === null || !STAMP.test(id)) throw new ProjectChatError(400, "An image id is required.");
        const found = chat.image(key, imageSession ?? undefined, id, earlier ?? undefined);
        if (!found) throw new ProjectChatError(404, "That image is no longer kept.");
        // The id is the hash of the bytes, so what this address returns never changes: the browser that asked
        // may keep it for good. `private` keeps it out of any cache shared between people.
        const headers = {
          "Cache-Control": "private, max-age=31536000, immutable",
          ETag: `"${id}"`,
          "X-Content-Type-Options": "nosniff",
        };
        if (req.headers["if-none-match"] === headers.ETag) {
          res.writeHead(304, headers);
          res.end();
          return true;
        }
        res.writeHead(200, { ...headers, "Content-Type": found.mediaType, "Content-Length": found.bytes.length });
        res.end(found.bytes);
        return true;
      }
      if (body?.effort !== undefined && !limitedString(body.effort, 64)) {
        throw new ProjectChatError(400, "Invalid reasoning effort.");
      }
      if (path === "/project-chat/session/create") {
        const title = typeof body?.title === "string" ? body.title.slice(0, 120) : "";
        if (body?.model !== undefined && !limitedString(body.model, 512)) throw new ProjectChatError(400, "A model id is required.");
        if (body?.projectChat !== undefined && typeof body.projectChat !== "boolean") {
          throw new ProjectChatError(400, "projectChat must be a boolean.");
        }
        if (body?.draft !== undefined && typeof body.draft !== "boolean") {
          throw new ProjectChatError(400, "draft must be a boolean.");
        }
        if (body?.prompt !== undefined && (typeof body.prompt !== "string" || body.prompt.length > 32_768)) {
          throw new ProjectChatError(400, "prompt must be a string up to 32768 characters.");
        }
        if (body?.context !== undefined && typeof body.context !== "boolean") {
          throw new ProjectChatError(400, "context must be a boolean.");
        }
        if (body?.start !== undefined && typeof body.start !== "boolean") {
          throw new ProjectChatError(400, "start must be a boolean.");
        }
        const projectChat = body?.projectChat === true;
        const draft = body?.draft === true;
        const after = body?.after;
        const condition = body?.condition;
        let planSteps: ReturnType<typeof parsePlanStepsInput>;
        if (body?.planSteps !== undefined) {
          if (projectChat) throw new ProjectChatError(400, "A project chat tab cannot hold a grouped plan.");
          planSteps = parsePlanStepsInput(body.planSteps);
          if (!planSteps) {
            throw new ProjectChatError(400, `planSteps must contain ${MIN_PLAN_STEPS} to ${MAX_PLAN_STEPS} steps, each with a non-empty title and prompt.`);
          }
        }
        if ((after !== undefined && (!draft || !validPrerequisites(after))) ||
            (condition !== undefined && (!draft || !limitedString(condition, 512) || !condition.trim()))) {
          throw new ProjectChatError(400, "Draft dependencies require task session IDs and an optional condition up to 512 characters.");
        }
        if (body?.hold !== undefined && (!draft || typeof body.hold !== "boolean")) {
          throw new ProjectChatError(400, "hold must be a boolean, and only a draft has one.");
        }
        if (projectChat && draft) {
          throw new ProjectChatError(400, "A project chat tab cannot be a draft.");
        }
        if (!projectChat && !draft) {
          assertTaskHomeOutsideProjects(rows, key);
        }
        const create = () => chat.createSession(root, {
          title,
          model: body?.model as string | undefined,
          effort: body?.effort as string | undefined,
          projectChat,
          draft,
          after,
          condition,
          hold: body?.hold as boolean | undefined,
          prompt: body?.prompt as string | undefined,
          context: body?.context === true,
          start: body?.start === true,
          attachments: body?.attachments,
          requestId: body?.requestId as string | undefined,
          ...(planSteps ? { planSteps } : {}),
        });
        const session = body?.start === true ? await chat.withTurnSlot(create) : await create();
        sendJson(res, 200, { ok: true, session: await chat.answeredSession(key, session) });
        return true;
      }

      const rawSession = body ? body.session : url.searchParams.get("session");
      if (rawSession !== undefined && rawSession !== null && !limitedString(rawSession, 64)) {
        throw new ProjectChatError(400, "Invalid session id.");
      }
      const session = rawSession ?? MAIN_SESSION;
      const project = { key, folder: await chat.sessionFolder(root, session), session };

      if (!body) {
        await chat.stream(project, res, {
          recover: url.searchParams.get("recover") === "1",
          planSteps: url.searchParams.get("planSteps") === "1",
          localModels: url.searchParams.get("localModels") === "1",
          context: url.searchParams.get("context") === "1",
          list: url.searchParams.get("list") === "1",
          imageRefs: url.searchParams.get("images") === "ref",
        });
        return true;
      }

      switch (path) {
        case "/project-chat/session/draft": {
          if (body.title !== undefined && (typeof body.title !== "string" || body.title.length > 120)) {
            throw new ProjectChatError(400, "title must be a string up to 120 characters.");
          }
          if (body.prompt !== undefined && (typeof body.prompt !== "string" || body.prompt.length > 32_768)) {
            throw new ProjectChatError(400, "prompt must be a string up to 32768 characters.");
          }
          if (body.model !== undefined && !limitedString(body.model, 512)) {
            throw new ProjectChatError(400, "A model id is required.");
          }
          if (body.removeAttachment !== undefined && !Number.isInteger(body.removeAttachment)) {
            throw new ProjectChatError(400, "Choose a draft attachment to remove.");
          }
          if (body.hold !== undefined && typeof body.hold !== "boolean") {
            throw new ProjectChatError(400, "hold must be a boolean.");
          }
          if (body.editing !== undefined && body.editing !== true) {
            throw new ProjectChatError(400, "editing can only be true.");
          }
          const updated = await chat.updateDraft(root, session, {
            hold: body.hold as boolean | undefined,
            editing: body.editing as true | undefined,
            removeAttachment: body.removeAttachment as number | undefined,
            title: body.title as string | undefined,
            prompt: body.prompt as string | undefined,
            model: body.model as string | undefined,
            effort: body.effort as string | undefined,
          });
          sendJson(res, 200, { ok: true, session: await chat.answeredSession(key, updated) });
          return true;
        }
        case "/project-chat/session/start": {
          if (body.title !== undefined && (typeof body.title !== "string" || body.title.length > 120)) {
            throw new ProjectChatError(400, "title must be a string up to 120 characters.");
          }
          if (body.prompt !== undefined && (typeof body.prompt !== "string" || body.prompt.length > 32_768)) {
            throw new ProjectChatError(400, "prompt must be a string up to 32768 characters.");
          }
          if (body.model !== undefined && !limitedString(body.model, 512)) {
            throw new ProjectChatError(400, "A model id is required.");
          }
          assertTaskHomeOutsideProjects(rows, key);
          const started = await chat.withTurnSlot(() => chat.startDraft(root, session, {
            title: body.title as string | undefined,
            prompt: body.prompt as string | undefined,
            model: body.model as string | undefined,
            effort: body.effort as string | undefined,
          }));
          sendJson(res, 200, { ok: true, session: await chat.answeredSession(key, started) });
          return true;
        }
        case "/project-chat/session/rename":
          if (!limitedString(body.title, 120)) throw new ProjectChatError(400, "A title is required.");
          chat.renameSession(root, session, body.title);
          break;
        case "/project-chat/session/done":
          if (typeof body.done !== "boolean") throw new ProjectChatError(400, "A boolean done flag is required.");
          chat.setSessionDone(root, session, body.done);
          break;
        case "/project-chat/session/close":
          {
            const confirmed: { path: string; stamp: string }[] = [];
            if (body.discardIgnored !== undefined) {
              if (!Array.isArray(body.discardIgnored) || body.discardIgnored.length > 200) {
                throw new ProjectChatError(400, "discardIgnored must be the list that was shown.");
              }
              for (const item of body.discardIgnored) {
                const entry = fields(item);
                if (!limitedString(entry?.path, 1024) || typeof entry.stamp !== "string" || !STAMP.test(entry.stamp)) {
                  throw new ProjectChatError(400, "discardIgnored must be the list that was shown.");
                }
                confirmed.push({ path: entry.path, stamp: entry.stamp });
              }
            }
            if (body.discardCommits !== undefined && (typeof body.discardCommits !== "string" || !STAMP.test(body.discardCommits))) {
              throw new ProjectChatError(400, "discardCommits must be the stamp that was shown.");
            }
            if (body.ignoreProcesses !== undefined && typeof body.ignoreProcesses !== "boolean") {
              throw new ProjectChatError(400, "ignoreProcesses must be a boolean.");
            }
            await chat.closeSession(root, session, {
              discardIgnored: confirmed,
              discardCommits: body.discardCommits,
              ignoreProcesses: body.ignoreProcesses === true,
            });
          }
          break;
        case "/project-chat/send": {
          if (typeof body.text !== "string" || body.text.length > 32_768 ||
              !Array.isArray(body.attachments) || body.attachments.length > 6 ||
              (!body.text.trim() && !body.attachments.length)) {
            throw new ProjectChatError(400, "Send text or up to six attachments.");
          }
          const attachments = parseChatAttachments(body.attachments);
          chat.requireTurnSlot(project);
          if (body.reviewId !== undefined) {
            if (!limitedString(body.reviewId, 128) || !body.reviewId || session === MAIN_SESSION) {
              throw new ProjectChatError(400, "A task review id is required.");
            }
            await chat.sendReviewFindings(project, body.text, attachments, body.reviewId);
            // Sending findings is one of the task's action buttons: the person is carrying it on.
            void chat.resumeAutomationForAction(key, session);
          } else {
            // A message records no pause: automation leaves a working task alone, and the end of the reply
            // brings the task back to it, to act on whatever the task's state is then.
            chat.send(project, body.text, attachments);
          }
          break;
        }
        case "/project-chat/cancel":
          if (!limitedString(body.turnId, 256)) throw new ProjectChatError(400, "A turn id is required.");
          chat.cancel(project, body.turnId);
          if (session !== MAIN_SESSION) void chat.pauseAutomationForPerson(key, session, "You stopped the task.");
          break;
        case "/project-chat/permission":
          if (!limitedString(body.id, 256) || (body.optionId !== null && !limitedString(body.optionId, 256))) {
            throw new ProjectChatError(400, "A permission id and option are required.");
          }
          chat.permission(project, body.id, body.optionId);
          break;
        case "/project-chat/model":
          if (!limitedString(body.model, 512)) throw new ProjectChatError(400, "A model id is required.");
          await chat.edit(project, body.model, body.effort as string | undefined);
          break;
        case "/project-chat/new":
          await chat.edit(project);
          break;
        case "/project-chat/plan/start": {
          chat.requireTurnSlot(project);
          await chat.settleClearedCommitFailure(root.key, session);
          const updated = chat.startPlan(root, session);
          await chat.resumeAutomationForAction(key, session);
          sendJson(res, 200, { ok: true, session: await chat.answeredSession(key, updated) });
          return true;
        }
        case "/project-chat/plan/pause": {
          const updated = chat.pausePlan(root, session);
          sendJson(res, 200, { ok: true, session: await chat.answeredSession(key, updated) });
          return true;
        }
        case "/project-chat/plan/retry":
        case "/project-chat/plan/done": {
          let stepIndex: number | undefined;
          if (body.stepIndex !== undefined) {
            if (typeof body.stepIndex !== "number" || !Number.isInteger(body.stepIndex) || body.stepIndex < 0) {
              throw new ProjectChatError(400, "stepIndex must be a non-negative integer.");
            }
            stepIndex = body.stepIndex;
          }
          if (path === "/project-chat/plan/retry") chat.requireTurnSlot(project);
          await chat.settleClearedCommitFailure(root.key, session);
          const updated = path === "/project-chat/plan/done"
            ? chat.markPlanStepDone(root, session, stepIndex)
            : chat.retryPlanStep(root, session, stepIndex);
          await chat.resumeAutomationForAction(key, session);
          sendJson(res, 200, { ok: true, session: await chat.answeredSession(key, updated) });
          return true;
        }
        case "/project-chat/plan/skip": {
          await chat.settleClearedCommitFailure(root.key, session);
          const updated = chat.skipPlanStep(root, session);
          await chat.resumeAutomationForAction(key, session);
          sendJson(res, 200, { ok: true, session: await chat.answeredSession(key, updated) });
          return true;
        }
        case "/project-chat/pr":
          // `overChecks`: the person was asked about failed or unfinished checks and chose to merge.
        {
          // Merging an open pull request needs no turn; `openPr` asks for one itself when it has to open it.
          if (body.resolveConflicts === true) chat.requireTurnSlot(project);
          const answer = await chat.openPr(project, { merge: body.merge !== false, resolveConflicts: body.resolveConflicts === true, overChecks: body.overChecks === true });
          void chat.resumeAutomationForAction(key, session);
          // `waitingForChecks`: nothing merged in this request. The merge is made when the checks pass.
          sendJson(res, 200, { ok: true, ...answer });
          return true;
        }
        case "/project-chat/pr/merge/cancel":
          sendJson(res, 200, { ok: true, cancelled: chat.cancelMergeByPerson(project) });
          return true;
        case "/project-chat/pr/checks/send": {
          // Verified against GitHub by the call itself; the body names only the task.
          chat.requireTurnSlot(project);
          const sent = await chat.sendFailedChecks(project);
          // One of the task's own action buttons: the person is carrying it on.
          void chat.resumeAutomationForAction(key, session);
          sendJson(res, 200, { ok: true, ...sent });
          return true;
        }
        case "/project-chat/commit/send": {
          // `at` names the refusal on screen; the message is written here from the one that is kept.
          if (typeof body.at !== "string" || !body.at || body.at.length > 64) throw new ProjectChatError(400, "at is required.");
          chat.requireTurnSlot(project);
          const sent = await chat.sendCommitFailure(project, { at: body.at });
          void chat.resumeAutomationForAction(key, session);
          sendJson(res, 200, { ok: true, ...sent });
          return true;
        }
        case "/project-chat/branch/return":
          await chat.returnToTaskBranch(project);
          await chat.resumeAutomationForAction(key, session);
          break;
        case "/project-chat/checks/allow":
          if (typeof body.stamp !== "string" || !/^[0-9a-f]{64}$/.test(body.stamp)) throw new ProjectChatError(400, "stamp is required.");
          if (await chat.allowChecks(project, body.stamp)) await chat.resumeAutomationForAction(key, session);
          break;
        case "/project-chat/checks/diff":
          if (typeof body.file !== "string" || !body.file || body.file.length > 1024) throw new ProjectChatError(400, "file is required.");
          if (typeof body.stamp !== "string" || !/^[0-9a-f]{64}$/.test(body.stamp)) throw new ProjectChatError(400, "stamp is required.");
          sendJson(res, 200, { ok: true, diff: await chat.checksDiff(project, body.file, body.stamp) });
          return true;
        case "/project-chat/automation":
          sendJson(res, 200, { ...await chat.setTaskAutomation(key, session, body.automation) });
          return true;
        case "/project-chat/automation/pause": {
          if (typeof body.paused !== "boolean") throw new ProjectChatError(400, "A boolean paused flag is required.");
          if (body.reason !== undefined && (typeof body.reason !== "string" || body.reason.length > 1000)) {
            throw new ProjectChatError(400, "reason must be a short string.");
          }
          sendJson(res, 200, { ...await chat.setTaskAutomationPaused(key, session, body.paused ? { reason: body.reason } : null) });
          return true;
        }
        case "/project-chat/pr/revert": {
          const result = await chat.revertPr(project);
          sendJson(res, 200, { ...result });
          return true;
        }
        default:
          throw new ProjectChatError(404, "Not found.");
      }

      sendJson(res, 200, { ok: true });
    } catch (error) {
      if (error instanceof ProjectChatError) sendJson(res, error.status, { ...error.detail, error: error.message });
      else sendJson(res, 500, { error: "Project chat request failed." });
    } finally {
      if (postProjectKey !== undefined) chat.listChanged(postProjectKey);
    }
    return true;
  };
  return {
    chat,
    listedSessions,
    handle,
    get activeTurns() { return chat.activeTurns; },
    get restartBlockers() { return chat.restartBlockers; },
    onAccountPolicyChanged: (previous: AccountPolicyDocument, next: AccountPolicyDocument) =>
      chat.handleAccountPolicyChanged(previous, next),
    stop: () => chat.dispose(),
  };
}
