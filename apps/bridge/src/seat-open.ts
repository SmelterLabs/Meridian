/**
 * `POST /seats/open`: open a registered seat the way the cockpit's Open does,
 * from the server (UI-9). The launch identity (profile, model, effort,
 * account, fast lane) is resolved here from the registry row, its project's
 * profile policy, the profiles store, the account list and policy, and
 * `seat-launch-prefs.json`, by the same `shared/seat-launch.js` rule the
 * cockpit runs, so a seat opened from the phone or `scripts/pm/open_seat.py`
 * lands on what a cockpit Open would.
 *
 * Body: `{ seatId, projectFolder?, overrides?: { profileId?, model?, effort?,
 * accountId?, fast? }, resume?: "latest" | <session id>, dryRun? }`.
 * `dryRun: true` returns the resolution and starts nothing (the cockpit's
 * Open and Restart use this, then start the tile themselves exactly as
 * before). Otherwise the seat starts through the registered `/pty/start`
 * path, with the same account injection and CLI-update guard as a cockpit
 * start, and the reply carries the session id. A registered start is
 * idempotent per seat: a seat that is already running answers `reused: true`.
 */
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import {
  normSeatFolder,
  resolveSeatOpen,
  type SeatLaunchAccount,
  type SeatLaunchAccountPolicy,
  type SeatLaunchProfile,
  type SeatLaunchPrefs,
  type SeatLaunchRules,
  type SeatLaunchWorker,
  type SeatOpenIdentity,
  type SeatOpenOverrides,
} from "../../../shared/seat-launch.js";
import { readBodyBuffer, sendJson } from "./http-util.js";
import {
  legacyModelUpgrade,
  legacyModelUpgradeAnyHarness,
  MODEL_DEFAULTS_BASELINE,
  MODEL_DEFAULTS_HARNESSES,
  type ModelDefaultsHarness,
} from "./model-defaults-policy.js";

const MAX_SEAT_OPEN_BODY_BYTES = 16 * 1024;
const MAX_ID_CHARS = 256;
const DEFAULT_GRID = { rows: 24, cols: 80 } as const;
const OVERRIDE_KEYS = ["profileId", "model", "effort", "accountId", "fast"] as const;
const BODY_KEYS = ["seatId", "projectFolder", "overrides", "resume", "dryRun"] as const;

/** The Bridge's rules for the shared resolver, from the same shared tables the cockpit reads. */
export const BRIDGE_SEAT_LAUNCH_RULES: SeatLaunchRules = {
  isOpenableHarness: (harness) => (MODEL_DEFAULTS_HARNESSES as readonly string[]).includes(harness),
  normalizeModel: (harness, model) => {
    const named = typeof harness === "string" ? harness.trim() : "";
    return named ? legacyModelUpgrade(named, model) : legacyModelUpgradeAnyHarness(model);
  },
  defaultEffort: (harness) =>
    MODEL_DEFAULTS_BASELINE[harness as ModelDefaultsHarness]?.worker.effort,
};

export interface SeatOpenRequest {
  readonly seatId: string;
  readonly projectFolder?: string;
  readonly overrides: SeatOpenOverrides;
  readonly resume?: string;
  readonly dryRun: boolean;
}

export interface RuntimeStartReply {
  readonly status: number;
  readonly body: unknown;
}

export interface SeatOpenDeps {
  /** Project registry rows (each with `folder`, `workers[]` and its profile policy). */
  readonly readRegistry: () => Promise<readonly Record<string, unknown>[]>;
  /** The profiles the cockpit's GET /profiles serves. */
  readonly loadProfiles: () => Promise<readonly SeatLaunchProfile[]>;
  readonly loadAccounts: () => Promise<readonly SeatLaunchAccount[]>;
  readonly loadAccountPolicy: () => Promise<SeatLaunchAccountPolicy | null>;
  readonly loadPrefs: () => Promise<SeatLaunchPrefs>;
  /** Start through the registered `/pty/start` path; only called when not a dry run. */
  readonly startPty: (body: Record<string, unknown>) => Promise<RuntimeStartReply>;
  readonly newSessionId?: () => string;
}

export class SeatOpenError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "SeatOpenError";
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function boundedString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.length > MAX_ID_CHARS) {
    throw new SeatOpenError(400, "bad_request", `${field} must be a string of at most ${MAX_ID_CHARS} characters.`);
  }
  return value.trim() || undefined;
}

export function parseSeatOpenRequest(raw: unknown): SeatOpenRequest {
  if (!isPlainObject(raw)) throw new SeatOpenError(400, "bad_request", "Body must be a JSON object.");
  for (const key of Object.keys(raw)) {
    if (!(BODY_KEYS as readonly string[]).includes(key)) {
      throw new SeatOpenError(400, "bad_request", `Unknown field "${key}".`);
    }
  }
  const seatId = boundedString(raw.seatId, "seatId");
  if (!seatId) throw new SeatOpenError(400, "bad_request", "seatId is required.");
  const projectFolder = raw.projectFolder === undefined ? undefined : boundedString(raw.projectFolder, "projectFolder");
  const resume = boundedString(raw.resume, "resume");
  if (raw.dryRun !== undefined && typeof raw.dryRun !== "boolean") {
    throw new SeatOpenError(400, "bad_request", "dryRun must be a boolean.");
  }
  const overrides: { -readonly [K in keyof SeatOpenOverrides]: SeatOpenOverrides[K] } = {};
  if (raw.overrides !== undefined) {
    if (!isPlainObject(raw.overrides)) throw new SeatOpenError(400, "bad_request", "overrides must be an object.");
    for (const [key, value] of Object.entries(raw.overrides)) {
      if (!(OVERRIDE_KEYS as readonly string[]).includes(key)) {
        throw new SeatOpenError(400, "bad_request", `Unknown override "${key}".`);
      }
      if (key === "fast") {
        if (value !== null && typeof value !== "boolean") {
          throw new SeatOpenError(400, "bad_request", "overrides.fast must be a boolean.");
        }
        if (typeof value === "boolean") overrides.fast = value;
        continue;
      }
      const text = boundedString(value, `overrides.${key}`);
      if (text) overrides[key as Exclude<(typeof OVERRIDE_KEYS)[number], "fast">] = text;
    }
  }
  return {
    seatId,
    ...(projectFolder ? { projectFolder } : {}),
    overrides,
    ...(resume ? { resume } : {}),
    dryRun: raw.dryRun === true,
  };
}

interface FoundSeat {
  readonly project: Record<string, unknown>;
  readonly projectFolder: string;
  readonly worker: SeatLaunchWorker;
}

function findSeat(rows: readonly Record<string, unknown>[], request: SeatOpenRequest): FoundSeat {
  const wantedProject = request.projectFolder ? normSeatFolder(request.projectFolder) : null;
  const hits: FoundSeat[] = [];
  for (const project of rows) {
    const projectFolder = typeof project.folder === "string" ? project.folder : "";
    if (wantedProject && normSeatFolder(projectFolder) !== wantedProject) continue;
    const workers = Array.isArray(project.workers) ? project.workers : [];
    for (const worker of workers) {
      if (isPlainObject(worker) && worker.id === request.seatId) {
        hits.push({ project, projectFolder, worker: worker as SeatLaunchWorker });
      }
    }
  }
  if (hits.length === 0) {
    throw new SeatOpenError(404, "seat_not_found", `No registered seat "${request.seatId}"${request.projectFolder ? ` in ${request.projectFolder}` : ""}.`);
  }
  if (hits.length > 1) {
    throw new SeatOpenError(409, "seat_ambiguous", `Seat id "${request.seatId}" is registered in more than one project; pass projectFolder.`);
  }
  return hits[0]!;
}

/** The cockpit's refusal sentences, so a server Open says what a cockpit Open says. */
function notOpenableMessage(worker: SeatLaunchWorker): string {
  const configured = [worker.harness, worker.model]
    .map((part) => (typeof part === "string" ? part.trim() : ""))
    .filter(Boolean)
    .join(" · ");
  return configured
    ? `Meridian could not open this worker: its row says ${configured}, and the store has no worker profile for that harness to open it on.`
    : "This seat has no harness on its row, so there is nothing to open it as.";
}

export interface SeatOpenResult {
  readonly dryRun: boolean;
  readonly seat: { readonly projectFolder: string; readonly seatId: string; readonly folder: string };
  readonly launch: SeatOpenIdentity;
  readonly resume: string;
  readonly sessionId?: string;
  readonly reused?: boolean;
  readonly generation?: string;
}

/** The registered `/pty/start` body a cockpit tile sends for this identity (snake_case wire). */
export function ptyStartBodyFor(
  sessionId: string,
  seat: SeatOpenResult["seat"],
  launch: SeatOpenIdentity,
  resume: string,
): Record<string, unknown> {
  return {
    id: sessionId,
    program: launch.harness,
    cwd: seat.folder,
    model: launch.model ?? "",
    effort: launch.effort ?? "",
    permission_mode: "",
    resume,
    ...(launch.profileId ? { profile_id: launch.profileId } : {}),
    ...(launch.accountId ? { account_id: launch.accountId } : {}),
    fast: launch.fast,
    rows: DEFAULT_GRID.rows,
    cols: DEFAULT_GRID.cols,
    kickoff: "",
    registered_seat: { project_folder: seat.projectFolder, seat_id: seat.seatId },
  };
}

export async function openSeat(request: SeatOpenRequest, deps: SeatOpenDeps): Promise<SeatOpenResult> {
  const rows = await deps.readRegistry();
  const found = findSeat(rows, request);
  const folder = typeof found.worker.folder === "string" ? found.worker.folder.trim() : "";
  if (!folder) {
    throw new SeatOpenError(409, "seat_has_no_folder", "Meridian could not open this worker: the seat has no folder on disk.");
  }
  const [profiles, accounts, accountPolicy, prefs] = await Promise.all([
    deps.loadProfiles(),
    deps.loadAccounts(),
    deps.loadAccountPolicy(),
    deps.loadPrefs(),
  ]);
  if (request.overrides.profileId && !profiles.some((profile) => profile.id === request.overrides.profileId)) {
    throw new SeatOpenError(400, "unknown_profile", `Unknown profile "${request.overrides.profileId}".`);
  }
  const launch = resolveSeatOpen(
    {
      worker: { ...found.worker, folder },
      policy: found.project,
      profiles,
      accounts,
      accountPolicy,
      prefs,
      overrides: request.overrides,
    },
    BRIDGE_SEAT_LAUNCH_RULES,
  );
  if (!launch) throw new SeatOpenError(409, "seat_not_openable", notOpenableMessage(found.worker));
  const seat = { projectFolder: found.projectFolder, seatId: request.seatId, folder };
  const resume = request.resume ?? "";
  if (request.dryRun) return { dryRun: true, seat, launch, resume };

  const sessionId = (deps.newSessionId ?? randomUUID)();
  const reply = await deps.startPty(ptyStartBodyFor(sessionId, seat, launch, resume));
  if (reply.status < 200 || reply.status >= 300) {
    const body = isPlainObject(reply.body) ? reply.body : {};
    throw new SeatOpenError(
      reply.status,
      typeof body.code === "string" ? body.code : "pty_start_failed",
      typeof body.error === "string" && body.error ? body.error : `The Runtime refused the start (HTTP ${reply.status}).`,
    );
  }
  const started = isPlainObject(reply.body) ? reply.body : {};
  return {
    dryRun: false,
    seat,
    launch,
    resume,
    sessionId: typeof started.id === "string" ? started.id : sessionId,
    reused: started.reused === true,
    ...(typeof started.generation === "string" ? { generation: started.generation } : {}),
  };
}

/** The CLI-update guard a cockpit start passes through (CliUpdatesManager). */
export interface StartGuard {
  isUpdateRunning(): boolean;
  incrementInFlightStarts(): void;
  decrementInFlightStarts(): void;
  markUncertainStart(): void;
}

export interface RuntimePtyStarterOptions {
  readonly termhostOrigin: string;
  readonly token: string;
  readonly guard: StartGuard;
  /** `injectAccountIntoPtyStart` with the server's deps (pty-start.ts); passed in so this module stays free of it. */
  readonly injectAccount: (body: Buffer) => Promise<Buffer>;
  /** An account the injection refused (PtyAccountResolutionError) as its HTTP answer; null for anything else. */
  readonly accountRefusal: (error: unknown) => { status: number; code: string; message: string } | null;
  readonly clientHeader: string;
  readonly fetchImpl?: typeof fetch;
}

/**
 * A server-side registered start: the same account injection and CLI-update
 * guard as `handlePtyStart` in server.ts, then the Runtime's `/pty/start`
 * with the daemon token, as the termhost proxy forwards a cockpit start.
 */
export function createRuntimePtyStarter(options: RuntimePtyStarterOptions): SeatOpenDeps["startPty"] {
  const fetchImpl = options.fetchImpl ?? fetch;
  return async (body) => {
    if (options.guard.isUpdateRunning()) {
      return { status: 503, body: { error: "CLI update is in progress.", code: "cli_update_in_progress" } };
    }
    options.guard.incrementInFlightStarts();
    let definitive = false;
    try {
      let forwarded: Buffer;
      try {
        forwarded = await options.injectAccount(Buffer.from(JSON.stringify(body), "utf8"));
      } catch (error) {
        const refusal = options.accountRefusal(error);
        if (refusal) {
          definitive = true;
          return { status: refusal.status, body: { error: refusal.message, code: refusal.code } };
        }
        throw error;
      }
      const response = await fetchImpl(new URL("/pty/start", options.termhostOrigin), {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.token}`,
          "content-type": "application/json",
          "x-meridian-client": options.clientHeader,
          origin: options.termhostOrigin,
        },
        body: forwarded,
      });
      const text = await response.text();
      let parsed: unknown = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = { error: text.slice(0, 500) };
      }
      if (response.status >= 200 && response.status < 500) definitive = true;
      return { status: response.status, body: parsed };
    } finally {
      options.guard.decrementInFlightStarts();
      if (!definitive) options.guard.markUncertainStart();
    }
  };
}

/** POST /seats/open. The caller has already authenticated the request. */
export async function handleSeatOpenRoute(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  deps: SeatOpenDeps,
  isUnavailable: (error: unknown) => { status: number; code: string; message: string } | null,
): Promise<void> {
  if (method !== "POST") {
    res.setHeader("Allow", "POST");
    sendJson(res, 405, { error: "Method not allowed.", code: "method_not_allowed" });
    return;
  }
  const raw = await readBodyBuffer(req, MAX_SEAT_OPEN_BODY_BYTES);
  if (!Buffer.isBuffer(raw)) {
    sendJson(res, raw.status, { error: raw.message, code: raw.status === 413 ? "payload_too_large" : "invalid_request" });
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    sendJson(res, 400, { error: "Malformed JSON body.", code: "invalid_json" });
    return;
  }
  try {
    const result = await openSeat(parseSeatOpenRequest(parsed), deps);
    sendJson(res, 200, { ok: true, ...result } as unknown as Record<string, unknown>);
  } catch (error) {
    if (error instanceof SeatOpenError) {
      sendJson(res, error.status, { error: error.message, code: error.code });
      return;
    }
    const unavailable = isUnavailable(error);
    if (unavailable) {
      sendJson(res, unavailable.status, { error: unavailable.message, code: unavailable.code });
      return;
    }
    throw error;
  }
}
