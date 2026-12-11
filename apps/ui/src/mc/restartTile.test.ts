import { describe, expect, it, vi } from "vitest";
import { restartSpecForSession, restartSpecWithProjects, resolveRestartResume } from "./restartTile";
import { resolveSeatLaunch } from "./seatLaunch";
import { HOME_BASE_FOLDER } from "./homeBase";
import { seatChoiceStorageKey } from "./accountChoice";
import { publishSeatRoster, resetSeatRosterForTesting } from "./seatPresentation";
import type { Project } from "./projectModel";

const panel = (params?: unknown) => ({ params });

describe("restartSpecForSession", () => {
  it("resolves current coding policy for a dead Builder seat (not stale medium/Terra)", () => {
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

  it("respawns a dead Grok worker as grok-4.7/high", () => {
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

  it("preserves Home Base desk model/effort (not Builder coding policy)", () => {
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

  it("restarts a registered Codex seat with effort high when its profile has effort high", () => {
    resetSeatRosterForTesting();
    const target = panel({
      sessionId: "codex-seat",
      harness: "codex",
      folder: "C:\\Projects\\Meridian\\w2",
      model: "stale-model",
      effort: "low",
    });

    const project: Project = {
      name: "Meridian",
      folder: "C:\\Projects\\Meridian",
      createdAt: "",
      lastActiveAt: "",
      workers: [
        {
          id: "meridian-w2",
          folder: "C:\\Projects\\Meridian\\w2",
          harness: "codex",
          lastProfileId: "codex-high",
        },
      ],
    };

    publishSeatRoster({
      workers: [],
      profiles: [
        {
          id: "codex-high",
          label: "Codex High",
          harness: "codex",
          model: "gpt-5.6-sol",
          effort: "high",
        } as any,
      ],
    });

    const spec = restartSpecForSession([target], "codex-seat", [project]);
    expect(spec).toMatchObject({
      harness: "codex",
      model: "gpt-5.6-sol",
      effort: "high",
      profileId: "codex-high",
    });
  });

  it("restarts a registered OpenCode seat on its row model Nemotron", () => {
    resetSeatRosterForTesting();
    const target = panel({
      sessionId: "opencode-seat",
      harness: "opencode",
      folder: "C:\\Projects\\Meridian\\w1",
      model: "llama.cpp/qwen3.8-27b",
      effort: "n/a",
    });

    const project: Project = {
      name: "Meridian",
      folder: "C:\\Projects\\Meridian",
      createdAt: "",
      lastActiveAt: "",
      workers: [
        {
          id: "meridian-w1",
          folder: "C:\\Projects\\Meridian\\w1",
          harness: "opencode",
          model: "opencode/nemotron-3.5-lightning-free",
        },
      ],
    };

    const spec = restartSpecForSession([target], "opencode-seat", [project]);
    expect(spec).toMatchObject({
      harness: "opencode",
      model: "opencode/nemotron-3.5-lightning-free",
      effort: "n/a",
    });
  });

  /* S0-G (UI-10): Restart resolves a seat exactly as Open does, with the project policy. A
   * seat with a harness, no model and no lastProfileId opens on the first policy-ranked
   * profile's model; Restart used to drop the project and launch with no model at all. */
  describe("with a project profile policy (UI-10)", () => {
    const worker = { id: "meridian-w3", folder: "C:\\Projects\\Meridian\\w3", harness: "codex" };
    const project: Project = {
      name: "Meridian",
      folder: "C:\\Projects\\Meridian",
      createdAt: "",
      lastActiveAt: "",
      workers: [worker],
      profileOrder: ["codex-terra", "codex-sol"],
    } as Project;
    const profiles = [
      { id: "codex-sol", label: "Codex Sol", harness: "codex", model: "gpt-6.2-sol", effort: "medium" },
      { id: "codex-terra", label: "Codex Terra", harness: "codex", model: "gpt-6.1-terra", effort: "high" },
    ] as any[];
    const target = () =>
      panel({ sessionId: "policy-seat", harness: "codex", folder: worker.folder, model: "gpt-6.2-sol", effort: "medium" });

    it("launches the same model Open resolves", async () => {
      resetSeatRosterForTesting();
      publishSeatRoster({ workers: [worker], profiles });
      const open = resolveSeatLaunch(worker, project, profiles);
      expect(open).toMatchObject({ harness: "codex", model: "gpt-6.1-terra", profileId: "codex-terra" });

      const spec = await restartSpecWithProjects([target()], "policy-seat", async () => [project]);
      expect(spec).toMatchObject({
        harness: open!.harness,
        model: open!.model,
        effort: open!.effort,
        profileId: open!.profileId,
      });
    });

    /* S0-I (UI-9): a registered worker seat asks the Bridge (POST /seats/open, dry run). */
    const bridgeLaunch = {
      harness: "codex",
      model: "gpt-6.1-terra",
      effort: "high",
      profileId: "codex-terra",
      accountId: "codex_work_1",
      accountSource: "seat-choice" as const,
      fast: true,
    };
    const reply = (launch = bridgeLaunch) => ({
      ok: true as const,
      dryRun: true,
      seat: { projectFolder: project.folder, seatId: worker.id, folder: worker.folder },
      launch,
      resume: "",
    });

    it("asks the Bridge for a registered worker seat and launches its answer", async () => {
      resetSeatRosterForTesting();
      publishSeatRoster({ workers: [worker], profiles });
      const askBridge = vi.fn(async () => reply());
      const spec = await restartSpecWithProjects([target()], "policy-seat", async () => [project], askBridge);
      expect(askBridge).toHaveBeenCalledWith({ seatId: "meridian-w3", projectFolder: project.folder, folder: worker.folder });
      expect(spec).toMatchObject({
        harness: "codex",
        model: "gpt-6.1-terra",
        effort: "high",
        profileId: "codex-terra",
        accountId: "codex_work_1",
        fast: true,
        folder: worker.folder,
        sessionId: "policy-seat",
      });
    });

    it("keeps the panel's own profile, as Restart always has", async () => {
      resetSeatRosterForTesting();
      publishSeatRoster({ workers: [worker], profiles });
      const withProfile = panel({ sessionId: "policy-seat", harness: "codex", folder: worker.folder, profileId: "codex-sol" });
      const spec = await restartSpecWithProjects([withProfile], "policy-seat", async () => [project], async () => reply());
      expect(spec?.profileId).toBe("codex-sol");
      expect(spec?.model).toBe("gpt-6.1-terra");
    });

    it("falls back to the cockpit's own resolution when the Bridge cannot answer", async () => {
      resetSeatRosterForTesting();
      publishSeatRoster({ workers: [worker], profiles });
      const local = restartSpecForSession([target()], "policy-seat", [project]);
      for (const askBridge of [
        async () => {
          throw new Error("bridge down");
        },
        async () => ({}) as never,
      ]) {
        const spec = await restartSpecWithProjects([target()], "policy-seat", async () => [project], askBridge);
        expect(spec).toEqual(local);
      }
    });

    it("never asks the Bridge about a seat that is not a registered worker", async () => {
      const askBridge = vi.fn(async () => reply());
      const free = panel({ sessionId: "free", harness: "grok", folder: "C:\scratch\free" });
      const desk = panel({ sessionId: "desk", harness: "claude", folder: HOME_BASE_FOLDER, seatRole: "desk" });
      resetSeatRosterForTesting();
      await restartSpecWithProjects([free], "free", async () => [project], askBridge);
      await restartSpecWithProjects([desk], "desk", async () => [project], askBridge);
      expect(askBridge).not.toHaveBeenCalled();
    });

    it("falls back to the cached roster when the project list cannot be read", async () => {
      resetSeatRosterForTesting();
      publishSeatRoster({ workers: [worker], profiles });
      const spec = await restartSpecWithProjects([target()], "policy-seat", async () => {
        throw new Error("bridge down");
      });
      expect(spec).toEqual(restartSpecForSession([target()], "policy-seat"));
    });
  });

  it("restarts a registered seat via cached seat roster when projects argument is omitted", () => {
    resetSeatRosterForTesting();
    const target = panel({
      sessionId: "cached-seat",
      harness: "codex",
      folder: "C:\\Projects\\Meridian\\w2",
      model: "stale-model",
      effort: "low",
    });

    publishSeatRoster({
      workers: [
        {
          id: "meridian-w2",
          folder: "C:\\Projects\\Meridian\\w2",
          harness: "codex",
          lastProfileId: "codex-high",
        },
      ],
      profiles: [
        {
          id: "codex-high",
          label: "Codex High",
          harness: "codex",
          model: "gpt-5.6-sol",
          effort: "high",
        } as any,
      ],
    });

    const spec = restartSpecForSession([target], "cached-seat");
    expect(spec).toMatchObject({
      harness: "codex",
      model: "gpt-5.6-sol",
      effort: "high",
      profileId: "codex-high",
    });
  });

  it("re-resolves a registered seat's account on restart: explicit pick, else policy primary, else the default", () => {
    resetSeatRosterForTesting();
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    const target = panel({
      sessionId: "codex-account",
      harness: "codex",
      folder: "C:\\Projects\\Meridian\\w2",
      model: "gpt-6",
      accountId: "codex_personal",
    });
    const workers = [
      { id: "meridian-w2", folder: "C:\\Projects\\Meridian\\w2", harness: "codex", lastProfileId: null },
    ];
    const accounts = [
      { id: "codex_personal", label: "Codex Personal", provider: "codex" },
      { id: "codex_work_1", label: "Codex Work 1", provider: "codex" },
    ];
    const policy = {
      enabled: true,
      policies: [
        { provider: "codex", primary: "codex_work_1", fallbackOrder: ["codex_personal"], automaticFallback: true },
        { provider: "claude", primary: "claude_personal", fallbackOrder: [], automaticFallback: false },
      ],
    };

    // The dead process ran on Personal; with nothing remembered the rail
    // policy's primary wins the restart.
    publishSeatRoster({ workers: workers as any, profiles: [], accounts, accountPolicy: policy });
    expect(restartSpecForSession([target], "codex-account")?.accountId).toBe("codex_work_1");

    // An explicit per-seat pick beats the policy.
    store.set(seatChoiceStorageKey("C:\\Projects\\Meridian\\w2"), "codex_personal");
    expect(restartSpecForSession([target], "codex-account")?.accountId).toBe("codex_personal");

    // Routing switched off and nothing remembered: the house default.
    store.clear();
    publishSeatRoster({
      workers: workers as any,
      profiles: [],
      accounts,
      accountPolicy: { ...policy, enabled: false },
    });
    expect(restartSpecForSession([target], "codex-account")?.accountId).toBe("codex_personal");

    vi.unstubAllGlobals();
    resetSeatRosterForTesting();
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

  it("returns fresh for a Home Base seat with no valid pin", async () => {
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
      throw new Error("should not read seats");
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
