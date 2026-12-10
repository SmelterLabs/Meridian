export type RegisteredSeatIdentity = {
  projectFolder: string;
  seatId: string;
};

export type RegisteredSeatWire = {
  project_folder: string;
  seat_id: string;
};

export type TerminalKind = "freeform";

export type SafeWinningLaunch = {
  harness: string;
  folder: string;
  model: string;
  effort: string;
  permissionMode: string;
  resume: string;
  fast: boolean;
  profileId: string | null;
  accountId: string | null;
  seatRole: string | null;
};

export type RegisteredStartResult = {
  id: string;
  reused: boolean;
  generation: string;
  registered_seat: RegisteredSeatWire;
  launch: SafeWinningLaunch;
};

export const ADMISSION_ERROR_CODES = {
  INVALID_SEAT_INTENT: "invalid_seat_intent",
  REGISTERED_SEAT_IDENTITY_REQUIRED: "registered_seat_identity_required",
  REGISTERED_SEAT_UNAVAILABLE: "registered_seat_unavailable",
  REGISTERED_SEAT_REGISTRY_UNAVAILABLE: "registered_seat_registry_unavailable",
  SEAT_START_IN_PROGRESS: "seat_start_in_progress",
  SEAT_CLOSING: "seat_closing",
  SEAT_LEGACY_CONFLICT: "seat_legacy_conflict",
} as const;

export function normalizeRegisteredSeat(raw: unknown): RegisteredSeatIdentity | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const projectFolder =
    typeof rec.projectFolder === "string"
      ? rec.projectFolder.trim()
      : typeof rec.project_folder === "string"
        ? rec.project_folder.trim()
        : "";
  const seatId =
    typeof rec.seatId === "string"
      ? rec.seatId.trim()
      : typeof rec.seat_id === "string"
        ? rec.seat_id.trim()
        : "";
  if (!projectFolder || !seatId) return null;
  return { projectFolder, seatId };
}

export function toRegisteredSeatWire(identity: RegisteredSeatIdentity): RegisteredSeatWire {
  return {
    project_folder: identity.projectFolder,
    seat_id: identity.seatId,
  };
}

export function isSameRegisteredSeat(
  a: RegisteredSeatIdentity | RegisteredSeatWire | null | undefined,
  b: RegisteredSeatIdentity | RegisteredSeatWire | null | undefined,
): boolean {
  if (!a || !b) return false;
  const normA = normalizeRegisteredSeat(a);
  const normB = normalizeRegisteredSeat(b);
  if (!normA || !normB) return false;
  const folderA = normA.projectFolder.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
  const folderB = normB.projectFolder.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
  return folderA === folderB && normA.seatId === normB.seatId;
}

export function validateSafeWinningLaunch(raw: unknown): SafeWinningLaunch | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;

  if (typeof rec.harness !== "string" || !rec.harness.trim()) return null;
  if (typeof rec.folder !== "string" || !rec.folder.trim()) return null;
  if (typeof rec.model !== "string") return null;
  if (typeof rec.effort !== "string") return null;
  const rawPermissionMode = "permissionMode" in rec ? rec.permissionMode : ("permission_mode" in rec ? rec.permission_mode : undefined);
  if (typeof rawPermissionMode !== "string") return null;
  if (typeof rec.resume !== "string") return null;
  if (typeof rec.fast !== "boolean") return null;

  const rawProfileId = "profileId" in rec ? rec.profileId : ("profile_id" in rec ? rec.profile_id : undefined);
  if (typeof rawProfileId !== "string" && rawProfileId !== null) return null;

  const rawAccountId = "accountId" in rec ? rec.accountId : ("account_id" in rec ? rec.account_id : undefined);
  if (typeof rawAccountId !== "string" && rawAccountId !== null) return null;

  const rawSeatRole = "seatRole" in rec ? rec.seatRole : ("seat_role" in rec ? rec.seat_role : undefined);
  if (typeof rawSeatRole !== "string" && rawSeatRole !== null) return null;

  return {
    harness: rec.harness.trim(),
    folder: rec.folder.trim(),
    model: rec.model,
    effort: rec.effort,
    permissionMode: rawPermissionMode,
    resume: rec.resume,
    fast: rec.fast,
    profileId: rawProfileId,
    accountId: rawAccountId,
    seatRole: rawSeatRole,
  };
}

export function validateRegisteredStartResult(raw: unknown): RegisteredStartResult | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.id !== "string" || !rec.id.trim()) return null;
  if (typeof rec.reused !== "boolean") return null;
  if (typeof rec.generation !== "string" || !rec.generation.trim()) return null;

  const rawReg = "registered_seat" in rec ? rec.registered_seat : ("registeredSeat" in rec ? rec.registeredSeat : undefined);
  if (rawReg === undefined || rawReg === null) return null;
  const regIdentity = normalizeRegisteredSeat(rawReg);
  if (!regIdentity) return null;

  if (!("launch" in rec) || rec.launch === undefined || rec.launch === null) return null;
  const launch = validateSafeWinningLaunch(rec.launch);
  if (!launch) return null;

  return {
    id: rec.id.trim(),
    reused: rec.reused,
    generation: rec.generation.trim(),
    registered_seat: toRegisteredSeatWire(regIdentity),
    launch,
  };
}

export function parseSeatIntent(raw: Record<string, unknown>): {
  registeredSeat?: RegisteredSeatIdentity;
  terminalKind?: TerminalKind;
  invalid?: boolean;
} {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { invalid: true };
  }

  const hasRegSnake = "registered_seat" in raw;
  const hasRegCamel = "registeredSeat" in raw;
  const hasKindSnake = "terminal_kind" in raw;
  const hasKindCamel = "terminalKind" in raw;

  const hasReg = hasRegSnake || hasRegCamel;
  const hasKind = hasKindSnake || hasKindCamel;

  // Both intents supplied (even if one is null or undefined)?
  if (hasReg && hasKind) {
    return { invalid: true };
  }

  if (hasReg) {
    if ((hasRegSnake && raw.registered_seat === null) || (hasRegCamel && raw.registeredSeat === null)) {
      return { invalid: true };
    }
    if (hasRegSnake && hasRegCamel) {
      const normSnake = normalizeRegisteredSeat(raw.registered_seat);
      const normCamel = normalizeRegisteredSeat(raw.registeredSeat);
      if (!normSnake || !normCamel || normSnake.projectFolder !== normCamel.projectFolder || normSnake.seatId !== normCamel.seatId) {
        return { invalid: true };
      }
    }
    const val = hasRegSnake ? raw.registered_seat : raw.registeredSeat;
    if (val === undefined) {
      return { invalid: true };
    }
    const norm = normalizeRegisteredSeat(val);
    if (!norm) return { invalid: true };
    return { registeredSeat: norm };
  }

  if (hasKind) {
    if ((hasKindSnake && raw.terminal_kind === null) || (hasKindCamel && raw.terminalKind === null)) {
      return { invalid: true };
    }
    if (hasKindSnake && hasKindCamel) {
      if (raw.terminal_kind !== raw.terminalKind) {
        return { invalid: true };
      }
    }
    const val = hasKindSnake ? raw.terminal_kind : raw.terminalKind;
    if (val === "freeform") return { terminalKind: "freeform" };
    return { invalid: true };
  }

  return {};
}
