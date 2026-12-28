import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { terminalShells } from "./terminal-shells.js";
import { CliUseRegistry, runningWork } from "./cli-use.js";
import { discardStaged, stageUpdate, swapStaged, tidyUpdateFolder, } from "./cli-staged-update.js";
import { ALL_CLI_IDS, CLI_DISPLAY_NAMES, CLI_NPM_PACKAGES, PROCESS_CHECK_FAILED, checkPathExists, createDefaultExternalProcessScanner, detectCli as defaultDetectCli, detectInstalledClis as defaultDetectInstalledClis, fetchNpmLatestVersion, findCliProcesses, isNewerVersion, npmInstallFolders, outsideBlocker, resolveDetectorDeps, updatesWhileInUse, } from "./cli-update-providers.js";
export { ALL_CLI_IDS, CLI_DISPLAY_NAMES };
const REAL_STAGED_UPDATE = { stage: stageUpdate, swap: swapStaged, discard: discardStaged };
const DEFAULT_LATEST_VERSION_TTL_MS = 30 * 60 * 1000;
const DEFAULT_WAIT_POLL_MS = 1000;
const DEFAULT_CLOSE_WAIT_MS = 20_000;
const DEFAULT_ARMED_SCAN_MS = 3000;
/** How many times the process list is read again for a process of Meridian's own that is still ending. */
const OWN_EXIT_RECHECKS = 5;
const RUNTIME_KNOWN_HARNESSES = new Set([
    "claude",
    "codex",
    ...terminalShells,
    "grok",
    "antigravity",
    "copilot",
    "opencode",
    "muse",
]);
/**
 * Validates the body of POST /cli-updates/run
 */
export function validateRunBody(body) {
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
        return {
            ok: false,
            status: 400,
            error: "Request body must be a JSON object.",
            code: "invalid_request",
        };
    }
    const keys = Object.keys(body);
    for (const k of keys) {
        if (k !== "ids") {
            return {
                ok: false,
                status: 400,
                error: `Unknown field in update run request: ${k}`,
                code: "invalid_request",
            };
        }
    }
    const record = body;
    if (record.ids === undefined) {
        return { ok: true, status: 200, ids: ALL_CLI_IDS };
    }
    if (!Array.isArray(record.ids)) {
        return {
            ok: false,
            status: 400,
            error: "ids must be an array.",
            code: "invalid_request",
        };
    }
    if (record.ids.length === 0) {
        return {
            ok: false,
            status: 400,
            error: "ids array cannot be empty.",
            code: "invalid_request",
        };
    }
    const seen = new Set();
    const validatedIds = [];
    for (const rawId of record.ids) {
        if (typeof rawId !== "string") {
            return {
                ok: false,
                status: 400,
                error: "All ids must be strings.",
                code: "invalid_request",
            };
        }
        if (seen.has(rawId)) {
            return {
                ok: false,
                status: 400,
                error: `Duplicate CLI id: ${rawId}`,
                code: "invalid_request",
            };
        }
        seen.add(rawId);
        if (!ALL_CLI_IDS.includes(rawId)) {
            return {
                ok: false,
                status: 400,
                error: `Unknown CLI id: ${rawId}`,
                code: "invalid_request",
            };
        }
        validatedIds.push(rawId);
    }
    return { ok: true, status: 200, ids: validatedIds };
}
/** POST /cli-updates/cancel takes the same body as a run: the CLIs to stop waiting for, or none for all. */
export const validateCancelBody = validateRunBody;
/**
 * Validates the body of POST /cli-updates/refresh
 */
export function validateRefreshBody(body) {
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
        return {
            ok: false,
            status: 400,
            error: "Request body must be a JSON object.",
            code: "invalid_request",
        };
    }
    if (Object.keys(body).length > 0) {
        return {
            ok: false,
            status: 400,
            error: "Refresh request body must be an empty object.",
            code: "invalid_request",
        };
    }
    return { ok: true, status: 200 };
}
/**
 * Fetches /pty/list_sessions from runtime using bounded fetch and strict validation.
 * Returns null if network error, non-200, malformed shape, or unknown harness found.
 */
export async function fetchLiveRuntimeSessions(termhostOrigin, token, fetchFn = fetch, timeoutMs = 5000, 
/** Only the CLI updater asks for folder names, to say which tile to close; diagnostics must not carry them. */
withFolderNames = false) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetchFn(`${termhostOrigin}/pty/list_sessions`, {
            method: "GET",
            headers: { authorization: `Bearer ${token}` },
            signal: controller.signal,
        });
        if (!res.ok) {
            return null;
        }
        const data = await res.json();
        if (!Array.isArray(data)) {
            return null;
        }
        const live = [];
        for (const item of data) {
            if (typeof item !== "object" || item === null) {
                return null;
            }
            const record = item;
            if (typeof record.id !== "string" || record.id.length === 0) {
                return null;
            }
            if (typeof record.alive !== "boolean") {
                return null;
            }
            if (typeof record.harness !== "string") {
                return null;
            }
            // Check for unknown harness
            if (!RUNTIME_KNOWN_HARNESSES.has(record.harness)) {
                return null;
            }
            if (record.alive) {
                // Only the folder's own name is kept: it is shown to say which tile to close.
                const folder = withFolderNames && typeof record.folder === "string"
                    ? record.folder.replace(/[\\/]+$/, "").split(/[\\/]/).pop()?.slice(0, 60)
                    : undefined;
                live.push({ id: record.id, harness: record.harness, ...(folder ? { folder } : {}) });
            }
        }
        return live;
    }
    catch {
        return null;
    }
    finally {
        clearTimeout(timer);
    }
}
export async function fetchRuntimeSessions(termhostOrigin, token, fetchFn = fetch) {
    const live = await fetchLiveRuntimeSessions(termhostOrigin, token, fetchFn);
    if (!live)
        return null;
    const counts = new Map();
    for (const { harness } of live)
        counts.set(harness, (counts.get(harness) ?? 0) + 1);
    return counts;
}
export const TILE_CHECK_FAILED = "Could not check for open terminal tiles.";
export const MUSE_LOCKED = "Muse is updating itself (its update lock is present).";
export const DROPPED_BY_RESTART = "Meridian restarted, so the update that was waiting for this CLI was dropped. Choose Update to start it again.";
export const RESTORED_AT_START = "Meridian stopped in the middle of an update of this CLI. The previous version was put back. Choose Update to start again.";
export const UNREPAIRED_AT_START = "Meridian stopped in the middle of an update of this CLI and could not put the previous version back. Reinstall it with npm, then choose Recheck.";
/** The one line a CLI that is updated while in use carries. */
export const KEEPS_OLD_VERSION = "Running sessions keep the old version until they are started again.";
const WAITS_FOR_FREE = "The update waits for a free moment.";
const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
function joinParts(parts) {
    if (parts.length <= 1)
        return parts[0] ?? "";
    return `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}
/** "In use by 2 Meridian chats (1 replying, 1 idle) and 1 Meridian review." */
export function usageText(usage) {
    const chats = usage.replying + usage.idle;
    const parts = [];
    if (chats > 0) {
        parts.push(usage.replying === 0
            ? plural(chats, "idle Meridian chat")
            : `${plural(chats, "Meridian chat")} (${usage.replying} replying, ${usage.idle} idle)`);
    }
    if (usage.planSteps > 0)
        parts.push(plural(usage.planSteps, "Meridian plan step"));
    if (usage.reviews > 0)
        parts.push(plural(usage.reviews, "Meridian review"));
    return `In use by ${joinParts(parts)}.`;
}
/** What an armed update is waiting for, and what is waiting on it. */
export function waitingText(usage, heldStarts) {
    const parts = [];
    if (usage.replying > 0)
        parts.push(plural(usage.replying, "reply", "replies"));
    if (usage.planSteps > 0)
        parts.push(plural(usage.planSteps, "plan step"));
    if (usage.reviews > 0)
        parts.push(plural(usage.reviews, "review"));
    const waitingFor = parts.length ? `Waiting for ${joinParts(parts)} to finish.` : "Starting the update…";
    const held = heldStarts > 0
        ? ` ${heldStarts === 1 ? "1 new turn is" : `${heldStarts} new turns are`} waiting and ${heldStarts === 1 ? "starts" : "start"} after the update.`
        : "";
    return waitingFor + held;
}
function tileBlock(live, folders) {
    const where = folders?.length ? ` (${[...new Set(folders)].slice(0, 3).join(", ")})` : "";
    return live === 1
        ? {
            inUse: `Open in a Meridian terminal tile${where}.`,
            waiting: `Waiting for the Meridian terminal tile${where} to be closed.`,
            blocker: { kind: "tile" },
        }
        : {
            inUse: `Open in ${live} Meridian terminal tiles${where}.`,
            waiting: `Waiting for ${live} Meridian terminal tiles${where} to be closed.`,
            blocker: { kind: "tile" },
        };
}
function blockerTexts(blocker, cliName, unknown) {
    const program = blocker.program ?? "another program";
    if (blocker.kind === "tile") {
        return {
            inUse: `Running in a Meridian terminal (${program}).`,
            waiting: `Waiting for ${program} in a Meridian terminal to end.`,
        };
    }
    if (blocker.kind === "outside") {
        return { inUse: `In use by ${program}.`, waiting: `Waiting for ${program} to stop using ${cliName}.` };
    }
    return { inUse: unknown, waiting: `${unknown} Checking again.` };
}
export class CliUpdatesManager {
    cachedSnapshot = null;
    latestCheckedAtMs = null;
    inFlightRefresh = null;
    inFlightLatestCheck = null;
    inFlightBusyCheck = null;
    activeRefreshAbortController = null;
    activeBusyCheckAbortController = null;
    lastBusyCheckAtMs = null;
    snapshotGeneration = 0;
    uncertainStart = false;
    activeJob = null;
    inFlightPtyStarts = 0;
    isClosed = false;
    /** True while an update that needs its CLI free is checking for that or replacing files: a terminal
     *  that started now could run a CLI that is half replaced. Not true while a version is downloaded. */
    replacing = false;
    runCompleteListeners = new Set();
    deps;
    latestVersionTtlMs;
    now;
    cliUse;
    steps;
    /** Updates the person asked for that wait for their CLI to be free, oldest first. */
    armed = new Map();
    armedCheck = null;
    /** Every CLI this manager holds new turns on: the armed ones, and the ones the running job has not finished. */
    held = new Set();
    armedTimer = null;
    /** What the last stop of the Bridge did to an update (dropped while waiting, undone in the middle),
     *  until the person has been told (a recheck, a new update, or a cancel). */
    startNotes = new Map();
    startupRepair = Promise.resolve();
    /** Where each CLI's open terminal tiles are, for the line that says which to close. */
    tileFolders = new Map();
    constructor(deps) {
        this.deps = deps;
        this.latestVersionTtlMs = deps.latestVersionTtlMs ?? DEFAULT_LATEST_VERSION_TTL_MS;
        this.now = deps.now ?? Date.now;
        this.cliUse = deps.cliUse ?? new CliUseRegistry();
        this.steps = deps.stagedUpdate ?? REAL_STAGED_UPDATE;
        for (const id of this.readArmedNote())
            this.startNotes.set(id, DROPPED_BY_RESTART);
        this.writeArmedNote();
        if (deps.repairAtStart && deps.platform === "win32") {
            this.startupRepair = new Promise((resolve) => setImmediate(resolve)).then(() => this.repairAtStart());
        }
    }
    /**
     * What a Bridge does at start for the npm tools: a swap that a stopped Bridge left half done is undone
     * from its journal, a staged copy nobody will use is removed, and files earlier updates set aside
     * (`<name>.old.<time>`, in the tool's own folder only) are deleted where nothing uses them any more.
     */
    repairAtStart() {
        for (const id of ALL_CLI_IDS) {
            for (const { prefix, packageDirs } of npmInstallFolders(id, this.env())) {
                try {
                    if (!existsSync(prefix))
                        continue;
                    const { repaired } = tidyUpdateFolder(prefix, id, packageDirs.filter((dir) => existsSync(dir)));
                    if (repaired === "restored")
                        this.startNotes.set(id, RESTORED_AT_START);
                    else if (repaired === "unrepaired")
                        this.startNotes.set(id, UNREPAIRED_AT_START);
                }
                catch {
                    // A folder that cannot be read is looked at again by the next update of that tool.
                }
            }
        }
    }
    /** Resolves when the start-up repair has run. */
    whenRepaired() {
        return this.startupRepair;
    }
    /** Whether an update is at a point that a terminal start must wait for: from the moment an update that
     *  needs its CLI free is asked for, through its check that nothing runs the CLI, to the end of the
     *  replacing. A tool that is updated while in use, and the download of any tool, do not count:
     *  nothing live is half written then. */
    holdsStarts() {
        return this.replacing;
    }
    onRunComplete(listener) {
        this.runCompleteListeners.add(listener);
        return () => {
            this.runCompleteListeners.delete(listener);
        };
    }
    isUpdateRunning() {
        return this.activeJob !== null;
    }
    markUncertainStart() {
        this.uncertainStart = true;
    }
    setUncertainStart(uncertain) {
        if (uncertain) {
            this.uncertainStart = true;
        }
    }
    hasUncertainStart() {
        return this.uncertainStart;
    }
    incrementInFlightStarts() {
        this.inFlightPtyStarts++;
    }
    decrementInFlightStarts() {
        this.inFlightPtyStarts = Math.max(0, this.inFlightPtyStarts - 1);
    }
    getInFlightStarts() {
        return this.inFlightPtyStarts;
    }
    // -------------------------------------------------------------------------
    // The note that lets a restarted Bridge say an armed update was dropped
    // -------------------------------------------------------------------------
    readArmedNote() {
        const path = this.deps.armedNotePath;
        if (!path)
            return [];
        try {
            const parsed = JSON.parse(readFileSync(path, "utf8"));
            const ids = parsed?.armed;
            return Array.isArray(ids) ? ids.filter((id) => ALL_CLI_IDS.includes(id)) : [];
        }
        catch {
            return [];
        }
    }
    /** Written whenever the armed set changes. A Bridge that stops with an update armed leaves the note behind. */
    writeArmedNote() {
        const path = this.deps.armedNotePath;
        if (!path)
            return;
        try {
            if (this.armed.size === 0)
                rmSync(path, { force: true });
            else
                writeFileSync(path, JSON.stringify({ armed: [...this.armed.keys()] }), "utf8");
        }
        catch {
            // Without the note a restart only loses the line that says the update was dropped.
        }
    }
    // -------------------------------------------------------------------------
    // Holds
    // -------------------------------------------------------------------------
    holdCli(id, reason) {
        this.held.add(id);
        this.cliUse.hold(id, reason);
    }
    releaseCli(id) {
        if (!this.held.delete(id))
            return;
        this.cliUse.release(id);
    }
    // -------------------------------------------------------------------------
    // Reading what is running
    // -------------------------------------------------------------------------
    async getSessions() {
        try {
            if (this.deps.listSessions) {
                return await this.deps.listSessions();
            }
            const live = await fetchLiveRuntimeSessions(this.deps.termhostOrigin, this.deps.token, fetch, 5000, true);
            if (!live)
                return null;
            const counts = new Map();
            const folders = new Map();
            for (const { harness, folder } of live) {
                counts.set(harness, (counts.get(harness) ?? 0) + 1);
                if (folder)
                    folders.set(harness, [...(folders.get(harness) ?? []), folder]);
            }
            this.tileFolders = folders;
            return counts;
        }
        catch {
            return null;
        }
    }
    resolveExternalProcessScanner() {
        return (this.deps.externalProcessScanner ??
            (this.deps.platform === "win32"
                ? createDefaultExternalProcessScanner(this.deps.runner, this.deps.env)
                : undefined));
    }
    ownRoots() {
        return this.deps.ownProcessRoots?.() ?? this.cliUse.ownProcessRoots();
    }
    env() {
        return this.deps.env ?? process.env;
    }
    async museLockPresent() {
        const localappdata = this.env().LOCALAPPDATA;
        if (!localappdata)
            return false;
        try {
            return await checkPathExists(this.deps.fs, join(localappdata, "Programs", "muse", ".muse-update-lock"));
        }
        catch {
            return true;
        }
    }
    /** One look at everything outside Meridian's own work that can stop an update of these CLIs. */
    async inspect(ids, signal) {
        const sessions = await this.getSessions();
        const free = sessions !== null && ids.some((id) => (sessions.get(id) ?? 0) === 0);
        const scanner = free ? this.resolveExternalProcessScanner() : undefined;
        let procs;
        if (scanner) {
            try {
                procs = await scanner(signal);
            }
            catch {
                procs = null;
            }
        }
        const museLocked = free && ids.includes("muse") && (sessions.get("muse") ?? 0) === 0
            ? await this.museLockPresent()
            : false;
        return { sessions, procs, museLocked };
    }
    /** What outside Meridian's own work an update of this CLI has to wait for, or null when nothing. */
    blockFor(id, { sessions, procs, museLocked }) {
        const name = CLI_DISPLAY_NAMES[id];
        const unknown = (said, activeSessions) => ({ ...blockerTexts({ kind: "unknown" }, name, said), blocker: { kind: "unknown" }, activeSessions });
        if (sessions === null)
            return unknown(TILE_CHECK_FAILED, null);
        const live = sessions.get(id) ?? 0;
        if (live > 0)
            return { ...tileBlock(live, this.tileFolders.get(id)), activeSessions: live };
        if (procs === null)
            return unknown(PROCESS_CHECK_FAILED, 0);
        if (procs) {
            const outside = findCliProcesses(id, procs, this.env(), this.ownRoots()).outside[0];
            if (outside) {
                const blocker = outsideBlocker(id, outside, procs, this.env());
                return { ...blockerTexts(blocker, name, PROCESS_CHECK_FAILED), blocker, activeSessions: 0 };
            }
        }
        if (id === "muse" && museLocked)
            return unknown(MUSE_LOCKED, 0);
        return null;
    }
    /** Whether an update of this row needs the CLI free. A tool that is swapped does not. */
    needsFree(id, row = this.cachedSnapshot?.rows.find((r) => r.id === id)) {
        return row && row.installation !== null ? row.whileInUse !== true : !updatesWhileInUse(id);
    }
    // -------------------------------------------------------------------------
    // Rows
    // -------------------------------------------------------------------------
    /** Settles a row's state from what is known about it and its open tiles. What Meridian's own chats and
     *  reviews are doing is added when the snapshot is read (`view`), because it changes by the second. */
    formatRow(row, liveSessions) {
        let state = row.state === "waiting" ? "ready" : row.state;
        let detail = row.detail;
        let blocker;
        // What uses the CLI matters only to an update that needs it free.
        const needsFree = row.whileInUse !== true;
        const settled = state === "ready" || state === "current" || state === "busy";
        if (row.updateAvailable === false && (settled || state === "updated")) {
            // Nothing to install: whatever is running, the row says so and offers no update.
            if (settled) {
                state = "current";
                detail = "Up to date";
            }
        }
        else if (state === "ready" || state === "current" || state === "updated") {
            if (state === "current" && row.updateAvailable === true)
                state = "ready";
            let inUse = null;
            if (needsFree && liveSessions !== null && liveSessions > 0) {
                ({ inUse, blocker } = tileBlock(liveSessions, this.tileFolders.get(row.id)));
            }
            else if (needsFree && liveSessions === null && row.updateAvailable === true) {
                blocker = { kind: "unknown" };
                inUse = TILE_CHECK_FAILED;
            }
            else if (needsFree && row.blocker) {
                blocker = row.blocker;
                inUse = blockerTexts(blocker, row.name, PROCESS_CHECK_FAILED).inUse;
            }
            if (state !== "updated") {
                // Said as a fact, with what happens on Update: never an instruction to close something.
                if (inUse)
                    detail = `${inUse} ${WAITS_FOR_FREE}`;
                // What detection said stays (a migration names its target); only a stale "in use" line is replaced.
                else if (row.updateAvailable === true) {
                    detail = !needsFree ? KEEPS_OLD_VERSION : detail.endsWith(WAITS_FOR_FREE) ? "Ready to update" : detail;
                }
                else if (state === "ready" && row.updateAvailable === undefined)
                    detail = "Latest version unknown";
            }
        }
        // An update is offered whenever there is one to install. What is running decides only whether it
        // starts at once or waits, which the row says.
        const canUpdate = row.updateAvailable === true && row.installation !== null &&
            (state === "ready" || state === "updated" || state === "failed");
        return {
            id: row.id,
            name: row.name,
            version: row.version,
            previousVersion: row.previousVersion,
            ...(row.latestVersion !== undefined ? { latestVersion: row.latestVersion } : {}),
            ...(row.updateAvailable !== undefined ? { updateAvailable: row.updateAvailable } : {}),
            installation: row.installation,
            state,
            detail,
            canUpdate,
            activeSessions: liveSessions,
            ...(blocker ? { blocker } : {}),
            ...(row.whileInUse ? { whileInUse: true } : {}),
        };
    }
    /** A row as it is shown: the settled row, with what Meridian itself is running on the CLI right now. */
    shown(row) {
        const armed = this.armed.get(row.id);
        if (armed) {
            const { blocker: _blocker, ...rest } = row;
            const waiting = armed.waitingFor ?? waitingText(this.cliUse.usage(row.id), this.cliUse.waitingStarts(row.id));
            return {
                ...rest,
                state: "waiting",
                detail: armed.staged ? `Version ${armed.staged.version} is downloaded and checked. ${waiting}` : waiting,
                canUpdate: false,
                ...(armed.blocker ? { blocker: armed.blocker } : {}),
            };
        }
        const note = this.startNotes.get(row.id);
        if (!row.canUpdate) {
            // What the last stop of the Bridge did to this CLI is said on a row that offers no update too: an
            // installation that could not be put back reads as missing or unsupported, which is exactly when
            // the person needs to be told what to do.
            if (!note || row.state === "running" || row.state === "queued")
                return row;
            return note === UNREPAIRED_AT_START ? { ...row, state: "failed", detail: note } : { ...row, detail: note };
        }
        // A tool that is swapped needs nothing of what runs on it: its row never changes with that.
        if (row.whileInUse)
            return note ? { ...row, detail: note } : row;
        const usage = this.cliUse.usage(row.id);
        if (runningWork(usage) > 0) {
            // One click arms the update, which runs when these have finished.
            const said = row.state === "failed" ? row.detail : usageText(usage);
            return { ...row, whenFree: true, detail: note ? `${note} ${usageText(usage)}` : said };
        }
        if (note)
            return { ...row, ...(row.blocker ? { whenFree: true } : {}), detail: note };
        if (row.blocker)
            return { ...row, whenFree: true };
        if (usage.idle > 0 && row.state !== "failed") {
            return {
                ...row,
                detail: `${usageText(usage)} ${usage.idle === 1 ? "It is" : "They are"} closed for the update and ${usage.idle === 1 ? "resumes" : "resume"} on the next message.`,
            };
        }
        return row;
    }
    view(snapshot) {
        return { ...snapshot, rows: snapshot.rows.map((row) => this.shown(row)) };
    }
    patchRow(id, patch) {
        if (!this.cachedSnapshot)
            return;
        const rows = this.cachedSnapshot.rows.map((r) => {
            if (r.id !== id)
                return r;
            const { blocker: _blocker, ...rest } = r;
            const { blocker, ...changes } = patch;
            // A row keeps a blocker only when this change names one.
            return { ...rest, ...changes, ...(blocker ? { blocker } : {}) };
        });
        this.cachedSnapshot = { ...this.cachedSnapshot, rows };
        this.snapshotGeneration++;
    }
    async fetchLatestVersionsForRows(rows, signal) {
        const latestByCli = new Map();
        if (!this.deps.fetchLatestVersion)
            return latestByCli;
        const fetchLatest = this.deps.fetchLatestVersion;
        await Promise.all(rows.map(async (r) => {
            const pkgName = CLI_NPM_PACKAGES[r.id];
            if (!pkgName || r.version === null || r.state === "missing")
                return;
            try {
                const latest = await fetchLatest(pkgName, signal);
                latestByCli.set(r.id, latest);
            }
            catch {
                latestByCli.set(r.id, null);
            }
        }));
        return latestByCli;
    }
    mergeLatestVersion(row, existingLatest, existingAvailable, latestByCli) {
        const fetchedLatest = latestByCli.get(row.id);
        // Preserve a previously known latestVersion when a transient registry lookup returns null.
        const latestVersion = fetchedLatest === null ? existingLatest ?? null : fetchedLatest ?? existingLatest;
        if (latestVersion !== undefined) {
            if (!latestVersion || !row.version)
                return { latestVersion };
            return { latestVersion, updateAvailable: isNewerVersion(row.version, latestVersion) };
        }
        if (existingAvailable !== undefined) {
            return { updateAvailable: existingAvailable };
        }
        return {};
    }
    async refreshLatestVersions() {
        if (this.inFlightLatestCheck) {
            return this.inFlightLatestCheck;
        }
        const base = this.cachedSnapshot;
        if (!base || !this.deps.fetchLatestVersion || this.isUpdateRunning() || this.isClosed) {
            return base;
        }
        const gen = this.snapshotGeneration;
        const abortController = new AbortController();
        const checkPromise = (async () => {
            try {
                const latestByCli = await this.fetchLatestVersionsForRows(base.rows, abortController.signal);
                const nowMs = this.now();
                if (this.snapshotGeneration !== gen || this.activeJob !== null || !this.cachedSnapshot) {
                    return this.cachedSnapshot ?? base;
                }
                const rows = this.cachedSnapshot.rows.map((r) => {
                    const merged = this.mergeLatestVersion(r, r.latestVersion, r.updateAvailable, latestByCli);
                    const newlyAvailable = merged.updateAvailable && !r.updateAvailable &&
                        (r.state === "ready" || r.state === "current");
                    return this.formatRow({
                        ...r, ...merged, detail: newlyAvailable ? "Ready to update" : r.detail,
                    }, r.activeSessions);
                });
                const updated = {
                    ...this.cachedSnapshot,
                    rows,
                };
                this.cachedSnapshot = updated;
                this.latestCheckedAtMs = nowMs;
                return updated;
            }
            finally {
                this.inFlightLatestCheck = null;
            }
        })();
        this.inFlightLatestCheck = checkPromise;
        return checkPromise;
    }
    /** Looks again at every row that said something outside Meridian's own work was using its CLI. */
    async recheckBusyRows() {
        if (this.inFlightBusyCheck) {
            return this.inFlightBusyCheck;
        }
        const base = this.cachedSnapshot;
        if (!base || this.isUpdateRunning() || this.inFlightRefresh || this.isClosed) {
            return base;
        }
        const busyRows = base.rows.filter((r) => r.state === "busy" || r.blocker);
        if (busyRows.length === 0) {
            return base;
        }
        const gen = this.snapshotGeneration;
        const abortController = new AbortController();
        this.activeBusyCheckAbortController = abortController;
        const checkPromise = (async () => {
            try {
                const inspection = await this.inspect(busyRows.map((r) => r.id), abortController.signal);
                this.lastBusyCheckAtMs = this.now();
                if (this.snapshotGeneration !== gen || this.activeJob !== null || !this.cachedSnapshot) {
                    return this.cachedSnapshot ?? base;
                }
                const rows = this.cachedSnapshot.rows.map((r) => {
                    if (r.state !== "busy" && !r.blocker)
                        return r;
                    const block = this.blockFor(r.id, inspection);
                    if (r.installation === null)
                        return { ...r, activeSessions: block?.activeSessions ?? 0 };
                    const { blocker: _blocker, ...rest } = r;
                    const base = r.state === "busy" ? { ...rest, state: "ready", detail: "Ready to update" } : rest;
                    const formatted = this.formatRow({ ...base, ...(block ? { blocker: block.blocker } : {}) }, block ? block.activeSessions : 0);
                    // The block's own words: a tile is named with its folder, Muse's lock by name.
                    return block && formatted.blocker ? { ...formatted, detail: `${block.inUse} ${WAITS_FOR_FREE}` } : formatted;
                });
                const updated = {
                    ...this.cachedSnapshot,
                    rows,
                };
                this.cachedSnapshot = updated;
                return updated;
            }
            finally {
                this.inFlightBusyCheck = null;
                if (this.activeBusyCheckAbortController === abortController) {
                    this.activeBusyCheckAbortController = null;
                }
            }
        })();
        this.inFlightBusyCheck = checkPromise;
        return checkPromise;
    }
    async getSnapshot() {
        if (this.cachedSnapshot) {
            if (!this.isUpdateRunning() && !this.inFlightRefresh && !this.isClosed) {
                if (this.deps.fetchLatestVersion &&
                    (this.latestCheckedAtMs === null || this.now() - this.latestCheckedAtMs >= this.latestVersionTtlMs)) {
                    await this.refreshLatestVersions();
                }
                // A page that follows an armed update reads every few seconds; the process list is not read that often.
                const minGap = this.deps.busyRecheckMinMs ?? 0;
                const due = this.lastBusyCheckAtMs === null || this.now() - this.lastBusyCheckAtMs >= minGap;
                if (due && this.cachedSnapshot?.rows.some((r) => r.state === "busy" || r.blocker)) {
                    return this.view(await this.recheckBusyRows());
                }
            }
            return this.view(this.cachedSnapshot);
        }
        if (this.inFlightRefresh) {
            return this.view(await this.inFlightRefresh);
        }
        return this.reload();
    }
    /** A fresh look the person asked for (Recheck, Refresh versions). */
    async refresh() {
        // They have now seen what there was to see about an update a restart dropped or undid.
        if (!this.isClosed && !this.isUpdateRunning())
            this.startNotes.clear();
        return this.reload();
    }
    async reload() {
        if (this.isClosed) {
            const err = new Error("Server is shutting down.");
            err.status = 503;
            err.code = "shutting_down";
            throw err;
        }
        if (this.isUpdateRunning()) {
            const err = new Error("CLI update is in progress.");
            err.status = 409;
            err.code = "cli_update_in_progress";
            throw err;
        }
        if (this.inFlightRefresh) {
            return this.view(await this.inFlightRefresh);
        }
        const gen = this.snapshotGeneration;
        const abortController = new AbortController();
        this.activeRefreshAbortController = abortController;
        let refreshPromise;
        refreshPromise = (async () => {
            try {
                // A swap a stopped Bridge left half done is put back first: the installation is read as it
                // will be used, and what the repair did is on the row from the first reading.
                await this.startupRepair;
                const detectFn = this.deps.detectInstalledClis ?? defaultDetectInstalledClis;
                const rawRows = await detectFn({
                    ...this.deps,
                    ownProcessRoots: () => this.ownRoots(),
                    signal: abortController.signal,
                });
                const sessions = await this.getSessions();
                const latestByCli = await this.fetchLatestVersionsForRows(rawRows, abortController.signal);
                const nowMs = this.now();
                this.lastBusyCheckAtMs = nowMs;
                const rows = rawRows.map((r) => {
                    const live = sessions ? (sessions.get(r.id) ?? 0) : null;
                    // Preserve previousVersion if already known in cache
                    const existing = this.cachedSnapshot?.rows.find((cached) => cached.id === r.id);
                    const mergedLatest = this.mergeLatestVersion(r, existing?.latestVersion, existing?.updateAvailable, latestByCli);
                    const baseRow = {
                        ...r,
                        previousVersion: existing?.previousVersion ?? null,
                        ...mergedLatest,
                    };
                    return this.formatRow(baseRow, live);
                });
                const snapshot = {
                    schema: "meridian-cli-updates/v1",
                    checkedAt: new Date(nowMs).toISOString(),
                    running: false,
                    jobId: this.cachedSnapshot?.jobId ?? null,
                    startedAt: this.cachedSnapshot?.startedAt ?? null,
                    finishedAt: this.cachedSnapshot?.finishedAt ?? null,
                    rows,
                    error: null,
                };
                // Fence stale commits!
                if (this.snapshotGeneration === gen && this.activeJob === null) {
                    this.cachedSnapshot = snapshot;
                    if (this.deps.fetchLatestVersion) {
                        this.latestCheckedAtMs = nowMs;
                    }
                }
                return snapshot;
            }
            finally {
                this.inFlightRefresh = null;
                if (this.activeRefreshAbortController === abortController) {
                    this.activeRefreshAbortController = null;
                }
            }
        })();
        this.inFlightRefresh = refreshPromise;
        return this.view(await refreshPromise);
    }
    // -------------------------------------------------------------------------
    // Starting, arming and cancelling
    // -------------------------------------------------------------------------
    /** Why no update may start right now, or null. A terminal that is being started matters only to an
     *  update that needs its CLI free (`needsFree`). */
    startRefusal(needsFree = true) {
        if (this.isClosed) {
            return { status: 503, error: "Server is shutting down.", code: "shutting_down" };
        }
        if (this.isUpdateRunning()) {
            return { status: 409, error: "CLI update is already in progress.", code: "cli_update_in_progress" };
        }
        if (this.inFlightRefresh) {
            return { status: 409, error: "CLI discovery is in progress; retry.", code: "refresh_in_progress" };
        }
        if (!needsFree)
            return null;
        if (this.inFlightPtyStarts > 0) {
            return { status: 409, error: "Terminal launch is in progress; retry.", code: "pty_start_in_progress" };
        }
        if (this.uncertainStart) {
            return {
                status: 409,
                error: "Ambiguous PTY start outcome pending; updates blocked until Bridge restart.",
                code: "pty_start_uncertain",
            };
        }
        return null;
    }
    /** Whether an update of this row is worth holding new turns for until Meridian's running work ends. */
    worthWaitingFor(row) {
        return Boolean(row && row.installation !== null && row.updateAvailable !== false &&
            (row.state === "ready" || row.state === "current" || row.state === "updated" || row.state === "failed"));
    }
    /**
     * Starts updating the given CLIs. A CLI that is swapped while in use starts at once and holds nothing.
     * For one that needs to be free, no new turn starts on it from this call on: the hold is placed before
     * anything is checked, so nothing can start between the last check and the updater. With Meridian's own
     * replies, plan steps or reviews running it is armed and updates when they have finished; anything
     * else that uses it is found by the update itself, which then waits the same way.
     */
    startUpdate(ids) {
        const targetIds = ids && ids.length > 0 ? [...ids] : [...ALL_CLI_IDS];
        const refusal = this.startRefusal(targetIds.some((id) => this.needsFree(id)));
        if (refusal)
            return { ok: false, ...refusal };
        const now = [];
        for (const id of targetIds) {
            this.startNotes.delete(id);
            if (this.armed.has(id))
                continue;
            if (!this.needsFree(id)) {
                now.push(id);
                continue;
            }
            this.holdCli(id, "waiting");
            const row = this.cachedSnapshot?.rows.find((r) => r.id === id);
            if (runningWork(this.cliUse.usage(id)) > 0 && this.worthWaitingFor(row))
                this.arm(id, { waitingFor: null });
            else
                now.push(id);
        }
        this.writeArmedNote();
        this.scheduleArmedCheck();
        if (now.length === 0) {
            this.snapshotGeneration++;
            const snapshot = this.cachedSnapshot ?? this.emptySnapshot(new Date().toISOString());
            this.cachedSnapshot = snapshot;
            return { ok: true, status: 202, snapshot: this.view(snapshot) };
        }
        return { ok: true, status: 202, snapshot: this.view(this.launchJob(now)) };
    }
    /** Makes an update wait for its CLI. Its staged copy, when it has one, is kept for the swap. */
    arm(id, wait) {
        const staged = wait.staged ?? this.armed.get(id)?.staged;
        this.armed.set(id, { waitingFor: wait.waitingFor, blocker: wait.blocker, staged, checkedAt: this.now() });
    }
    /** Stops waiting for the given CLIs (all armed ones when none are named). Held turns start at once,
     *  and a version that was downloaded for the swap is thrown away. */
    cancelWaiting(ids) {
        for (const id of ids && ids.length > 0 ? ids : [...this.armed.keys()]) {
            this.startNotes.delete(id);
            const armed = this.armed.get(id);
            if (!armed)
                continue;
            this.armed.delete(id);
            if (armed.staged)
                this.steps.discard(armed.staged.spec, id);
            this.releaseCli(id);
        }
        this.writeArmedNote();
        this.snapshotGeneration++;
        const snapshot = this.cachedSnapshot ?? this.emptySnapshot(new Date().toISOString());
        this.cachedSnapshot = snapshot;
        return this.view(snapshot);
    }
    scheduleArmedCheck() {
        if (this.armedTimer || this.armed.size === 0 || this.isClosed)
            return;
        this.armedTimer = setTimeout(() => {
            this.armedTimer = null;
            this.checkArmed();
            this.scheduleArmedCheck();
        }, this.deps.waitPollMs ?? DEFAULT_WAIT_POLL_MS);
        this.armedTimer.unref?.();
    }
    /** Looks whether an armed CLI has come free, and starts its update when it has. One look at a time. */
    checkArmed() {
        if (this.isClosed || this.armedCheck)
            return;
        this.armedCheck = this.lookAtArmed().catch(() => {
            // The next look tries again.
        }).finally(() => {
            this.armedCheck = null;
        });
    }
    /**
     * Starts the update of the first armed CLI that is free. What Meridian does not close (a terminal tile,
     * an outside program) is looked at first, at most every few seconds, and while one of those is in the
     * way no turn of Meridian's own is held: only the person can close it, and their work goes on meanwhile.
     * With nothing of that kind left, new turns are held and the update runs when the running ones end.
     */
    async lookAtArmed() {
        for (const [id, armed] of [...this.armed]) {
            if (this.isClosed || this.activeJob)
                return;
            if (this.armed.get(id) !== armed)
                continue;
            if (armed.waitingFor === null && runningWork(this.cliUse.usage(id)) > 0) {
                // Meridian's own work is still running: there is nothing to look for yet, and new turns stay held.
                this.holdCli(id, "waiting");
                continue;
            }
            // The process list is read at most every few seconds for a wait.
            const scanGap = this.deps.armedScanMs ?? DEFAULT_ARMED_SCAN_MS;
            if (armed.waitingFor !== null && this.now() - armed.checkedAt < scanGap)
                continue;
            const block = this.blockFor(id, await this.inspect([id], undefined));
            if (this.isClosed || this.activeJob)
                return;
            if (this.armed.get(id) !== armed)
                continue;
            armed.checkedAt = this.now();
            if (block) {
                armed.waitingFor = block.waiting;
                armed.blocker = block.blocker;
                this.releaseCli(id);
                continue;
            }
            armed.waitingFor = null;
            armed.blocker = undefined;
            this.holdCli(id, "waiting");
            // A chat that has finished its reply is idle now, and is closed like any idle chat.
            this.cliUse.closeIdle(id);
            if (runningWork(this.cliUse.usage(id)) > 0)
                continue;
            const refusal = this.startRefusal();
            if (refusal?.code === "pty_start_uncertain") {
                // Nothing clears this before a restart, so the turns are let go instead of held for good.
                this.armed.delete(id);
                if (armed.staged)
                    this.steps.discard(armed.staged.spec, id);
                this.releaseCli(id);
                this.writeArmedNote();
                this.patchRow(id, { state: "failed", detail: "The update could not start: a terminal's start is unconfirmed. Restart the Bridge, then update.", canUpdate: false });
                continue;
            }
            if (refusal)
                return;
            this.armed.delete(id);
            this.writeArmedNote();
            this.launchJob([id], armed.staged);
            return;
        }
    }
    emptySnapshot(at) {
        return {
            schema: "meridian-cli-updates/v1",
            checkedAt: at,
            running: false,
            jobId: null,
            startedAt: null,
            finishedAt: null,
            error: null,
            rows: ALL_CLI_IDS.map((id) => ({
                id,
                name: CLI_DISPLAY_NAMES[id],
                version: null,
                previousVersion: null,
                installation: null,
                state: "ready",
                detail: "Not yet checked",
                canUpdate: false,
                activeSessions: null,
            })),
        };
    }
    /** Runs the update of the given CLIs, one after another. `carried` is the staged copy an armed update of
     *  the one CLI given already made. */
    launchJob(targetIds, carried) {
        const jobId = randomUUID();
        const startedAt = new Date().toISOString();
        this.snapshotGeneration++;
        const baseline = this.cachedSnapshot ?? this.emptySnapshot(startedAt);
        const claimedRows = baseline.rows.map((r) => {
            if (targetIds.includes(r.id)) {
                const { blocker: _blocker, ...rest } = r;
                return {
                    ...rest,
                    state: "queued",
                    detail: "Queued for update",
                    canUpdate: false,
                };
            }
            return {
                ...r,
                canUpdate: false,
            };
        });
        const snapshot = {
            schema: "meridian-cli-updates/v1",
            checkedAt: baseline.checkedAt ?? startedAt,
            running: true,
            jobId,
            startedAt,
            finishedAt: null,
            rows: claimedRows,
            error: null,
        };
        this.cachedSnapshot = snapshot;
        // Set with the claim, so no terminal start slips in before the job's first step.
        this.replacing = targetIds.some((id) => this.needsFree(id));
        const abortController = new AbortController();
        const promise = this.runUpdateJob(targetIds, abortController.signal, carried)
            .catch(() => {
            // Detached promise error caught - prevents unhandled rejection
        })
            .finally(() => {
            // Whatever happened, no turn stays held for a CLI this job was given, unless its update now
            // waits for Meridian's own running work.
            for (const id of targetIds)
                this.releaseUnlessWaitingForOwn(id);
            this.replacing = false;
            this.activeJob = null;
            this.writeArmedNote();
            this.scheduleArmedCheck();
            if (!this.isClosed) {
                for (const listener of this.runCompleteListeners) {
                    try {
                        listener();
                    }
                    catch {
                        // Completion listeners must never break update teardown
                    }
                }
                this.checkArmed();
            }
        });
        this.activeJob = { jobId, abortController, promise };
        return snapshot;
    }
    async runUpdateCommand(command, step, signal) {
        if (signal.aborted)
            return `${step} was stopped because Meridian is closing.`;
        const result = await this.deps.runner(command.executable, command.args, {
            cwd: command.cwd,
            env: command.env,
            timeoutMs: command.timeoutMs,
            signal,
        });
        if (result.timedOut)
            return `${step} did not finish in ${Math.round(command.timeoutMs / 60_000)} minutes and was stopped.`;
        if (result.aborted)
            return `${step} was stopped because Meridian is closing.`;
        if (result.exitCode !== 0)
            return `${step} ended with an error (exit code ${result.exitCode}). Nothing else was changed.`;
        return null;
    }
    /** A CLI's hold ends with its job, except when the job armed it to wait for Meridian's own work. */
    releaseUnlessWaitingForOwn(id) {
        const armed = this.armed.get(id);
        if (armed && armed.waitingFor === null)
            return;
        this.releaseCli(id);
    }
    /** Waits until the Bridge has no process of this CLI left. False: one did not end in time. */
    async waitForOwnExit(id, signal) {
        const deadline = Date.now() + (this.deps.closeWaitMs ?? DEFAULT_CLOSE_WAIT_MS);
        while (this.cliUse.open(id) > 0) {
            if (signal.aborted || Date.now() >= deadline)
                return false;
            if (runningWork(this.cliUse.usage(id)) > 0)
                return false;
            this.cliUse.closeIdle(id);
            await new Promise((resolve) => setTimeout(resolve, 50));
        }
        return true;
    }
    /** The update of this CLI now waits for it to be free: its row is armed, with what it waits for. */
    waitFor(id, wait) {
        this.arm(id, wait);
        this.writeArmedNote();
        this.patchRow(id, { state: "ready", detail: "Ready to update", canUpdate: false });
    }
    /**
     * Makes sure nothing is running this CLI, right before its files are replaced. New turns are held
     * first, so nothing of Meridian's can start between this look and the updater; Meridian's idle chats are
     * closed; then everything Meridian does not close is looked for. Null: the CLI is free. Otherwise what
     * the update waits for. Nothing is ever stopped to make it free.
     */
    async waitReason(id, signal) {
        this.holdCli(id, "waiting");
        this.replacing = true;
        // A terminal whose start was let through a moment ago is not in the session list yet.
        if (this.inFlightPtyStarts > 0)
            return { waitingFor: "Waiting for a terminal that is being started." };
        this.cliUse.closeIdle(id);
        if (!(await this.waitForOwnExit(id, signal))) {
            if (signal.aborted)
                return "aborted";
            return runningWork(this.cliUse.usage(id)) > 0
                ? { waitingFor: null }
                : { waitingFor: "Waiting for a Meridian chat on this CLI to finish closing." };
        }
        let inspection = await this.inspect([id], signal);
        let block = this.blockFor(id, inspection);
        // A process Meridian started can take a moment to go after its chat has closed.
        for (let attempt = 0; !block && inspection.procs && attempt < OWN_EXIT_RECHECKS; attempt++) {
            if (findCliProcesses(id, inspection.procs, this.env(), this.ownRoots()).own.length === 0)
                break;
            if (attempt === OWN_EXIT_RECHECKS - 1) {
                return { waitingFor: "Waiting for a process Meridian started on this CLI to finish closing." };
            }
            await new Promise((resolve) => setTimeout(resolve, this.deps.waitPollMs ?? DEFAULT_WAIT_POLL_MS));
            if (signal.aborted)
                return "aborted";
            inspection = await this.inspect([id], signal);
            block = this.blockFor(id, inspection);
        }
        if (signal.aborted)
            return "aborted";
        return block ? { waitingFor: block.waiting, blocker: block.blocker } : null;
    }
    /**
     * Updates one CLI. It ends one of three ways, each written to the row: the update was made, it failed
     * with its reason, or it waits for the CLI to be free (armed, shown, and cancellable). It never ends on
     * a row that only says the CLI is in use.
     */
    async updateOne(id, signal, carried) {
        this.replacing = this.needsFree(id);
        await this.startupRepair;
        const detectFn = this.deps.detectCli ?? defaultDetectCli;
        this.patchRow(id, { state: "running", detail: "Updating...", canUpdate: false });
        const dropCarried = () => {
            if (carried)
                this.steps.discard(carried.spec, id);
        };
        const detected = await detectFn(id, {
            ...this.deps,
            ownProcessRoots: () => this.ownRoots(),
            signal,
        });
        if (signal.aborted)
            return;
        this.patchRow(id, {
            name: detected.name,
            version: detected.version ?? this.cachedSnapshot?.rows.find((r) => r.id === id)?.version ?? null,
            installation: detected.installation ?? this.cachedSnapshot?.rows.find((r) => r.id === id)?.installation ?? null,
        });
        if (detected.state === "busy") {
            // The CLI's own updater has it (Muse's lock): the update waits for that like for anything else.
            dropCarried();
            this.waitFor(id, {
                waitingFor: `${id === "muse" ? MUSE_LOCKED : `${detected.detail}.`} Checking again.`,
                blocker: { kind: "unknown" },
            });
            return;
        }
        if (detected.state !== "ready" || !detected.supported || !detected.updateCommand) {
            dropCarried();
            this.patchRow(id, { state: detected.state, detail: detected.detail, canUpdate: false });
            return;
        }
        if (detected.staged) {
            await this.updateBySwap(id, detected.staged, detected.version, signal, carried);
            return;
        }
        dropCarried();
        // The CLI's own updater replaces files in place, so the CLI has to be free.
        const wait = await this.waitReason(id, signal);
        if (wait === "aborted")
            return;
        if (wait) {
            this.waitFor(id, wait);
            return;
        }
        // From here the CLI's files are being replaced: what waits on the hold is told so.
        this.cliUse.hold(id, "updating");
        const previousVersion = detected.version;
        let failure;
        let postVersion;
        try {
            failure = await this.runUpdateCommand(detected.updateCommand, "The update", signal);
            if (!failure && detected.postinstallCommand) {
                failure = await this.runUpdateCommand(detected.postinstallCommand, "The step after the install", signal);
            }
            // The result is read from the installation again, never taken from the updater's word.
            postVersion = failure ? null : await detected.verifyPostUpdate({ ...this.deps, signal });
            if (!failure && postVersion !== null && detected.cleanupCommand) {
                failure = await this.runUpdateCommand(detected.cleanupCommand, "Removing the previous package", signal);
            }
            if (!failure && postVersion !== null && detected.linkCommand) {
                failure = await this.runUpdateCommand(detected.linkCommand, "Linking the command", signal);
            }
        }
        finally {
            this.replacing = false;
        }
        if (failure || postVersion === null) {
            this.patchRow(id, {
                state: "failed",
                detail: failure ?? "The update ran, but the installed version could not be read afterwards. Choose Recheck to see what is installed.",
                canUpdate: false,
            });
            return;
        }
        const isUpdated = previousVersion !== postVersion;
        const latest = this.cachedSnapshot?.rows.find((r) => r.id === id)?.latestVersion;
        this.patchRow(id, {
            version: postVersion,
            installation: detected.updatedInstallation ?? this.cachedSnapshot?.rows.find((r) => r.id === id)?.installation ?? null,
            previousVersion,
            ...(latest ? { updateAvailable: isNewerVersion(postVersion, latest) } : {}),
            state: isUpdated ? "updated" : "current",
            detail: isUpdated
                ? `Updated from ${previousVersion ?? "unknown"} to ${postVersion}`
                : `No version change observed (version ${postVersion})`,
            canUpdate: false,
        });
    }
    /**
     * Updates an npm tool by staging the version its row offered and swapping it in (cli-staged-update.ts).
     * Staging only reads the installation, so nothing is held for it. A tool that is one program file is
     * then swapped whatever is running: running sessions keep the old file. A tool whose running sessions
     * start helper programs later is swapped only when nothing runs it, and waits for that moment with the
     * staged copy kept, so the moment it needs is the swap alone.
     */
    async updateBySwap(id, spec, previousVersion, signal, carried) {
        const version = this.cachedSnapshot?.rows.find((r) => r.id === id)?.latestVersion ?? null;
        const fail = (detail) => this.patchRow(id, { state: "failed", detail, canUpdate: false });
        const deps = {
            runner: this.deps.runner,
            env: this.env(),
            signal,
            now: this.now,
            ...(this.deps.readSignatures ? { readSignatures: this.deps.readSignatures } : {}),
        };
        let staged = carried && carried.version === version && carried.fromVersion === previousVersion ? carried : undefined;
        if (carried && !staged)
            this.steps.discard(carried.spec, id);
        if (!version) {
            fail("The latest version is not known. Choose Refresh versions, then update.");
            return;
        }
        if (previousVersion && !isNewerVersion(previousVersion, version)) {
            if (staged)
                this.steps.discard(spec, id);
            this.patchRow(id, {
                updateAvailable: false,
                state: "current",
                detail: `No version change observed (version ${previousVersion})`,
                canUpdate: false,
            });
            return;
        }
        if (!staged) {
            this.patchRow(id, { state: "running", detail: `Downloading ${version}...`, canUpdate: false });
            // Only the staging folder is written to: terminals start as usual meanwhile.
            this.replacing = false;
            const result = await this.steps.stage(id, spec, version, previousVersion, deps);
            if (signal.aborted) {
                this.steps.discard(spec, id);
                return;
            }
            if (!result.ok) {
                fail(result.reason);
                return;
            }
            staged = result.staged;
        }
        if (!spec.whileInUse) {
            const wait = await this.waitReason(id, signal);
            if (wait === "aborted") {
                this.steps.discard(spec, id);
                return;
            }
            if (wait) {
                this.waitFor(id, { ...wait, staged });
                return;
            }
            this.cliUse.hold(id, "updating");
        }
        else {
            this.replacing = false;
        }
        this.patchRow(id, { state: "running", detail: "Updating...", canUpdate: false });
        let swapped;
        try {
            swapped = await this.steps.swap(staged, deps);
        }
        finally {
            this.replacing = false;
        }
        if (!swapped.ok) {
            fail(swapped.reason);
            return;
        }
        const latest = this.cachedSnapshot?.rows.find((r) => r.id === id)?.latestVersion;
        this.patchRow(id, {
            version: swapped.version,
            previousVersion,
            ...(latest ? { updateAvailable: isNewerVersion(swapped.version, latest) } : {}),
            state: "updated",
            detail: `Updated from ${previousVersion ?? "unknown"} to ${swapped.version}.` +
                (spec.whileInUse ? ` Running sessions keep ${previousVersion ?? "the old version"} until they are started again.` : ""),
            canUpdate: false,
        });
    }
    async runUpdateJob(targetIds, signal, carried) {
        try {
            const detectFn = this.deps.detectCli ?? defaultDetectCli;
            // 1. If snapshot rows are unpopulated (e.g. started without prior GET), populate them!
            for (const row of this.cachedSnapshot?.rows ?? []) {
                if (row.version === null && row.installation === null) {
                    try {
                        const d = await detectFn(row.id, {
                            ...this.deps,
                            ownProcessRoots: () => this.ownRoots(),
                            signal,
                        });
                        this.patchRow(row.id, {
                            name: d.name,
                            version: d.version,
                            installation: d.installation,
                            ...(targetIds.includes(row.id) ? {} : { state: d.state, detail: d.detail }),
                        });
                    }
                    catch {
                        this.patchRow(row.id, { state: "unsupported", detail: "Discovery failed", canUpdate: false });
                    }
                }
            }
            for (const id of targetIds) {
                if (signal.aborted) {
                    break;
                }
                try {
                    await this.updateOne(id, signal, carried);
                }
                catch {
                    this.patchRow(id, {
                        state: "failed",
                        detail: "The update stopped on an unexpected error. Choose Recheck to see what is installed.",
                        canUpdate: false,
                    });
                }
                finally {
                    // This CLI is done, whatever happened: its turns start now, not when the whole job ends.
                    this.replacing = false;
                    this.releaseUnlessWaitingForOwn(id);
                }
            }
        }
        finally {
            // Re-evaluate session safety & canUpdate for final snapshot
            let finalSessions = null;
            try {
                finalSessions = await this.getSessions();
            }
            catch {
                finalSessions = null;
            }
            if (this.cachedSnapshot) {
                const finishedAt = new Date().toISOString();
                const rows = this.cachedSnapshot.rows.map((r) => {
                    const live = finalSessions ? (finalSessions.get(r.id) ?? 0) : null;
                    let row = r;
                    if (row.state === "queued" || row.state === "running") {
                        row = {
                            ...row,
                            state: "failed",
                            detail: "The update was stopped before it finished. Choose Recheck to see what is installed.",
                        };
                    }
                    return this.formatRow(row, live);
                });
                this.cachedSnapshot = {
                    ...this.cachedSnapshot,
                    running: false,
                    finishedAt,
                    rows,
                };
                this.snapshotGeneration++;
            }
        }
    }
    async close() {
        this.isClosed = true;
        if (this.armedTimer) {
            clearTimeout(this.armedTimer);
            this.armedTimer = null;
        }
        // An armed update does not outlive the Bridge. Its note stays on disk, so the next start says so;
        // the turns it held are let go, and a version it had downloaded is thrown away.
        for (const [id, armed] of this.armed) {
            if (armed.staged)
                this.steps.discard(armed.staged.spec, id);
        }
        this.armed.clear();
        if (this.armedCheck) {
            try {
                await this.armedCheck;
            }
            catch {
                // Ignore
            }
        }
        if (this.activeRefreshAbortController) {
            this.activeRefreshAbortController.abort();
        }
        if (this.activeBusyCheckAbortController) {
            this.activeBusyCheckAbortController.abort();
        }
        if (this.activeJob) {
            this.activeJob.abortController.abort();
            try {
                await this.activeJob.promise;
            }
            catch {
                // Ignore
            }
        }
        for (const id of [...this.held])
            this.releaseCli(id);
        if (this.inFlightRefresh) {
            try {
                await this.inFlightRefresh;
            }
            catch {
                // Ignore
            }
        }
        if (this.inFlightBusyCheck) {
            try {
                await this.inFlightBusyCheck;
            }
            catch {
                // Ignore
            }
        }
    }
}
export function createProductionCliUpdatesManager(options) {
    const detectorDeps = resolveDetectorDeps({
        ...(options.nodePath ? { nodePath: options.nodePath } : {}),
        ...(options.runner ? { runner: options.runner } : {}),
    });
    return new CliUpdatesManager({
        ...detectorDeps,
        termhostOrigin: options.termhostOrigin,
        token: options.token,
        fetchLatestVersion: options.fetchLatestVersion ?? fetchNpmLatestVersion,
        // The page reads every few seconds while an update waits; the process list is read at most this often.
        busyRecheckMinMs: 10_000,
        repairAtStart: true,
        ...(options.listSessions ? { listSessions: options.listSessions } : {}),
        ...(options.cliUse ? { cliUse: options.cliUse } : {}),
        ...(options.armedNotePath ? { armedNotePath: options.armedNotePath } : {}),
    });
}
//# sourceMappingURL=cli-updates.js.map