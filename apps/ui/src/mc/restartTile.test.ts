import { describe, expect, it } from "vitest";
import { restartSpecForSession, resolveRestartResume } from "./restartTile";
import { HOME_BASE_FOLDER } from "./homeBase";

const panel = (params?: unknown) => ({ params });

describe("restartSpecForSession", () => {
  it("restarts a dead tile on the CLI's current default, not its stale model and effort", () => {
    const target = panel({
      sessionId: "s2",
      harness: "claude",
      folder: "C:\\dev\\Atlas-claude",
      model: "opus",
      effort: "medium",
      permissionMode: "bypassPermissions",
      resume: "latest",
      attach: true,
      serialized: "old buffer",
    });

    expect(restartSpecForSession([panel({ sessionId: "s1" }), target], "s2")).toEqual({
      panel: target,
      sessionId: "s2",
      harness: "claude",
      folder: "C:\\dev\\Atlas-claude",
      model: "claude-opus-5-5",
      effort: "high",
      permissionMode: "bypassPermissions",
      resume: "latest",
    });
  });

  it("respawns a dead Grok tile as grok-4.7/high", () => {
    const target = panel({
      sessionId: "g-dead",
      harness: "grok",
      folder: "C:\\dev\\Atlas-grok",
      model: "grok-old",
      effort: "low",
    });
    expect(restartSpecForSession([target], "g-dead")).toMatchObject({
      harness: "grok",
      model: "grok-4.7",
      effort: "high",
    });
  });

  it("keeps the tile's account (the default Personal one included) through a restart", () => {
    const panels = [
      {
        params: {
          sessionId: "w2",
          harness: "codex",
          folder: "C:\\Projects\\Meridian\\w2",
          model: "gpt-6",
          profileId: "codex",
          accountId: "codex_personal",
        },
      },
    ];
    expect(restartSpecForSession(panels, "w2")).toMatchObject({ accountId: "codex_personal", profileId: "codex" });
  });

  it("preserves registeredSeat and terminalKind intent across restart", () => {
    const regTarget = panel({
      sessionId: "reg-dead",
      harness: "codex",
      folder: "C:\\Projects\\Meridian\\w2",
      registeredSeat: {
        projectFolder: "C:\\Projects\\Meridian",
        seatId: "meridian-w2",
      },
    });
    expect(restartSpecForSession([regTarget], "reg-dead")).toMatchObject({
      registeredSeat: {
        projectFolder: "C:\\Projects\\Meridian",
        seatId: "meridian-w2",
      },
    });

    const freeTarget = panel({
      sessionId: "free-dead",
      harness: "cmd",
      folder: "C:\\Projects\\Meridian\\w2",
      terminalKind: "freeform",
    });
    expect(restartSpecForSession([freeTarget], "free-dead")).toMatchObject({
      terminalKind: "freeform",
    });
  });

  it("keeps the model and effort picked for a New terminal tile, in a project folder or a task's copy", () => {
    for (const folder of ["C:\\Projects\\Meridian", "C:\\Tasks\\meridian\\fix-the-login-a1b2c3d4"]) {
      const target = panel({
        sessionId: "picked",
        harness: "claude",
        folder,
        model: "claude-sonnet-5-5",
        effort: "low",
        accountId: "claude_work",
        terminalKind: "freeform",
      });
      const spec = restartSpecForSession([target], "picked");
      expect(spec).toMatchObject({
        harness: "claude",
        folder,
        model: "claude-sonnet-5-5",
        effort: "low",
        accountId: "claude_work",
        terminalKind: "freeform",
      });
      expect(spec?.registeredSeat).toBeUndefined();
    }
  });

  it("preserves the exact duplicate-account profile id for restart", () => {
    const target = panel({
      sessionId: "g-dead-b",
      harness: "grok",
      folder: "C:\\dev\\Atlas-grok",
      model: "grok-old",
      profileId: "grok-account-b",
    });
    expect(restartSpecForSession([target], "g-dead-b")).toMatchObject({
      harness: "grok",
      model: "grok-4.7",
      profileId: "grok-account-b",
    });
  });

  it("preserves Home Base desk model/effort (not the CLI default)", () => {
    const target = panel({
      sessionId: "desk",
      harness: "claude",
      folder: HOME_BASE_FOLDER,
      model: "sonnet",
      effort: "medium",
      seatRole: "desk",
      resume: "latest",
    });
    expect(restartSpecForSession([target], "desk")).toMatchObject({
      model: "sonnet",
      effort: "medium",
      seatRole: "desk",
    });
  });

  it("returns null for another stage's panel", () => {
    expect(
      restartSpecForSession(
        [panel({ sessionId: "mine", harness: "codex", folder: "C:\\dev\\Atlas-codex" })],
        "theirs",
      ),
    ).toBeNull();
  });

  it("returns null when the panel is missing", () => {
    expect(restartSpecForSession([], "missing")).toBeNull();
  });

  it("returns null when the matching panel cannot respawn", () => {
    expect(restartSpecForSession([panel({ sessionId: "s1", folder: "C:\\dev" })], "s1")).toBeNull();
  });
});

describe("resolveRestartResume", () => {
  it("re-resolves the Home Base desk pin instead of reusing a stale resume param", async () => {
    const invokeFn = async (cmd: string, args?: Record<string, unknown>) => {
      expect(cmd).toBe("seats_get_resume");
      expect(args).toEqual({ folder: HOME_BASE_FOLDER, role: "desk" });
      return "desk-pin";
    };

    await expect(resolveRestartResume({
      panel: panel(),
      sessionId: "dead-desk",
      harness: "claude",
      folder: HOME_BASE_FOLDER,
      resume: "latest",
      seatRole: "desk",
    }, invokeFn)).resolves.toBe("desk-pin");
  });

  it("re-resolves the Home Base router pin by router role", async () => {
    const calls: Array<Record<string, unknown> | undefined> = [];
    const invokeFn = async (_cmd: string, args?: Record<string, unknown>) => {
      calls.push(args);
      return "router-pin";
    };

    await expect(resolveRestartResume({
      panel: panel(),
      sessionId: "dead-router",
      harness: "claude",
      folder: HOME_BASE_FOLDER,
      resume: "desk-pin",
      seatRole: "router",
    }, invokeFn)).resolves.toBe("router-pin");
    expect(calls).toEqual([{ folder: HOME_BASE_FOLDER, role: "router" }]);
  });

  it("returns fresh for the Home Base desk with no valid pin", async () => {
    const invokeFn = async () => null;

    await expect(resolveRestartResume({
      panel: panel(),
      sessionId: "dead-desk",
      harness: "claude",
      folder: HOME_BASE_FOLDER,
      resume: "latest",
      seatRole: "desk",
    }, invokeFn)).resolves.toBe("");
  });

  it("keeps non-Home-Base restart resume unchanged", async () => {
    const invokeFn = async () => {
      throw new Error("should not read a resume pin");
    };

    await expect(resolveRestartResume({
      panel: panel(),
      sessionId: "other",
      harness: "claude",
      folder: "C:\\dev\\Atlas-codex",
      resume: "latest",
    }, invokeFn)).resolves.toBe("latest");
  });
});
