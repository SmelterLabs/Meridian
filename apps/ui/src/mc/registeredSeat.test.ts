import { describe, expect, it } from "vitest";
import {
  ADMISSION_ERROR_CODES,
  normalizeRegisteredSeat,
  parseSeatIntent,
  toRegisteredSeatWire,
  validateRegisteredStartResult,
  validateSafeWinningLaunch,
} from "./registeredSeat";

describe("registeredSeat helper module", () => {
  it("normalizes both camelCase and snake_case registered seat objects", () => {
    expect(
      normalizeRegisteredSeat({
        projectFolder: "C:/Projects/Meridian",
        seatId: "meridian-w1",
      }),
    ).toEqual({
      projectFolder: "C:/Projects/Meridian",
      seatId: "meridian-w1",
    });

    expect(
      normalizeRegisteredSeat({
        project_folder: "  C:/Projects/Meridian  ",
        seat_id: "  meridian-w1  ",
      }),
    ).toEqual({
      projectFolder: "C:/Projects/Meridian",
      seatId: "meridian-w1",
    });
  });

  it("rejects invalid or incomplete registered seat objects", () => {
    expect(normalizeRegisteredSeat(null)).toBeNull();
    expect(normalizeRegisteredSeat("string")).toBeNull();
    expect(normalizeRegisteredSeat({})).toBeNull();
    expect(normalizeRegisteredSeat({ projectFolder: "C:/Projects" })).toBeNull();
    expect(normalizeRegisteredSeat({ seatId: "w1" })).toBeNull();
    expect(normalizeRegisteredSeat({ projectFolder: "", seatId: "w1" })).toBeNull();
    expect(normalizeRegisteredSeat({ projectFolder: "C:/Projects", seatId: "" })).toBeNull();
    expect(normalizeRegisteredSeat({ projectFolder: 123, seatId: "w1" })).toBeNull();
  });

  it("serializes to wire format", () => {
    expect(
      toRegisteredSeatWire({
        projectFolder: "C:/Projects/Meridian",
        seatId: "meridian-w2",
      }),
    ).toEqual({
      project_folder: "C:/Projects/Meridian",
      seat_id: "meridian-w2",
    });
  });

  it("validates SafeWinningLaunch with non-empty harness/folder and exact types", () => {
    const valid = {
      harness: "claude",
      folder: "C:/Projects/Meridian/w1",
      model: "claude-3-7-sonnet",
      effort: "high",
      permissionMode: "bypass",
      resume: "sess-1",
      fast: true,
      profileId: "claude-work",
      accountId: "acct-1",
      seatRole: "worker",
    };
    expect(validateSafeWinningLaunch(valid)).toEqual(valid);

    // Empty strings for model/effort/permissionMode/resume and null for identities are valid
    const withEmpty = {
      harness: "codex",
      folder: "C:/Projects/Meridian/w2",
      model: "",
      effort: "",
      permissionMode: "",
      resume: "",
      fast: false,
      profileId: null,
      accountId: null,
      seatRole: null,
    };
    expect(validateSafeWinningLaunch(withEmpty)).toEqual(withEmpty);

    // Supports snake_case aliases for permission_mode, profile_id, account_id, seat_role
    const withAliases = {
      harness: "codex",
      folder: "C:/Projects/Meridian/w2",
      model: "gpt-4",
      effort: "low",
      permission_mode: "prompt",
      resume: "r1",
      fast: true,
      profile_id: "p1",
      account_id: "a1",
      seat_role: "worker",
    };
    expect(validateSafeWinningLaunch(withAliases)).toEqual({
      harness: "codex",
      folder: "C:/Projects/Meridian/w2",
      model: "gpt-4",
      effort: "low",
      permissionMode: "prompt",
      resume: "r1",
      fast: true,
      profileId: "p1",
      accountId: "a1",
      seatRole: "worker",
    });

    // Rejects null, undefined, non-objects
    expect(validateSafeWinningLaunch(null)).toBeNull();
    expect(validateSafeWinningLaunch(undefined)).toBeNull();
    expect(validateSafeWinningLaunch("string")).toBeNull();
    expect(validateSafeWinningLaunch(123)).toBeNull();
    expect(validateSafeWinningLaunch([])).toBeNull();

    // Rejects missing or empty harness/folder
    expect(validateSafeWinningLaunch({ ...valid, harness: "" })).toBeNull();
    expect(validateSafeWinningLaunch({ ...valid, harness: "   " })).toBeNull();
    expect(validateSafeWinningLaunch({ ...valid, folder: "" })).toBeNull();
    expect(validateSafeWinningLaunch({ ...valid, folder: "   " })).toBeNull();

    // Rejects absent or wrong-type required fields (no defaulting allowed)
    const { harness: _h, ...missingHarness } = valid;
    expect(validateSafeWinningLaunch(missingHarness)).toBeNull();

    const { folder: _f, ...missingFolder } = valid;
    expect(validateSafeWinningLaunch(missingFolder)).toBeNull();

    const { model: _m, ...missingModel } = valid;
    expect(validateSafeWinningLaunch(missingModel)).toBeNull();
    expect(validateSafeWinningLaunch({ ...valid, model: 123 })).toBeNull();
    expect(validateSafeWinningLaunch({ ...valid, model: null })).toBeNull();

    const { effort: _e, ...missingEffort } = valid;
    expect(validateSafeWinningLaunch(missingEffort)).toBeNull();
    expect(validateSafeWinningLaunch({ ...valid, effort: 123 })).toBeNull();
    expect(validateSafeWinningLaunch({ ...valid, effort: null })).toBeNull();

    const { permissionMode: _pm, ...missingPermissionMode } = valid;
    expect(validateSafeWinningLaunch(missingPermissionMode)).toBeNull();
    expect(validateSafeWinningLaunch({ ...valid, permissionMode: 123 })).toBeNull();
    expect(validateSafeWinningLaunch({ ...valid, permissionMode: null })).toBeNull();

    const { resume: _r, ...missingResume } = valid;
    expect(validateSafeWinningLaunch(missingResume)).toBeNull();
    expect(validateSafeWinningLaunch({ ...valid, resume: 123 })).toBeNull();
    expect(validateSafeWinningLaunch({ ...valid, resume: null })).toBeNull();

    const { fast: _fa, ...missingFast } = valid;
    expect(validateSafeWinningLaunch(missingFast)).toBeNull();
    expect(validateSafeWinningLaunch({ ...valid, fast: "true" })).toBeNull();
    expect(validateSafeWinningLaunch({ ...valid, fast: 1 })).toBeNull();
    expect(validateSafeWinningLaunch({ ...valid, fast: null })).toBeNull();

    const { profileId: _pid, ...missingProfileId } = valid;
    expect(validateSafeWinningLaunch(missingProfileId)).toBeNull();
    expect(validateSafeWinningLaunch({ ...valid, profileId: 123 })).toBeNull();
    expect(validateSafeWinningLaunch({ ...valid, profileId: true })).toBeNull();
    expect(validateSafeWinningLaunch({ ...valid, profileId: undefined })).toBeNull();

    const { accountId: _aid, ...missingAccountId } = valid;
    expect(validateSafeWinningLaunch(missingAccountId)).toBeNull();
    expect(validateSafeWinningLaunch({ ...valid, accountId: 123 })).toBeNull();
    expect(validateSafeWinningLaunch({ ...valid, accountId: true })).toBeNull();
    expect(validateSafeWinningLaunch({ ...valid, accountId: undefined })).toBeNull();

    const { seatRole: _sr, ...missingSeatRole } = valid;
    expect(validateSafeWinningLaunch(missingSeatRole)).toBeNull();
    expect(validateSafeWinningLaunch({ ...valid, seatRole: 123 })).toBeNull();
    expect(validateSafeWinningLaunch({ ...valid, seatRole: true })).toBeNull();
    expect(validateSafeWinningLaunch({ ...valid, seatRole: undefined })).toBeNull();
  });

  it("validates RegisteredStartResult successfully", () => {
    const validResult = {
      id: "sess-1234",
      reused: true,
      generation: "gen-abc",
      registered_seat: {
        project_folder: "C:/Projects/Meridian",
        seat_id: "meridian-w1",
      },
      launch: {
        harness: "codex",
        folder: "C:/Projects/Meridian/w1",
        model: "gpt-5",
        effort: "",
        permissionMode: "",
        resume: "",
        fast: false,
        profileId: null,
        accountId: null,
        seatRole: null,
      },
    };

    const res = validateRegisteredStartResult(validResult);
    expect(res).toEqual(validResult);
  });

  it("rejects malformed RegisteredStartResult", () => {
    const base = {
      id: "sess-1234",
      reused: false,
      generation: "gen-1",
      registered_seat: {
        project_folder: "C:/Projects/Meridian",
        seat_id: "w1",
      },
      launch: {
        harness: "codex",
        folder: "C:/Projects/Meridian/w1",
        model: "",
        effort: "",
        permissionMode: "",
        resume: "",
        fast: false,
        profileId: null,
        accountId: null,
        seatRole: null,
      },
    };

    expect(validateRegisteredStartResult({ ...base, id: "" })).toBeNull();
    expect(validateRegisteredStartResult({ ...base, reused: "true" })).toBeNull();
    expect(validateRegisteredStartResult({ ...base, generation: "" })).toBeNull();
    expect(validateRegisteredStartResult({ ...base, registered_seat: null })).toBeNull();
    expect(validateRegisteredStartResult({ ...base, launch: null })).toBeNull();
    // Launch missing required fields rejects RegisteredStartResult
    const invalidLaunch = { ...base.launch };
    delete (invalidLaunch as Record<string, unknown>).model;
    expect(validateRegisteredStartResult({ ...base, launch: invalidLaunch })).toBeNull();
  });

  it("parses seat intent and rejects malformed or conflicting intents", () => {
    // Valid registered intent
    expect(
      parseSeatIntent({
        registered_seat: { project_folder: "C:/P", seat_id: "w1" },
      }),
    ).toEqual({
      registeredSeat: { projectFolder: "C:/P", seatId: "w1" },
    });

    expect(
      parseSeatIntent({
        registeredSeat: { projectFolder: "C:/P", seatId: "w1" },
      }),
    ).toEqual({
      registeredSeat: { projectFolder: "C:/P", seatId: "w1" },
    });

    // Valid freeform intent
    expect(
      parseSeatIntent({
        terminal_kind: "freeform",
      }),
    ).toEqual({
      terminalKind: "freeform",
    });

    expect(
      parseSeatIntent({
        terminalKind: "freeform",
      }),
    ).toEqual({
      terminalKind: "freeform",
    });

    // Valid legacy: empty or unrelated properties
    expect(parseSeatIntent({})).toEqual({});
    expect(parseSeatIntent({ cwd: "C:/P", cols: 80 })).toEqual({});

    // Supplied null intent is malformed, NOT legacy/missing
    expect(parseSeatIntent({ registered_seat: null })).toEqual({ invalid: true });
    expect(parseSeatIntent({ registeredSeat: null })).toEqual({ invalid: true });
    expect(parseSeatIntent({ terminal_kind: null })).toEqual({ invalid: true });
    expect(parseSeatIntent({ terminalKind: null })).toEqual({ invalid: true });
    expect(parseSeatIntent({ registered_seat: null, terminal_kind: null })).toEqual({ invalid: true });
    expect(parseSeatIntent({ registered_seat: null, terminal_kind: "freeform" })).toEqual({ invalid: true });
    expect(
      parseSeatIntent({
        registered_seat: { project_folder: "C:/P", seat_id: "w1" },
        terminal_kind: null,
      }),
    ).toEqual({ invalid: true });
    expect(
      parseSeatIntent({
        registeredSeat: { projectFolder: "C:/P", seatId: "w1" },
        terminalKind: null,
      }),
    ).toEqual({ invalid: true });

    // Both intents supplied is invalid
    expect(
      parseSeatIntent({
        registered_seat: { project_folder: "C:/P", seat_id: "w1" },
        terminal_kind: "freeform",
      }),
    ).toEqual({ invalid: true });
    expect(
      parseSeatIntent({
        registeredSeat: { projectFolder: "C:/P", seatId: "w1" },
        terminalKind: "freeform",
      }),
    ).toEqual({ invalid: true });

    // Invalid terminal kind
    expect(parseSeatIntent({ terminal_kind: "invalid-kind" })).toEqual({ invalid: true });
    expect(parseSeatIntent({ terminal_kind: "" })).toEqual({ invalid: true });
    expect(parseSeatIntent({ terminal_kind: 123 })).toEqual({ invalid: true });

    // Malformed registered seat
    expect(parseSeatIntent({ registered_seat: { project_folder: "C:/P" } })).toEqual({ invalid: true });
    expect(parseSeatIntent({ registered_seat: { seat_id: "w1" } })).toEqual({ invalid: true });
    expect(parseSeatIntent({ registered_seat: "not-an-object" })).toEqual({ invalid: true });
    expect(parseSeatIntent({ registered_seat: 123 })).toEqual({ invalid: true });

    // Conflicting snake and camel representations
    expect(
      parseSeatIntent({
        registered_seat: { project_folder: "C:/P1", seat_id: "w1" },
        registeredSeat: { projectFolder: "C:/P2", seatId: "w1" },
      }),
    ).toEqual({ invalid: true });
    expect(
      parseSeatIntent({
        terminal_kind: "freeform",
        terminalKind: "other",
      }),
    ).toEqual({ invalid: true });
  });

  it("exports all frozen admission error codes", () => {
    expect(ADMISSION_ERROR_CODES.INVALID_SEAT_INTENT).toBe("invalid_seat_intent");
    expect(ADMISSION_ERROR_CODES.REGISTERED_SEAT_IDENTITY_REQUIRED).toBe(
      "registered_seat_identity_required",
    );
    expect(ADMISSION_ERROR_CODES.REGISTERED_SEAT_UNAVAILABLE).toBe("registered_seat_unavailable");
    expect(ADMISSION_ERROR_CODES.REGISTERED_SEAT_REGISTRY_UNAVAILABLE).toBe(
      "registered_seat_registry_unavailable",
    );
    expect(ADMISSION_ERROR_CODES.SEAT_START_IN_PROGRESS).toBe("seat_start_in_progress");
    expect(ADMISSION_ERROR_CODES.SEAT_CLOSING).toBe("seat_closing");
    expect(ADMISSION_ERROR_CODES.SEAT_LEGACY_CONFLICT).toBe("seat_legacy_conflict");
  });
});
