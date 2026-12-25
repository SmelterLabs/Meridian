import { resolve as pathResolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  killTreeCommand,
  scrubChildEnv,
  spawnBoundedProcess,
  type ProcessRunner,
} from "./bounded-spawn.js";
import {
  ALL_CLI_IDS,
  CliUpdatesManager,
  fetchLiveRuntimeSessions,
  fetchRuntimeSessions,
  validateRefreshBody,
  validateRunBody,
  type CliUpdatesManagerDeps,
} from "./cli-updates.js";
import {
  compareSemver,
  fetchNpmLatestVersion,
  isNewerVersion,
  resolveDetectorDeps,
  type CliDetectorDeps,
  type DetectedCli,
  type FileSystemDeps,
} from "./cli-update-providers.js";

const emptyFs: FileSystemDeps = {
  fileExists: async () => false,
  readTextFile: async () => "",
};

const fakeRunner: ProcessRunner = async () => ({
  exitCode: 0,
  signal: null,
  stdout: "",
  stderr: "",
  timedOut: false,
  aborted: false,
});

describe("cli-updates validation", () => {
  it("validates run body with strict JSON object and id schema", () => {
    // Valid: {} -> all six
    expect(validateRunBody({})).toEqual({ ok: true, status: 200, ids: ALL_CLI_IDS });

    // Valid: specific id
    expect(validateRunBody({ ids: ["codex"] })).toEqual({
      ok: true,
      status: 200,
      ids: ["codex"],
    });

    // Valid: multiple ids
    expect(validateRunBody({ ids: ["claude", "grok"] })).toEqual({
      ok: true,
      status: 200,
      ids: ["claude", "grok"],
    });

    // Invalid: non-object
    expect(validateRunBody("string").ok).toBe(false);
    expect(validateRunBody(null).ok).toBe(false);
    expect(validateRunBody([]).ok).toBe(false);

    // Invalid: extra keys
    expect(validateRunBody({ ids: ["codex"], extra: 1 }).ok).toBe(false);
    expect(validateRunBody({ command: "evil" }).ok).toBe(false);

    // Invalid: empty ids array
    expect(validateRunBody({ ids: [] }).ok).toBe(false);

    // Invalid: duplicate ids
    expect(validateRunBody({ ids: ["codex", "codex"] }).ok).toBe(false);

    // Invalid: unknown id
    expect(validateRunBody({ ids: ["unknown-cli"] }).ok).toBe(false);

    // Invalid: non-string id
    expect(validateRunBody({ ids: [123] }).ok).toBe(false);
  });

  it("validates refresh body with strict empty object schema", () => {
    expect(validateRefreshBody({})).toEqual({ ok: true, status: 200 });

    expect(validateRefreshBody({ anything: 1 }).ok).toBe(false);
    expect(validateRefreshBody(null).ok).toBe(false);
    expect(validateRefreshBody([]).ok).toBe(false);
    expect(validateRefreshBody("not-json").ok).toBe(false);
  });
});

describe("fetchRuntimeSessions", () => {
  it("counts live sessions by harness from runtime list", async () => {
    const fakeFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify([
          { id: "s1", alive: true, harness: "claude" },
          { id: "s2", alive: false, harness: "claude" },
          { id: "s3", alive: true, harness: "codex" },
          ...["cmd", "powershell", "pwsh", "bash", "wsl"].map(harness => ({ id: harness, alive: true, harness })),
        ]),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const counts = await fetchRuntimeSessions("http://127.0.0.1:8750", "token", fakeFetch);
    expect(counts).not.toBeNull();
    expect(counts!.get("claude")).toBe(1);
    expect(counts!.get("codex")).toBe(1);
    for (const shell of ["cmd", "powershell", "pwsh", "bash", "wsl"]) expect(counts!.get(shell)).toBe(1);
    expect(counts!.get("grok")).toBeUndefined();
  });

  it("gives a tile's folder name only to a caller that asks for it, and never its path", async () => {
    const fakeFetch: typeof fetch = async () =>
      new Response(JSON.stringify([
        { id: "s1", alive: true, harness: "claude", folder: "D:\\work\\storefront\\" },
        { id: "s2", alive: true, harness: "codex" },
      ]), { status: 200 });
    // Diagnostics reads the same listing and must not carry where a terminal is open.
    expect(await fetchLiveRuntimeSessions("http://127.0.0.1:8750", "token", fakeFetch)).toEqual([
      { id: "s1", harness: "claude" }, { id: "s2", harness: "codex" },
    ]);
    expect(await fetchLiveRuntimeSessions("http://127.0.0.1:8750", "token", fakeFetch, 5000, true)).toEqual([
      { id: "s1", harness: "claude", folder: "storefront" }, { id: "s2", harness: "codex" },
    ]);
  });

  it("returns null if response is non-200 or network fails", async () => {
    const errorFetch: typeof fetch = async () =>
      new Response("Internal Server Error", { status: 500 });
    const counts = await fetchRuntimeSessions("http://127.0.0.1:8750", "token", errorFetch);
    expect(counts).toBeNull();
  });

  it("returns null if payload is malformed or not an array", async () => {
    const badJsonFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ notAnArray: true }), { status: 200 });
    const counts = await fetchRuntimeSessions("http://127.0.0.1:8750", "token", badJsonFetch);
    expect(counts).toBeNull();
  });

  it("returns null for safety if an unknown harness is encountered", async () => {
    const unknownHarnessFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify([
          { id: "s1", alive: true, harness: "unknown_custom_agent" },
        ]),
        { status: 200 },
      );
    const counts = await fetchRuntimeSessions("http://127.0.0.1:8750", "token", unknownHarnessFetch);
    expect(counts).toBeNull();
  });
});

describe("CliUpdatesManager", () => {
  function makeManager(overrides?: Partial<CliUpdatesManagerDeps>): {
    manager: CliUpdatesManager;
    sessionMap: Map<string, number>;
  } {
    const sessionMap = new Map<string, number>();
    const deps: CliUpdatesManagerDeps = {
      platform: "win32",
      env: {},
      fs: emptyFs,
      runner: fakeRunner,
      termhostOrigin: "http://127.0.0.1:8750",
      token: "test-token",
      listSessions: async () => new Map(sessionMap),
      externalProcessScanner: async () => [],
      ...overrides,
    };
    const manager = new CliUpdatesManager(deps);
    return { manager, sessionMap };
  }

  it("claims update job synchronously with 202 and single-flight snapshot", async () => {
    const { manager } = makeManager();

    const claim = manager.startUpdate(["codex"]);
    expect(claim.ok).toBe(true);
    expect(claim.status).toBe(202);
    expect(claim.snapshot?.running).toBe(true);
    expect(claim.snapshot?.jobId).toBeTruthy();

    const codexRow = claim.snapshot?.rows.find((r) => r.id === "codex");
    expect(codexRow?.state).toBe("queued");
    expect(codexRow?.canUpdate).toBe(false);

    // Concurrent startUpdate rejects with 409
    const second = manager.startUpdate(["claude"]);
    expect(second.ok).toBe(false);
    expect(second.status).toBe(409);
    expect(second.code).toBe("cli_update_in_progress");

    // Concurrent refresh rejects with 409
    await expect(manager.refresh()).rejects.toMatchObject({
      status: 409,
      code: "cli_update_in_progress",
    });

    await manager.close();
  });

  it("rejects run with 409 when PTY start is in flight", async () => {
    const { manager } = makeManager();

    manager.incrementInFlightStarts();
    expect(manager.getInFlightStarts()).toBe(1);

    const claim = manager.startUpdate(["codex"]);
    expect(claim.ok).toBe(false);
    expect(claim.status).toBe(409);
    expect(claim.code).toBe("pty_start_in_progress");

    manager.decrementInFlightStarts();
    expect(manager.getInFlightStarts()).toBe(0);

    const admitted = manager.startUpdate(["codex"]);
    expect(admitted.ok).toBe(true);
    expect(admitted.status).toBe(202);

    await manager.close();
  });

  it("coalesces concurrent refresh calls into single flight", async () => {
    let detectCalls = 0;
    const { manager } = makeManager({
      detectInstalledClis: async () => {
        detectCalls++;
        await new Promise((r) => setTimeout(r, 20));
        return ALL_CLI_IDS.map((id) => ({
          id,
          name: id,
          version: "1.0.0",
          previousVersion: null,
          installation: null,
          state: "ready",
          detail: "Ready",
          canUpdate: true,
          activeSessions: 0,
        }));
      },
    });

    const [snap1, snap2] = await Promise.all([manager.refresh(), manager.refresh()]);
    expect(detectCalls).toBe(1);
    expect(snap1.checkedAt).toBe(snap2.checkedAt);
  });

  it("makes a target with an open tile wait for it and proceeds with the others", async () => {
    let codexRun = false;
    let claudeRun = false;

    const fakeDetect = async (id: string): Promise<DetectedCli> => ({
      id: id as any,
      name: id,
      version: "1.0.0",
      installation: "C:\\bin",
      state: "ready",
      detail: "Ready",
      supported: true,
      updateCommand: {
        executable: "update.exe",
        args: ["run"],
        cwd: "C:\\",
        env: {},
        timeoutMs: 5000,
      },
      verifyPostUpdate: async () => "1.1.0",
    });

    const { manager, sessionMap } = makeManager({
      detectCli: fakeDetect as any,
      fetchLatestVersion: async () => "1.1.0",
      runner: async (exe, args) => {
        if (args.includes("run")) {
          return {
            exitCode: 0,
            signal: null,
            stdout: "",
            stderr: "",
            timedOut: false,
            aborted: false,
          };
        }
        return fakeRunner(exe, args);
      },
    });

    // Make Claude busy with 1 active session; Codex idle
    sessionMap.set("claude", 1);
    sessionMap.set("codex", 0);

    const claim = manager.startUpdate(["claude", "codex"]);
    expect(claim.ok).toBe(true);

    // Wait for background job to finish
    while (manager.isUpdateRunning()) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const finalSnap = await manager.getSnapshot();
    const claudeRow = finalSnap.rows.find((r) => r.id === "claude");
    const codexRow = finalSnap.rows.find((r) => r.id === "codex");

    // An updater that replaces files in place needs the CLI free: the update waits, shown, for the tile.
    expect(claudeRow?.state).toBe("waiting");
    expect(claudeRow?.updateAvailable).toBe(true);
    expect(claudeRow?.canUpdate).toBe(false);
    expect(claudeRow?.detail).toBe("Waiting for the Meridian terminal tile to be closed.");
    expect(claudeRun).toBe(false);
    manager.cancelWaiting(["claude"]);
    expect(codexRow?.state).toBe("updated");
    expect(codexRow?.version).toBe("1.1.0");
    expect(codexRow?.previousVersion).toBe("1.0.0");
    expect(codexRow?.updateAvailable).toBe(false);
    expect(codexRow?.canUpdate).toBe(false);
  });

  it("reports 'current' when version is unchanged and 'failed' on exit nonzero", async () => {
    const fakeDetect = async (id: string): Promise<DetectedCli> => ({
      id: id as any,
      name: id,
      version: "2.0.0",
      installation: "C:\\bin",
      state: "ready",
      detail: "Ready",
      supported: true,
      updateCommand: {
        executable: "update.exe",
        args: [id],
        cwd: "C:\\",
        env: {},
        timeoutMs: 5000,
      },
      verifyPostUpdate: async () => (id === "grok" ? "2.0.0" : "2.1.0"),
    });

    const { manager } = makeManager({
      detectCli: fakeDetect as any,
      runner: async (_exe, args) => {
        if (args.includes("antigravity")) {
          return {
            exitCode: 1,
            signal: null,
            stdout: "",
            stderr: "fail",
            timedOut: false,
            aborted: false,
          };
        }
        return {
          exitCode: 0,
          signal: null,
          stdout: "",
          stderr: "",
          timedOut: false,
          aborted: false,
        };
      },
    });

    manager.startUpdate(["grok", "antigravity"]);
    while (manager.isUpdateRunning()) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const snap = await manager.getSnapshot();
    const grokRow = snap.rows.find((r) => r.id === "grok");
    const agyRow = snap.rows.find((r) => r.id === "antigravity");

    // Grok: unchanged -> current with "No version change observed"
    expect(grokRow?.state).toBe("current");
    expect(grokRow?.version).toBe("2.0.0");
    expect(grokRow?.detail).toBe("No version change observed (version 2.0.0)");

    // Without a latest version, a failure alone does not prove an update is available.
    expect(agyRow?.state).toBe("failed");
    expect(agyRow?.detail).toContain("exit code 1");
    expect(agyRow?.canUpdate).toBe(false);
  });

  it("serializes refresh and startUpdate, rejecting update during refresh and fencing stale commits", async () => {
    let resolveRefresh: (() => void) | null = null;
    const { manager } = makeManager({
      detectInstalledClis: async () => {
        await new Promise<void>((r) => {
          resolveRefresh = r;
        });
        return ALL_CLI_IDS.map((id) => ({
          id,
          name: id,
          version: "1.0.0",
          previousVersion: null,
          installation: "C:\\bin",
          state: "ready" as const,
          detail: "Ready to update",
          canUpdate: true,
          activeSessions: 0,
        }));
      },
      detectCli: (async (id: string) => ({
        id,
        name: id,
        version: "1.0.0",
        installation: "C:\\bin",
        state: "ready",
        detail: "Ready",
        supported: true,
        updateCommand: {
          executable: "update.exe",
          args: [id],
          cwd: "C:\\",
          env: {},
          timeoutMs: 5000,
        },
        verifyPostUpdate: async () => "2.0.0",
      })) as any,
    });

    // Start a refresh that stays held
    const refreshPromise = manager.refresh();

    // Calling startUpdate while refresh is in progress must reject with 409 refresh_in_progress
    const runClaim = manager.startUpdate(["codex"]);
    expect(runClaim.ok).toBe(false);
    expect(runClaim.status).toBe(409);
    expect(runClaim.code).toBe("refresh_in_progress");

    // Release refresh (discovery begins a tick after the request: it waits for the start-up repair)
    await new Promise((resolve) => setTimeout(resolve, 0));
    resolveRefresh!();
    await refreshPromise;


    // Now startUpdate succeeds
    const admitted = manager.startUpdate(["codex"]);
    expect(admitted.ok).toBe(true);

    // Refresh while update is running must reject with 409 cli_update_in_progress
    await expect(manager.refresh()).rejects.toMatchObject({
      status: 409,
      code: "cli_update_in_progress",
    });

    while (manager.isUpdateRunning()) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const snap = await manager.getSnapshot();
    const codex = snap.rows.find((r) => r.id === "codex");
    expect(codex?.state).toBe("updated");
    expect(codex?.version).toBe("2.0.0");
  });

  it("populates real detected version/installation for failed rows when started without prior GET and leaves unselected rows ready", async () => {
    const { manager } = makeManager({
      fetchLatestVersion: async () => "1.6.0",
      detectCli: (async (id: string) => ({
        id,
        name: id,
        version: "1.5.0",
        installation: `C:\\Program Files\\${id}`,
        state: "ready",
        detail: "Ready to update",
        supported: true,
        updateCommand: {
          executable: "fail.exe",
          args: [id],
          cwd: "C:\\",
          env: {},
          timeoutMs: 5000,
        },
        verifyPostUpdate: async () => null, // fails verification
      })) as any,
      runner: async () => ({
        exitCode: 1,
        signal: null,
        stdout: "",
        stderr: "Update failed",
        timedOut: false,
        aborted: false,
      }),
    });

    // Start update for only codex without any prior getSnapshot() / refresh()
    const claim = manager.startUpdate(["codex"]);
    expect(claim.ok).toBe(true);

    // Initial snapshot: codex is queued; claude is NOT queued
    const codexClaim = claim.snapshot?.rows.find((r) => r.id === "codex");
    const claudeClaim = claim.snapshot?.rows.find((r) => r.id === "claude");
    expect(codexClaim?.state).toBe("queued");
    expect(claudeClaim?.state).toBe("ready");

    while (manager.isUpdateRunning()) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const finalSnap = await manager.getSnapshot();
    const codexRow = finalSnap.rows.find((r) => r.id === "codex");
    const claudeRow = finalSnap.rows.find((r) => r.id === "claude");

    // Failed row has REAL detected version and installation, and allows retry
    expect(codexRow?.state).toBe("failed");
    expect(codexRow?.version).toBe("1.5.0");
    expect(codexRow?.installation).toBe("C:\\Program Files\\codex");
    expect(codexRow?.canUpdate).toBe(true);

    // Unselected rows are NOT left queued!
    expect(claudeRow?.state).toBe("ready");
    expect(claudeRow?.version).toBe("1.5.0");
    expect(claudeRow?.installation).toBe("C:\\Program Files\\claude");
  });

  it("catches provider throws per-target, sanitizes errors, and continues remaining targets", async () => {
    const { manager } = makeManager({
      detectCli: (async (id: string) => {
        if (id === "claude") {
          throw new Error("Disk read error in claude-code");
        }
        return {
          id,
          name: id,
          version: "1.0.0",
          installation: "C:\\bin",
          state: "ready",
          detail: "Ready",
          supported: true,
          updateCommand: {
            executable: "ok.exe",
            args: [id],
            cwd: "C:\\",
            env: {},
            timeoutMs: 5000,
          },
          verifyPostUpdate: async () => "1.1.0",
        };
      }) as any,
    });

    const claim = manager.startUpdate(["claude", "codex"]);
    expect(claim.ok).toBe(true);

    while (manager.isUpdateRunning()) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const snap = await manager.getSnapshot();
    const claudeRow = snap.rows.find((r) => r.id === "claude");
    const codexRow = snap.rows.find((r) => r.id === "codex");

    // Claude caught and marked failed with fixed message; private errors discarded
    // Since Claude detection threw and installation is unknown, cannot be retried
    expect(claudeRow?.state).toBe("failed");
    expect(claudeRow?.detail).toBe("The update stopped on an unexpected error. Choose Recheck to see what is installed.");
    expect(JSON.stringify(snap)).not.toContain("Disk read error");
    expect(claudeRow?.canUpdate).toBe(false);

    // Codex proceeded and succeeded
    expect(codexRow?.state).toBe("updated");
    expect(codexRow?.version).toBe("1.1.0");

    // Global job state is terminal
    expect(snap.running).toBe(false);
    expect(manager.isUpdateRunning()).toBe(false);
  });

  it("enforces sticky uncertain start block across subsequent calls", async () => {
    const { manager } = makeManager();

    manager.markUncertainStart();
    const blocked = manager.startUpdate(["codex"]);
    expect(blocked.ok).toBe(false);
    expect(blocked.status).toBe(409);
    expect(blocked.code).toBe("pty_start_uncertain");
    expect(blocked.error).toContain("Ambiguous PTY start outcome pending");

    // setUncertainStart(false) does not clear it: sticky for Bridge lifetime
    manager.setUncertainStart(false);
    const stillBlocked = manager.startUpdate(["codex"]);
    expect(stillBlocked.ok).toBe(false);
    expect(stillBlocked.status).toBe(409);
  });

  it("discards runner exception text and keeps secrets private", async () => {
    const { manager } = makeManager({
      detectCli: async (id: string) => ({
        id: id as any,
        name: id,
        version: "1.0.0",
        installation: "C:\\bin",
        state: "ready",
        detail: "Ready",
        supported: true,
        updateCommand: {
          executable: "cmd",
          args: [],
          cwd: "C:\\",
          env: {},
          timeoutMs: 100,
        },
        verifyPostUpdate: async () => "1.1.0",
      }),
      runner: async () => {
        throw new Error("fixture-secret-value");
      },
    });

    manager.startUpdate(["codex"]);
    while (manager.isUpdateRunning()) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const snap = await manager.getSnapshot();
    const codexRow = snap.rows.find((r) => r.id === "codex");
    expect(codexRow?.state).toBe("failed");
    expect(codexRow?.detail).toBe("The update stopped on an unexpected error. Choose Recheck to see what is installed.");
    expect(JSON.stringify(snap)).not.toContain("fixture-secret-value");
    expect(snap.running).toBe(false);
  });

  it("final listSessions rejection clears visible running and disables canUpdate", async () => {
    let callCount = 0;
    const { manager } = makeManager({
      listSessions: async () => {
        callCount++;
        if (callCount > 1) {
          throw new Error("fixture-safety-failure");
        }
        return new Map();
      },
    });

    manager.startUpdate(["codex"]);
    while (manager.isUpdateRunning()) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const snap = await manager.getSnapshot();
    expect(snap.running).toBe(false);
    expect(manager.isUpdateRunning()).toBe(false);
    expect(snap.finishedAt).not.toBeNull();
    for (const row of snap.rows) {
      expect(row.canUpdate).toBe(false);
    }
  });

  it("marks unselected rows unsupported with canUpdate false if discovery throws", async () => {
    const { manager } = makeManager({
      detectInstalledClis: async () => [
        {
          id: "codex" as any,
          name: "Codex",
          version: null,
          previousVersion: null,
          installation: null,
          state: "ready" as any,
          detail: "Ready",
          canUpdate: true,
          activeSessions: null,
        },
        {
          id: "claude" as any,
          name: "Claude",
          version: null,
          previousVersion: null,
          installation: null,
          state: "ready" as any,
          detail: "Ready",
          canUpdate: true,
          activeSessions: null,
        },
      ],
      detectCli: async (id: string) => {
        if (id === "claude") {
          throw new Error("unselected discovery threw");
        }
        return {
          id: id as any,
          name: id,
          version: "1.0.0",
          installation: "C:\\bin",
          state: "ready" as any,
          detail: "Ready",
          supported: true,
          updateCommand: {
            executable: "up.exe",
            args: [],
            cwd: "C:\\",
            env: {},
            timeoutMs: 5000,
          },
          verifyPostUpdate: async () => "1.1.0",
        };
      },
    });

    // Start only codex while snapshot has unpopulated claude
    manager.startUpdate(["codex"]);
    while (manager.isUpdateRunning()) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const snap = await manager.getSnapshot();
    const claudeRow = snap.rows.find((r) => r.id === "claude");
    expect(claudeRow?.state).toBe("unsupported");
    expect(claudeRow?.detail).toBe("Discovery failed");
    expect(claudeRow?.canUpdate).toBe(false);
  });

  it("settles background job on close without orphan processes", async () => {
    const { manager } = makeManager({
      detectCli: (async (id: string) => ({
        id,
        name: id,
        version: "1.0.0",
        installation: "C:\\bin",
        state: "ready",
        detail: "Ready",
        supported: true,
        updateCommand: {
          executable: "slow.exe",
          args: ["slow"],
          cwd: "C:\\",
          env: {},
          timeoutMs: 10000,
        },
        verifyPostUpdate: async () => "1.0.0",
      })) as any,
      runner: async (_exe, _args, options) => {
        if (options?.signal?.aborted) {
          return {
            exitCode: null,
            signal: "SIGABRT",
            stdout: "",
            stderr: "",
            timedOut: false,
            aborted: true,
          };
        }
        return new Promise((resolve) => {
          const onAbort = () => {
            resolve({
              exitCode: null,
              signal: "SIGABRT",
              stdout: "",
              stderr: "",
              timedOut: false,
              aborted: true,
            });
          };
          options?.signal?.addEventListener("abort", onAbort, { once: true });
        });
      },
    });

    manager.startUpdate(["codex"]);
    expect(manager.isUpdateRunning()).toBe(true);

    await manager.close();
    expect(manager.isUpdateRunning()).toBe(false);

    // After close, starting update fails with 503
    const afterClose = manager.startUpdate(["codex"]);
    expect(afterClose.status).toBe(503);
    expect(afterClose.code).toBe("shutting_down");
  });
});


it.skipIf(process.platform !== "win32")("closes a production-style inventory scanner with the current operation signal", async () => {
  let entered!: () => void;
  const began = new Promise<void>((resolve) => { entered = resolve; });
  let cancelled = false;
  const grokExe = "C:\\Users\\test\\.grok\\bin\\grok.exe";
  const runner: ProcessRunner = async (exe, _args, options) => {
    // The installed CLI answers its version; the process listing is what hangs.
    if (exe === grokExe) return { exitCode: 0, signal: null, stdout: "1.2.3", stderr: "", timedOut: false, aborted: false };
    entered();
    if (!options?.signal) throw Error("missing operation signal");
    return new Promise((resolve) => {
      const finish = () => { cancelled = true; resolve({ exitCode: null, signal: null,
        stdout: "", stderr: "", timedOut: false, aborted: true }); };
      if (options.signal!.aborted) finish();
      else options.signal!.addEventListener("abort", finish, { once: true });
    });
  };
  // This scanner is constructed before refresh creates its AbortController,
  // exactly as createProductionCliUpdatesManager constructs its dependencies.
  const fs = { fileExists: async (path: string) => path === grokExe, readTextFile: async () => "" };
  const manager = new CliUpdatesManager({ ...resolveDetectorDeps({ platform: "win32", env: { USERPROFILE: "C:\\Users\\test" }, fs, runner }),
    termhostOrigin: "fixture", token: "fixture", listSessions: async () => new Map() });
  const refresh = manager.getSnapshot();
  await began;
  await manager.close();
  await refresh;
  expect(cancelled).toBe(true);
  expect(manager.startUpdate().status).toBe(503);
});

describe("bounded-spawn", () => {
  it("resolves absolute taskkill.exe under SystemRoot", () => {
    expect(killTreeCommand("X:\\Win")).toBe(pathResolve("X:\\Win", "System32", "taskkill.exe"));
    expect(killTreeCommand()).toBe(
      pathResolve(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
    );
  });

  it("scrubChildEnv strips secrets, AUTHORIZATION, and optionally harness-nesting vars", () => {
    const raw: NodeJS.ProcessEnv = {
      PATH: "C:\\bin",
      ANTHROPIC_API_KEY: "secret",
      CLAUDE_CODE_OAUTH_TOKEN: "token",
      AUTHORIZATION: "Bearer secret",
      CLAUDECODE: "1",
      MERIDIAN_EXTRA: "x",
    };
    const accountClean = scrubChildEnv(raw);
    expect(accountClean.PATH).toBe("C:\\bin");
    expect(accountClean).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(accountClean).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    expect(accountClean).not.toHaveProperty("AUTHORIZATION");
    expect(accountClean.CLAUDECODE).toBe("1");

    const cliClean = scrubChildEnv(raw, { stripHarnessNesting: true });
    expect(cliClean.PATH).toBe("C:\\bin");
    expect(cliClean).not.toHaveProperty("CLAUDECODE");
    expect(cliClean).not.toHaveProperty("MERIDIAN_EXTRA");
  });

  it("spawnBoundedProcess captures stdout, caps output, and terminates on timeout", async () => {
    const ok = await spawnBoundedProcess(process.execPath, ["-e", "process.stdout.write('hello')"]);
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout).toBe("hello");
    expect(ok.timedOut).toBe(false);

    const capped = await spawnBoundedProcess(
      process.execPath,
      ["-e", "process.stdout.write('a'.repeat(4096))"],
      { maxOutputBytes: 64 },
    );
    expect(capped.stdout.length).toBe(64);

    const timedOut = await spawnBoundedProcess(
      process.execPath,
      ["-e", "setTimeout(() => {}, 10000)"],
      { timeoutMs: 150 },
    );
    expect(timedOut.timedOut).toBe(true);
  });
});

describe("CLI latest-version detection", () => {
  it("compares semver strings including prereleases accurately", () => {
    expect(compareSemver("1.2.0", "1.3.0")).toBeLessThan(0);
    expect(compareSemver("1.10.0", "1.2.0")).toBeGreaterThan(0);
    expect(compareSemver("2.0.0-rc.1", "2.0.0")).toBeLessThan(0);
    expect(compareSemver("2.0.0", "2.0.0")).toBe(0);
    expect(isNewerVersion("1.2.3", "1.2.4")).toBe(true);
    expect(isNewerVersion("1.2.4", "1.2.4")).toBe(false);
    expect(isNewerVersion("1.3.0", "1.2.9")).toBe(false);
  });

  it("fetches latest npm version and returns null on invalid or failed responses", async () => {
    const okFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ version: "2.4.1" }), { status: 200 });
    expect(await fetchNpmLatestVersion("@anthropic-ai/claude-code", undefined, okFetch)).toBe("2.4.1");

    const badFetch: typeof fetch = async () => new Response("Not Found", { status: 404 });
    expect(await fetchNpmLatestVersion("@anthropic-ai/claude-code", undefined, badFetch)).toBeNull();
  });

  it("populates latestVersion and updateAvailable in refresh when fetchLatestVersion is configured", async () => {
    const manager = new CliUpdatesManager({
      platform: "win32",
      env: {},
      fs: emptyFs,
      runner: fakeRunner,
      termhostOrigin: "http://127.0.0.1:8750",
      token: "test",
      listSessions: async () => new Map(),
      detectInstalledClis: async () =>
        ALL_CLI_IDS.map((id) => ({
          id,
          name: id,
          version: id === "claude" ? "2.0.0" : "1.0.0",
          previousVersion: null,
          installation: `C:/cli/${id}`,
          state: "ready",
          detail: "Ready",
          canUpdate: true,
          activeSessions: null,
        })),
      fetchLatestVersion: async (pkg) => {
        if (pkg === "@anthropic-ai/claude-code") return "2.1.0";
        if (pkg === "@openai/codex") return "1.0.0";
        return null;
      },
    });

    const snapshot = await manager.refresh();
    const claude = snapshot.rows.find((r) => r.id === "claude");
    const codex = snapshot.rows.find((r) => r.id === "codex");
    const grok = snapshot.rows.find((r) => r.id === "grok");
    expect(claude?.latestVersion).toBe("2.1.0");
    expect(claude?.updateAvailable).toBe(true);
    expect(claude).toMatchObject({ state: "ready", canUpdate: true });
    expect(codex?.latestVersion).toBe("1.0.0");
    expect(codex?.updateAvailable).toBe(false);
    expect(codex).toMatchObject({ state: "current", detail: "Up to date", canUpdate: false });
    const opencode = snapshot.rows.find((r) => r.id === "opencode");
    expect(opencode?.updateAvailable).toBeUndefined();
    expect(opencode).toMatchObject({ latestVersion: null, detail: "Latest version unknown", canUpdate: false });
    expect(grok?.latestVersion).toBeUndefined();
    expect(grok?.updateAvailable).toBeUndefined();
    expect(grok).toMatchObject({ detail: "Latest version unknown", canUpdate: false });
  });

  it("re-queries npm on getSnapshot after latestVersionTtlMs and preserves known latestVersion on transient null", async () => {
    let clock = 1_000_000;
    let claudeLatest: string | null = "2.0.0";
    let fetchCalls = 0;

    const manager = new CliUpdatesManager({
      platform: "win32",
      env: {},
      fs: emptyFs,
      runner: fakeRunner,
      termhostOrigin: "http://127.0.0.1:8750",
      token: "test",
      now: () => clock,
      latestVersionTtlMs: 30_000,
      listSessions: async () => new Map(),
      detectInstalledClis: async () =>
        ALL_CLI_IDS.map((id) => ({
          id,
          name: id,
          version: id === "claude" ? "2.0.0" : "1.0.0",
          previousVersion: null,
          installation: `C:/cli/${id}`,
          state: "ready",
          detail: "Ready",
          canUpdate: true,
          activeSessions: null,
        })),
      fetchLatestVersion: async (pkg) => {
        fetchCalls++;
        if (pkg === "@anthropic-ai/claude-code") return claudeLatest;
        return "1.0.0";
      },
    });

    const first = await manager.getSnapshot();
    expect(first.rows.find((r) => r.id === "claude")?.updateAvailable).toBe(false);
    expect(first.rows.find((r) => r.id === "claude")?.canUpdate).toBe(false);
    const callsAfterFirst = fetchCalls;

    // Before TTL expires: cached snapshot returned without hitting npm again
    clock += 10_000;
    claudeLatest = "2.2.0";
    const cached = await manager.getSnapshot();
    expect(fetchCalls).toBe(callsAfterFirst);
    expect(cached.rows.find((r) => r.id === "claude")?.updateAvailable).toBe(false);

    // After TTL expires: getSnapshot re-queries npm and picks up 2.2.0 without rewriting checkedAt
    clock += 25_000;
    const refreshed = await manager.getSnapshot();
    expect(fetchCalls).toBeGreaterThan(callsAfterFirst);
    expect(refreshed.checkedAt).toBe(first.checkedAt);
    expect(refreshed.rows.find((r) => r.id === "claude")?.latestVersion).toBe("2.2.0");
    expect(refreshed.rows.find((r) => r.id === "claude")?.updateAvailable).toBe(true);
    expect(refreshed.rows.find((r) => r.id === "claude")).toMatchObject({
      state: "ready", detail: "Ready to update", canUpdate: true,
    });

    // Transient npm failure (null) after another TTL preserves the known latestVersion 2.2.0
    clock += 35_000;
    claudeLatest = null;
    const afterTransientFailure = await manager.getSnapshot();
    expect(afterTransientFailure.rows.find((r) => r.id === "claude")?.latestVersion).toBe("2.2.0");
    expect(afterTransientFailure.rows.find((r) => r.id === "claude")?.updateAvailable).toBe(true);
    clock += 35_000;
    claudeLatest = "2.0.0";
    const current = await manager.getSnapshot();
    expect(current.rows.find((r) => r.id === "claude")).toMatchObject({
      state: "current", detail: "Up to date", canUpdate: false, updateAvailable: false,
    });
  });

  it("re-checks rows in use on getSnapshot and clears a stale outside program and tile once idle", async () => {
    const appdata = "C:\\Users\\test\\AppData\\Roaming";
    const codexExe = `${appdata}\\npm\\node_modules\\@openai\\codex\\bin\\codex.js`;
    let procs: { pid: number; executablePath?: string | null; commandLine?: string | null }[] | null = [
      { pid: 111228, executablePath: "C:\\Program Files\\nodejs\\node.exe", commandLine: `node ${codexExe}` },
    ];
    let liveClaudeTiles = 1;

    const manager = new CliUpdatesManager({
      platform: "win32",
      env: { APPDATA: appdata },
      fs: emptyFs,
      runner: fakeRunner,
      termhostOrigin: "http://127.0.0.1:8750",
      token: "test",
      listSessions: async () => new Map(liveClaudeTiles > 0 ? [["claude", liveClaudeTiles]] : []),
      externalProcessScanner: async () => procs,
      detectInstalledClis: async () =>
        ALL_CLI_IDS.map((id) => ({
          id,
          name: id,
          version: "1.0.0",
          previousVersion: null,
          installation: `C:/cli/${id}`,
          state: "ready" as const,
          detail: "Ready to update",
          canUpdate: true,
          activeSessions: null,
          ...(id === "codex" ? { blocker: { kind: "outside" as const, program: "node.exe", pid: 111228 } } : {}),
        })),
      fetchLatestVersion: async (pkg) =>
        pkg === "@openai/codex" || pkg === "@anthropic-ai/claude-code" ? "2.0.0" : "1.0.0",
    });

    const first = await manager.getSnapshot();
    // In use is said, and the button stays: an update of these rows waits for a free moment.
    expect(first.rows.find((r) => r.id === "codex")).toMatchObject({
      state: "ready",
      canUpdate: true,
      whenFree: true,
      updateAvailable: true,
      detail: "In use by node.exe. The update waits for a free moment.",
    });
    expect(first.rows.find((r) => r.id === "claude")).toMatchObject({
      state: "ready",
      canUpdate: true,
      whenFree: true,
      updateAvailable: true,
      detail: "Open in a Meridian terminal tile. The update waits for a free moment.",
      blocker: { kind: "tile" },
    });

    // While process and tile are still active, getSnapshot keeps saying so.
    const stillBusy = await manager.getSnapshot();
    expect(stillBusy.rows.find((r) => r.id === "codex")?.blocker).toMatchObject({ kind: "outside" });
    expect(stillBusy.rows.find((r) => r.id === "claude")?.blocker).toMatchObject({ kind: "tile" });

    // A process list that cannot be read is said too.
    procs = null;
    const scanFailed = await manager.getSnapshot();
    expect(scanFailed.rows.find((r) => r.id === "codex")).toMatchObject({
      state: "ready",
      canUpdate: true,
      detail: "Could not check which programs are running. The update waits for a free moment.",
    });

    // Once external process exits and tile closes, getSnapshot clears both locks without manual refresh.
    procs = [];
    liveClaudeTiles = 0;
    const cleared = await manager.getSnapshot();
    expect(cleared.rows.find((r) => r.id === "codex")).toMatchObject({
      state: "ready",
      detail: "Ready to update",
      canUpdate: true,
      updateAvailable: true,
      activeSessions: 0,
    });
    expect(cleared.rows.find((r) => r.id === "claude")).toMatchObject({
      state: "ready",
      detail: "Ready to update",
      canUpdate: true,
      updateAvailable: true,
      activeSessions: 0,
    });
  });
});
