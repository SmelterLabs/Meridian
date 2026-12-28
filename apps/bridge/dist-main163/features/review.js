import { isAbsolute } from "node:path";
import { readBodyBuffer, sendJson } from "../http-util.js";
import { defaultProjectRegistryPath, readProjectRegistryRows } from "../project-registry.js";
import { MAIN_SESSION, ProjectChatError } from "../project-chat.js";
import { fields, limitedString } from "../project-chat/acp.js";
import { TaskAutomation } from "../project-chat/automation.js";
import { lazyTranscriptSnapshot } from "../../../../shared/review-transcript.js";
import { isValidReviewEffort, isValidReviewLane, TaskReviewRunner } from "../project-chat/review.js";
import { isValidUiVerifyMode, ReviewSettingsStore, validateReviewSettingsInput } from "../review-settings.js";
import { allowedMethodsFor } from "../routes-table.js";
const MAX_REVIEW_BODY_BYTES = 64 * 1024;
const MAX_REVIEW_REPLY_BODY_BYTES = 140 * 1024;
export function createReviewFeature({ config, options, requireAuth, isClosing, log, cliUse }, chat, onIdle, localTurnGate) {
    const settingsStore = new ReviewSettingsStore(config.appDataDir);
    const runner = new TaskReviewRunner(config.appDataDir, settingsStore, {
        getTask: (projectKey, sessionId) => chat.getTaskForReview(projectKey, sessionId),
        getAvailableModels: () => chat.getAvailableModels(),
        ...(options.toolSettings ? { autoApproves: (provider) => options.toolSettings.autoApproves(provider) } : {}),
        projectSettings: key => chat.projectSettings(key),
        resolveAccountEnv: (provider, cwd, account) => chat.resolveProviderEnv(provider, cwd, account),
        accountRollover: (provider, accountId, failure, tried) => chat.accountRollover(provider, accountId, failure, tried),
        accountServed: (accountId, since) => chat.accountServed(accountId, since),
        spawnCli: options.projectChatSpawn,
        cliUse,
        localTurnGate,
        log,
        onIdle,
        onFollowUpMessages: (project, session, messages) => chat.recordReviewerMessages(project, session, messages),
        beforeStart: (projectKey, sessionId) => chat.waitForTaskPrune(projectKey, sessionId),
        beforeReview: (projectKey, sessionId) => chat.beforeTaskReview(projectKey, sessionId),
        workInCopy: (projectKey, sessionId) => chat.workInCopy(projectKey, sessionId),
        onReviewChanged: (projectKey) => chat.listChanged(projectKey),
        onReviewFinished: (projectKey, sessionId) => {
            chat.listChanged(projectKey);
            chat.scheduleTaskIdlePrune(projectKey, sessionId);
            automation.reviewFinished(projectKey, sessionId);
        },
    });
    // Presses a task's recommended button when its setting is on. It hears about a task when a turn of the
    // task ends, its plan completes, its pull request becomes conflicted, a review ends, a setting changes
    // and once after the Bridge starts; it never runs on a timer.
    const automation = new TaskAutomation(chat, runner, { log, ...options.automationTiming });
    chat.addTaskSettledListener((projectKey, sessionId) => automation.notify(projectKey, sessionId));
    chat.setAfterRestartPass(() => automation.notifyAll());
    chat.setReviewHandoffHandler((project, session, reviewId, text, head) => runner.prepareHandoff(project, session, reviewId, text, head));
    chat.setAutomationDefaults(() => settingsStore.load().automation);
    chat.setLatestReviewProvider((projectKey, sessionId, headSha) => runner.latestSummary(projectKey, sessionId, headSha), (project, session, head) => runner.prepareSession(project, session, head), (project, sessions) => runner.warmSummaries(project, sessions));
    chat.setReviewHandoffContextProvider((projectKey, sessionId) => runner.handoffReviewContext(projectKey, sessionId));
    chat.setTaskClosedReviewCleanup((projectKey, sessionId) => runner.deleteTaskReviews(projectKey, sessionId));
    const registryPath = options.registryPath ?? defaultProjectRegistryPath();
    async function assertValidProjectKey(key) {
        if (!limitedString(key, 256)) {
            throw new ProjectChatError(400, "A project registry key is required.");
        }
        const rows = await readProjectRegistryRows(registryPath).catch(() => {
            throw new ProjectChatError(503, "Project registry is unavailable.");
        });
        const matches = rows.filter((row) => row.key === key);
        const folder = matches[0]?.folder;
        if (matches.length !== 1 || typeof folder !== "string" || !isAbsolute(folder) || folder.includes("\0")) {
            throw new ProjectChatError(400, "Unknown project registry key.");
        }
        return key;
    }
    function assertValidSessionId(raw) {
        if (!limitedString(raw, 64) || raw === MAIN_SESSION) {
            throw new ProjectChatError(400, "A valid task session id is required.");
        }
        return raw;
    }
    const handle = async (req, res, { path, method, url }) => {
        if (!requireAuth(req, res))
            return true;
        const allowed = allowedMethodsFor(path);
        const allowedList = allowed.split(",").map((part) => part.trim());
        if (!allowedList.includes(method)) {
            res.setHeader("Allow", allowed);
            sendJson(res, 405, { error: "Method not allowed." });
            return true;
        }
        let changedProjectKey;
        let changedAllProjects = false;
        try {
            if (isClosing() || res.destroyed) {
                throw new ProjectChatError(503, "Review service is unavailable.");
            }
            if (path === "/review/settings") {
                if (method === "GET") {
                    sendJson(res, 200, { ...await runner.currentSettings() });
                    return true;
                }
                const raw = await readBodyBuffer(req, Math.min(config.maxBodyBytes, MAX_REVIEW_BODY_BYTES));
                if (!Buffer.isBuffer(raw))
                    throw new ProjectChatError(raw.status, raw.message);
                let parsed;
                try {
                    parsed = JSON.parse(raw.toString("utf8"));
                }
                catch {
                    throw new ProjectChatError(400, "Invalid JSON body.");
                }
                const validated = validateReviewSettingsInput(parsed, settingsStore.load());
                if (!validated.ok) {
                    throw new ProjectChatError(400, validated.error);
                }
                changedAllProjects = true;
                chat.listChanged();
                const saved = settingsStore.save(validated.settings);
                sendJson(res, 200, { ...saved });
                automation.notifyAll();
                return true;
            }
            if (method === "GET") {
                const key = await assertValidProjectKey(url.searchParams.get("project"));
                const session = assertValidSessionId(url.searchParams.get("session"));
                // A reader that draws the Review section asks for the short form; anything else gets it whole.
                const lazyTranscript = url.searchParams.get("transcript") === "lazy";
                if (path === "/project-chat/review") {
                    const snapshot = await runner.snapshot(key, session);
                    sendJson(res, 200, { ...(lazyTranscript ? lazyTranscriptSnapshot(snapshot) : snapshot) });
                    return true;
                }
                if (path === "/project-chat/review/stream") {
                    await runner.stream(key, session, res, { lazyTranscript });
                    return true;
                }
                if (path === "/project-chat/review/transcript") {
                    sendJson(res, 200, { ...runner.transcript(key, session, url.searchParams.get("review") ?? "") });
                    return true;
                }
                throw new ProjectChatError(404, "Not found.");
            }
            const bodyLimit = path === "/project-chat/review/reply"
                ? Math.min(config.maxBodyBytes, MAX_REVIEW_REPLY_BODY_BYTES)
                : Math.min(config.maxBodyBytes, 8192);
            const raw = await readBodyBuffer(req, bodyLimit);
            if (!Buffer.isBuffer(raw))
                throw new ProjectChatError(raw.status, raw.message);
            let body;
            try {
                body = fields(JSON.parse(raw.toString("utf8")));
            }
            catch {
                throw new ProjectChatError(400, "Invalid JSON body.");
            }
            if (!body)
                throw new ProjectChatError(400, "Expected a JSON object.");
            const key = await assertValidProjectKey(body.project);
            const session = assertValidSessionId(body.session);
            changedProjectKey = key;
            chat.listChanged(key);
            if (path === "/project-chat/review/start") {
                if (body.model !== undefined && !limitedString(body.model, 512)) {
                    throw new ProjectChatError(400, "Invalid model id.");
                }
                if (body.verifyUi !== undefined && typeof body.verifyUi !== "boolean") {
                    throw new ProjectChatError(400, "verifyUi must be a boolean.");
                }
                if (body.uiVerifyMode !== undefined && !isValidUiVerifyMode(body.uiVerifyMode)) {
                    throw new ProjectChatError(400, 'uiVerifyMode must be "headless" or "visible".');
                }
                if (body.effort !== undefined && !isValidReviewEffort(body.effort)) {
                    throw new ProjectChatError(400, 'effort must be "standard" or "deep".');
                }
                if (body.lane !== undefined && !isValidReviewLane(body.lane)) {
                    throw new ProjectChatError(400, 'lane must be "fast", "standard", or "deep".');
                }
                const started = await runner.start(key, session, {
                    model: body.model,
                    verifyUi: body.verifyUi,
                    uiVerifyMode: body.uiVerifyMode,
                    effort: body.effort,
                    lane: body.lane,
                });
                sendJson(res, 200, started);
                // A person asking for a review is carrying the task on themselves.
                void chat.resumeAutomationForAction(key, session);
                return true;
            }
            if (path === "/project-chat/review/cancel") {
                runner.cancel(key, session);
                sendJson(res, 200, { ok: true });
                return true;
            }
            if (path === "/project-chat/review/reply") {
                if (!limitedString(body.reviewId, 128)) {
                    throw new ProjectChatError(400, "A review id is required.");
                }
                if (typeof body.text !== "string" || !body.text.trim() || body.text.length > 32_768) {
                    throw new ProjectChatError(400, "A non-empty reply text (up to 32768 characters) is required.");
                }
                const replied = await runner.reply(key, session, {
                    reviewId: body.reviewId,
                    text: body.text,
                });
                sendJson(res, 200, replied);
                return true;
            }
            if (path === "/project-chat/review/post-pr") {
                if (!limitedString(body.reviewId, 128)) {
                    throw new ProjectChatError(400, "A review id is required.");
                }
                const posted = await runner.postToPr(key, session, body.reviewId);
                sendJson(res, 200, posted);
                return true;
            }
            if (path === "/project-chat/review/send-back") {
                if (body.reviewId !== undefined && !limitedString(body.reviewId, 128)) {
                    throw new ProjectChatError(400, "Invalid review id.");
                }
                const run = await runner.markSentBack(key, session, body.reviewId);
                sendJson(res, 200, { ok: true, run });
                return true;
            }
            if (path === "/project-chat/review/lane") {
                const rawLane = body.lane;
                if (rawLane !== null && !isValidReviewLane(rawLane)) {
                    throw new ProjectChatError(400, 'lane must be "fast", "standard", "deep", or null.');
                }
                chat.setTaskReviewLane(key, session, rawLane);
                const snap = await runner.publishSnapshot(key, session);
                sendJson(res, 200, {
                    ok: true,
                    laneOverride: snap.laneOverride ?? null,
                    lane: snap.lane ?? "standard",
                    suggestedLane: snap.suggestedLane ?? "standard",
                    suggestedLaneReason: snap.suggestedLaneReason ?? null,
                });
                return true;
            }
            throw new ProjectChatError(404, "Not found.");
        }
        catch (error) {
            if (error instanceof ProjectChatError) {
                sendJson(res, error.status, { ...error.detail, error: error.message });
            }
            else {
                sendJson(res, 500, { error: "Review request failed." });
            }
        }
        finally {
            if (changedAllProjects)
                chat.listChanged();
            else if (changedProjectKey !== undefined)
                chat.listChanged(changedProjectKey);
        }
        return true;
    };
    return {
        handle,
        settingsStore,
        runner,
        automation,
        get activeRuns() { return runner.activeRuns; },
        stop: async () => { await automation.stop(); await runner.dispose(); },
    };
}
//# sourceMappingURL=review.js.map