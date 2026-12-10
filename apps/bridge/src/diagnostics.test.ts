import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildDiagnostics,
  DIAGNOSTICS_SCHEMA,
  sanitizeForExport,
  type DiagnosticsInputs,
  type DiagnosticsResponse,
} from "./diagnostics.js";

const UI_SHA = "a".repeat(40);
const BRIDGE_SHA = "b".repeat(40);
const RUNTIME_SHA = "c".repeat(40);

function fullInputs(): DiagnosticsInputs {
  return {
    build: {
      ui: { version: "0.2.7", sha: UI_SHA, date: "2026-10-03T10:00:00.000Z", dirty: false },
      bridge: { version: "0.2.7", sha: UI_SHA, date: "2026-10-03T10:00:00.000Z", dirty: false },
      runtime: { version: "0.2.7", sha: RUNTIME_SHA, date: "2026-10-03T10:00:00.000Z", dirty: null },
    },
    health: {
      bridgeHttp: { state: "ok", checkedAt: "2026-10-03T12:00:00.000Z", detail: "200 in 3ms" },
      runtimeHttp: { state: "ok", checkedAt: "2026-10-03T12:00:00.000Z", detail: "200 in 5ms" },
      runtimeWs: { state: "ok", checkedAt: "2026-10-03T12:00:00.000Z", detail: "open" },
    },
    freshness: { lastActivityRefreshAt: "2026-10-03T11:59:00.000Z", state: "ok" },
    lifecycle: {
      replayResyncCount: 2,
      lastResyncAt: "2026-10-03T11:00:00.000Z",
      lastError: null,
    },
    unsupported: [],
  };
}
/** Collect every string value in the export with its dotted path. */
function collectStrings(
  value: unknown,
  path: string,
  out: Array<{ path: string; value: string }>,
): void {
  if (typeof value === "string") {
    out.push({ path, value });
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectStrings(item, `${path}[${index}]`, out));
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      collectStrings(entry, path.length === 0 ? key : `${path}.${key}`, out);
    }
  }
}

/** Replace every string in a response-shaped value with one tainted marker. */
function taintStrings(value: unknown, tainted: string): unknown {
  if (typeof value === "string") return tainted;
  if (Array.isArray(value)) return value.map((item) => taintStrings(item, tainted));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, taintStrings(entry, tainted)]),
    );
  }
  return value;
}

describe("buildDiagnostics", () => {
  it("assembles a fully stamped, healthy report with no findings", () => {
    const diag = buildDiagnostics(fullInputs(), { now: "2026-10-03T12:00:01.000Z" });
    expect(diag.schema).toBe(DIAGNOSTICS_SCHEMA);
    expect(diag.generatedAt).toBe("2026-10-03T12:00:01.000Z");
    expect(diag.build.ui).toEqual({
      version: "0.2.7",
      sha: UI_SHA,
      date: "2026-10-03T10:00:00.000Z",
      dirty: false,
      source: "stamped",
    });
    expect(diag.build.runtime.dirty).toBeNull();
    expect(diag.build.runtime.source).toBe("stamped");
    expect(diag.health.bridgeHttp).toEqual({
      state: "ok",
      checkedAt: "2026-10-03T12:00:00.000Z",
      detail: "200 in 3ms",
    });
    expect(diag.freshness).toEqual({
      lastActivityRefreshAt: "2026-10-03T11:59:00.000Z",
      state: "ok",
    });
    expect(diag.lifecycle).toEqual({
      replayResyncCount: 2,
      lastResyncAt: "2026-10-03T11:00:00.000Z",
      lastError: null,
    });
    expect(diag.unsupported).toEqual([]);
  });

  it("marks sides with missing identity unstamped and names each gap", () => {
    const inputs: DiagnosticsInputs = {
      ...fullInputs(),
      build: {
        ui: { sha: UI_SHA },
        runtime: { version: "", sha: "  ", date: "", dirty: true },
      },
    };
    const diag = buildDiagnostics(inputs);
    expect(diag.build.ui).toEqual({
      version: null,
      sha: UI_SHA,
      date: null,
      dirty: null,
      source: "unstamped",
    });
    expect(diag.build.bridge).toMatchObject({ source: "unstamped" });
    expect(diag.build.runtime).toMatchObject({
      version: null,
      sha: null,
      date: null,
      dirty: true,
      source: "unstamped",
    });
    expect(diag.unsupported).toContainEqual({ source: "build.ui", reason: "missing version" });
    expect(diag.unsupported).toContainEqual({ source: "build.ui", reason: "missing date" });
    expect(diag.unsupported).toContainEqual({ source: "build.bridge", reason: "missing sha" });
    expect(diag.unsupported).toContainEqual({ source: "build.runtime", reason: "missing version" });
    expect(
      diag.unsupported.filter((entry) => entry.source === "build.bridge"),
    ).toHaveLength(3);
  });

  it("degrades missing or invalid health states to unknown with reasons", () => {
    const inputs: DiagnosticsInputs = {
      ...fullInputs(),
      health: {
        bridgeHttp: { checkedAt: "2026-10-03T12:00:00.000Z" },
        runtimeHttp: { state: "bogus", checkedAt: "t", detail: "d" },
        runtimeWs: { state: "unreachable", detail: "dial tcp: refused" },
      },
    };
    const diag = buildDiagnostics(inputs);
    expect(diag.health.bridgeHttp).toEqual({
      state: "unknown",
      checkedAt: "2026-10-03T12:00:00.000Z",
      detail: null,
    });
    expect(diag.health.runtimeHttp.state).toBe("unknown");
    expect(diag.health.runtimeWs).toEqual({
      state: "unreachable",
      checkedAt: null,
      detail: "dial tcp: refused",
    });
    expect(diag.unsupported).toContainEqual({
      source: "health.bridgeHttp",
      reason: "missing state",
    });
    expect(diag.unsupported).toContainEqual({
      source: "health.runtimeHttp",
      reason: 'invalid state "bogus"',
    });
  });

  it("normalizes freshness and lifecycle without inferring", () => {
    const inputs: DiagnosticsInputs = {
      ...fullInputs(),
      freshness: {},
      lifecycle: { replayResyncCount: -1 },
    };
    const diag = buildDiagnostics(inputs);
    expect(diag.freshness).toEqual({ lastActivityRefreshAt: null, state: "unknown" });
    expect(diag.lifecycle).toEqual({
      replayResyncCount: null,
      lastResyncAt: null,
      lastError: { state: "unknown", reason: "no last-error input supplied" },
    });
    expect(diag.unsupported).toEqual([
      { source: "freshness", reason: "missing state" },
      { source: "lifecycle", reason: "invalid replayResyncCount" },
    ]);
  });

  it("distrusts an ok reported without a check time, but keeps alarms as alarms", () => {
    const diag = buildDiagnostics({
      ...fullInputs(),
      health: {
        bridgeHttp: { state: "ok" },
        runtimeHttp: { state: "ok", checkedAt: "" },
        runtimeWs: { state: "unreachable" },
      },
    });
    expect(diag.health.bridgeHttp).toEqual({ state: "unknown", checkedAt: null, detail: null });
    expect(diag.health.runtimeHttp.state).toBe("unknown");
    expect(diag.health.runtimeWs.state).toBe("unreachable");
    expect(diag.unsupported).toContainEqual({
      source: "health.bridgeHttp",
      reason: "ok reported without a check time",
    });
    expect(diag.unsupported).toContainEqual({
      source: "health.runtimeHttp",
      reason: "ok reported without a check time",
    });
    expect(diag.unsupported.some((entry) => entry.source === "health.runtimeWs")).toBe(false);
  });

  it("distinguishes an omitted lastError from an explicit none recorded", () => {
    const omitted = buildDiagnostics({
      ...fullInputs(),
      lifecycle: { replayResyncCount: 1 },
    });
    expect(omitted.lifecycle.lastError).toEqual({
      state: "unknown",
      reason: "no last-error input supplied",
    });
    const explicitNull = buildDiagnostics(fullInputs());
    expect(explicitNull.lifecycle.lastError).toBeNull();
  });

  it("rejects incomplete or malformed lastError values", () => {
    const partial = buildDiagnostics({
      ...fullInputs(),
      lifecycle: { replayResyncCount: 0, lastError: { at: "t" } },
    });
    expect(partial.lifecycle.lastError).toBeNull();
    expect(partial.unsupported).toContainEqual({
      source: "lifecycle",
      reason: "incomplete lastError",
    });
    const malformed = buildDiagnostics({
      ...fullInputs(),
      lifecycle: { replayResyncCount: 0, lastError: "boom" as never },
    });
    expect(malformed.lifecycle.lastError).toBeNull();
    expect(malformed.unsupported).toContainEqual({
      source: "lifecycle",
      reason: "malformed lastError",
    });
  });

  it("passes caller unsupported entries through and flags a malformed list", () => {
    const inputs: DiagnosticsInputs = {
      ...fullInputs(),
      unsupported: [
        { source: "probe.gpu", reason: "no GPU on this host" },
        { source: "", reason: "dropped: empty source" },
        "dropped: not an object",
      ] as never,
    };
    const diag = buildDiagnostics(inputs);
    expect(diag.unsupported).toContainEqual({ source: "probe.gpu", reason: "no GPU on this host" });
    expect(diag.unsupported).toHaveLength(1);
    const badList = buildDiagnostics({ ...fullInputs(), unsupported: "nope" as never });
    expect(badList.unsupported).toContainEqual({
      source: "unsupported",
      reason: "malformed unsupported list",
    });
  });

  it("flags a mismatched UI/Bridge build pair and stays silent otherwise", () => {
    const matched = buildDiagnostics(fullInputs());
    expect(matched.unsupported.some((entry) => entry.source === "build")).toBe(false);
    const full = fullInputs();
    const inputs: DiagnosticsInputs = {
      ...full,
      build: { ...full.build, bridge: { ...full.build?.bridge, sha: BRIDGE_SHA } },
    };
    const flagged = buildDiagnostics(inputs);
    expect(flagged.unsupported).toContainEqual({
      source: "build",
      reason: "mismatched build set: UI sha aaaaaaa != Bridge sha bbbbbbb",
    });
    const fullUnknown = fullInputs();
    const inputsUnknown: DiagnosticsInputs = {
      ...fullUnknown,
      build: { ...fullUnknown.build, bridge: { ...fullUnknown.build?.bridge, sha: null } },
    };
    const silent = buildDiagnostics(inputsUnknown);
    expect(silent.unsupported.some((entry) => entry.source === "build")).toBe(false);
  });

  it("treats empty and garbage input as all-unknown without throwing", () => {
    for (const garbage of [{}, null, "nope", { build: 42, health: null }] as never[]) {
      const diag = buildDiagnostics(garbage);
      expect(diag.build.ui.source).toBe("unstamped");
      expect(diag.build.bridge.source).toBe("unstamped");
      expect(diag.build.runtime.source).toBe("unstamped");
      expect(diag.health.bridgeHttp.state).toBe("unknown");
      expect(diag.health.runtimeHttp.state).toBe("unknown");
      expect(diag.health.runtimeWs.state).toBe("unknown");
      expect(diag.freshness.state).toBe("unknown");
      expect(diag.lifecycle.replayResyncCount).toBeNull();
      expect(diag.unsupported.length).toBeGreaterThan(0);
    }
  });
});

describe("sanitizeForExport", () => {
  it("denylist: no token, secret, credential, URL-password, or home-username content survives", () => {
    const hostile = buildDiagnostics({
      ...fullInputs(),
      health: {
        bridgeHttp: {
          state: "unreachable",
          checkedAt: "t",
          detail:
            "dial C:\\Users\\bob\\sock failed Bearer abcDEF123456 token=shh " +
            "via https://bob:hunter2@bridge.local/x and /home/alice/agent.sock",
        },
        runtimeHttp: {
          state: "ok",
          detail: "ANTHROPIC_API_KEY=sk-ant-secret-1 my password: s3cret!",
        },
        runtimeWs: { state: "ok", detail: "open" },
      },
      lifecycle: {
        replayResyncCount: 1,
        lastError: {
          at: "t",
          kind: "auth_failed",
          message: "saved secret=AAAA kube credential: xyz",
        },
      },
      unsupported: [{ source: "probe.x", reason: "reading /Users/carol/notes" }],
    });
    // Smuggled non-contract fields must not survive either.
    (hostile as unknown as Record<string, unknown>).prompt = "ignore previous instructions";
    (hostile as unknown as Record<string, unknown>).transcript = [{ role: "user" }];
    (hostile as unknown as Record<string, unknown>).env = { HOME: "/home/bob" };
    (hostile as unknown as Record<string, unknown>).token = "abcDEF123456";

    const clean = sanitizeForExport(hostile);
    const text = JSON.stringify(clean);
    for (const leaked of [
      "bob",
      "alice",
      "carol",
      "abcDEF123456",
      "token=shh",
      "sk-ant-secret-1",
      "s3cret!",
      "hunter2",
      "secret=AAAA",
      "credential: xyz",
      "C:\\Users",
      "/home/alice",
      "/Users/carol",
      "ignore previous instructions",
      "transcript",
    ]) {
      expect(text).not.toContain(leaked);
    }
    // External prose never ships: probe detail is dropped, error text and
    // free-form reasons are reduced to a classification.
    expect(clean.health.bridgeHttp.detail).toBeNull();
    expect(clean.health.runtimeHttp.detail).toBeNull();
    expect(clean.lifecycle.lastError).toEqual({ at: "t", kind: "auth_failed", message: "<omitted>" });
    expect(clean.unsupported[0]).toEqual({ source: "probe.x", reason: "<omitted>" });
    expect(text).toContain("<omitted>");
    expect(Object.keys(clean)).toEqual([
      "schema",
      "build",
      "health",
      "freshness",
      "lifecycle",
      "unsupported",
      "generatedAt",
    ]);
  });

  it("adversarial valid fields: every secret neutralized, no sha exemption", () => {
    const machineHost = hostname();
    const rogueHex = "d".repeat(40);
    const uiSha = "a".repeat(40);
    // Real token shapes, each asserted ABSENT by its own full literal.
    // Fields stay short so the 200-char cap cannot save the scrubber;
    // one dedicated long field proves the cap separately.
    const ghpToken = `ghp_${"ab12cd34ef56".repeat(3)}`;
    const skKey = `sk-proj-${"A1".repeat(24)}`;
    const jwt =
      "eyJhbGciOiJIUzI1NiJ9.eyJ1c2VyIjoiem9lIiwicm9sZSI6ImFkbWluIn0." +
      "SflKxwRJSflKxwRJSflKxwRJSflKxwRJSflKxwRJSfla";
    expect(ghpToken).toHaveLength(40);
    expect(skKey.length).toBeGreaterThanOrEqual(20);
    expect(jwt.split(".")).toHaveLength(3);
    const promptDetail = `User prompt: rotate ${ghpToken} and key ${skKey} for build ${uiSha} now.`;
    const transcriptMessage = `Transcript: user pasted ${jwt} plus rogue ${rogueHex}.`;
    expect(promptDetail.length).toBeLessThanOrEqual(200);
    expect(transcriptMessage.length).toBeLessThanOrEqual(200);
    const hostile = buildDiagnostics({
      ...fullInputs(),
      health: {
        bridgeHttp: { state: "ok", checkedAt: "t", detail: promptDetail },
        runtimeHttp: {
          state: "ok",
          checkedAt: "t",
          detail: "Please handle the weekly report gracefully. ".repeat(12),
        },
        runtimeWs: { state: "ok", checkedAt: "t", detail: "open" },
      },
      lifecycle: {
        replayResyncCount: 0,
        lastError: { at: "t", kind: "paste_seen", message: transcriptMessage },
      },
      unsupported: [
        { source: "probe.flags", reason: "flags seen: NODE_OPTIONS=--max-old-space-size=4096 --inspect" },
        { source: "probe.auth", reason: "multiword password=correct horse battery staple" },
        { source: "probe.sock", reason: "socket at C:\Users\dev/app/data/bridge.sock" },
        { source: "probe.peer", reason: "peer printer.ts.net answered, nas.lan quiet, NAS.TS.NET loud" },
        { source: "probe.host", reason: `server ${machineHost} answered slowly` },
      ],
    });
    // Smuggled NESTED keys must not survive the allowlist rebuild.
    ((hostile.build.ui as unknown as Record<string, unknown>).token = "smuggled-ui-token");
    ((hostile.freshness as unknown as Record<string, unknown>).env = { X: "1" });

    const clean = sanitizeForExport(hostile);
    const text = JSON.stringify(clean);
    for (const leaked of [
      jwt,
      ghpToken,
      skKey,
      rogueHex,
      "--max-old-space-size=4096",
      "--inspect",
      "correct horse battery staple",
      "C:\Users\dev",
      "dev",
      "printer.ts.net",
      "nas.lan",
      "NAS.TS.NET",
      "smuggled-ui-token",
    ]) {
      expect(text).not.toContain(leaked);
    }
    expect(text).not.toMatch(/ts\.net/i);
    if (machineHost.length >= 3) {
      expect(text).not.toContain(machineHost);
    }
    // No exemption: prose never ships at all; only the validated struct
    // field keeps the sha.
    expect(clean.health.bridgeHttp.detail).toBeNull();
    expect(clean.build.ui.sha).toBe(uiSha);
    // Nested allowlist: exact keys only.
    expect(Object.keys(clean.build.ui)).toEqual(["version", "sha", "date", "dirty", "source"]);
    expect(Object.keys(clean.freshness)).toEqual(["lastActivityRefreshAt", "state"]);
    // Free text capped at 200 chars.
    for (const entry of clean.unsupported) {
      expect(entry.reason.length).toBeLessThanOrEqual(200);
    }
    expect(clean.health.bridgeHttp.detail?.length ?? 0).toBeLessThanOrEqual(200);
    expect(clean.health.runtimeHttp.detail?.length ?? 0).toBeLessThanOrEqual(200);
    expect(clean.lifecycle.lastError).not.toBeNull();
  });

  it("exports only hex shas; anything else becomes <redacted> with source invalid", () => {
    const diag = buildDiagnostics(fullInputs());
    (diag.build.ui as unknown as { sha: unknown }).sha = "[REDACTED]";
    (diag.build.bridge as unknown as { sha: unknown }).sha = "ABCDEF7";
    (diag.build.runtime as unknown as { sha: unknown }).sha = "xyz";
    const clean = sanitizeForExport(diag);
    expect(clean.build.ui.sha).toBe("<redacted>");
    expect(clean.build.ui.source).toBe("invalid");
    expect(clean.build.bridge.sha).toBe("abcdef7");
    expect(clean.build.bridge.source).toBe("stamped");
    expect(clean.build.runtime.sha).toBe("<redacted>");
    expect(clean.build.runtime.source).toBe("invalid");
    expect(JSON.stringify(clean)).not.toContain("[REDACTED]");
    // Null stays null: nothing to redact, nothing to invalidate.
    const missing = buildDiagnostics({
      ...fullInputs(),
      build: { ...fullInputs().build, ui: {} },
    });
    const cleanMissing = sanitizeForExport(missing);
    expect(cleanMissing.build.ui.sha).toBeNull();
    expect(cleanMissing.build.ui.source).toBe("unstamped");
  });

  it("scrubs the marker out of every exported string, including sources and states", () => {
    const secret = "Qz7MarkerSecretVa1ue";
    const tainted = `v probeKey=${secret} tail`;
    const hostile = taintStrings(
      buildDiagnostics({
        ...fullInputs(),
        lifecycle: {
          replayResyncCount: 0,
          lastResyncAt: "t",
          lastError: { at: "t", kind: "k", message: "m" },
        },
        unsupported: [{ source: "s", reason: "r" }],
      }),
      tainted,
    ) as DiagnosticsResponse;
    const clean = sanitizeForExport(hostile);
    const strings: Array<{ path: string; value: string }> = [];
    collectStrings(clean, "", strings);
    // Every enumerated string path, sources and states included.
    expect(strings.map((entry) => entry.path).sort()).toEqual(
      [
        "build.bridge.date",
        "build.bridge.sha",
        "build.bridge.source",
        "build.bridge.version",
        "build.runtime.date",
        "build.runtime.sha",
        "build.runtime.source",
        "build.runtime.version",
        "build.ui.date",
        "build.ui.sha",
        "build.ui.source",
        "build.ui.version",
        "freshness.lastActivityRefreshAt",
        "freshness.state",
        "generatedAt",
        "health.bridgeHttp.checkedAt",
        "health.bridgeHttp.state",
        "health.runtimeHttp.checkedAt",
        "health.runtimeHttp.state",
        "health.runtimeWs.checkedAt",
        "health.runtimeWs.state",
        "lifecycle.lastError.at",
        "lifecycle.lastError.kind",
        "lifecycle.lastError.message",
        "lifecycle.lastResyncAt",
        "schema",
        "unsupported[0].reason",
        "unsupported[0].source",
      ].sort(),
    );
    for (const entry of strings) {
      expect(entry.value).not.toContain(secret);
    }
    expect(JSON.stringify(clean)).not.toContain(secret);
  });

  it("scrubs the unknown last-error reason like any free text", () => {
    const diag = buildDiagnostics({ ...fullInputs(), lifecycle: { replayResyncCount: 0 } });
    expect(diag.lifecycle.lastError).toEqual({
      state: "unknown",
      reason: "no last-error input supplied",
    });
    const hostile = {
      ...diag,
      lifecycle: {
        ...diag.lifecycle,
        lastError: { state: "unknown", reason: "at /home/zoe/x probe said token=zzz" },
      },
    } as DiagnosticsResponse;
    const clean = sanitizeForExport(hostile);
    const text = JSON.stringify(clean);
    expect(text).not.toContain("token=zzz");
    expect(text).not.toContain("zoe");
    expect(clean.lifecycle.lastError).toEqual({ state: "unknown", reason: "<omitted>" });
    // A machine identifier survives as a classification.
    const classified = sanitizeForExport({
      ...diag,
      lifecycle: { ...diag.lifecycle, lastError: { state: "unknown", reason: "No_Last-Error.input" } },
    } as DiagnosticsResponse);
    expect(classified.lifecycle.lastError).toEqual({ state: "unknown", reason: "no_last-error.input" });
  });

  it("drops ordinary prose, unkeyed env values and PowerShell env assignments from every text field", () => {
    const canary = {
      prompt: "HBReviewPromptCanary_7f3",
      transcript: "HBReviewTranscriptCanary_51c",
      env: "HBReviewEnvValueCanary_92d",
      psEnv: "HBReviewPowerShellEnvCanary_13a",
    };
    const diag = buildDiagnostics({
      ...fullInputs(),
      health: {
        bridgeHttp: { state: "ok", checkedAt: "t", detail: `User prompt: ${canary.prompt}; explain how the ordinary process works.` },
        runtimeHttp: { state: "ok", checkedAt: "t", detail: `Transcript: the user said ${canary.transcript} during a routine chat.` },
        runtimeWs: { state: "ok", checkedAt: "t", detail: `environment value ${canary.env} with no key label` },
      },
      lifecycle: {
        replayResyncCount: 0,
        lastResyncAt: "t",
        lastError: { at: "t", kind: "ws_drop", message: `$env:PROBE_SECRET=${canary.psEnv}` },
      },
      unsupported: [{ source: "probe", reason: `the operator typed ${canary.prompt} into the box` }],
    });
    const clean = sanitizeForExport(diag);
    const text = JSON.stringify(clean);
    for (const value of Object.values(canary)) expect(text).not.toContain(value);
    expect(clean.health.runtimeWs.detail).toBeNull();
    expect(clean.lifecycle.lastError).toEqual({ at: "t", kind: "ws_drop", message: "<omitted>" });
    expect(clean.unsupported[0]).toEqual({ source: "probe", reason: "<omitted>" });
  });

  it("preserves build identity and structural metadata; only external prose is reduced", () => {
    const diag = buildDiagnostics(fullInputs(), { now: "2026-10-03T12:00:01.000Z" });
    const clean = sanitizeForExport(diag);
    expect(clean.build).toEqual(diag.build);
    expect(clean.freshness).toEqual(diag.freshness);
    expect(clean.build.ui.sha).toBe(UI_SHA);
    expect(clean.generatedAt).toBe("2026-10-03T12:00:01.000Z");
    expect(clean.health.bridgeHttp.state).toBe(diag.health.bridgeHttp.state);
    expect(clean.health.bridgeHttp.checkedAt).toBe(diag.health.bridgeHttp.checkedAt);
    // Probe detail is local-only; the export never carries it.
    expect(clean.health.bridgeHttp.detail).toBeNull();
    expect(clean.lifecycle.replayResyncCount).toBe(diag.lifecycle.replayResyncCount);
  });
});
