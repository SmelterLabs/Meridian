import { describe, expect, it } from "vitest";
import {
  ALL_CLI_IDS,
  defaultFileSystem,
  createDefaultExternalProcessScanner,
  isValidMuseCmdShim,
  detectCli,
  detectInstalledClis,
  findCliProcesses,
  isExternalProcessRunningForCli,
  outsideBlocker,
  usingProgram,
  programName,
  isValidVersionString,
  type CliDetectorDeps,
  type ExternalProcessInfo,
  type ExternalProcessScanner,
  type FileSystemDeps,
} from "./cli-update-providers.js";
import type { ProcessRunner } from "./bounded-spawn.js";
import { CliUpdatesManager } from "./cli-updates.js";
import { findOpenCodeProgram, openCodePrefixes } from "./opencode-install.js";

function createMockFs(files: Record<string, string>, directories: string[] = []): FileSystemDeps {
  const norm: Record<string, string> = {};
  for (const [k, v] of Object.entries(files)) {
    norm[k.toLowerCase().replace(/\//g, "\\")] = v;
  }
  const dirSet = new Set(directories.map((d) => d.toLowerCase().replace(/\//g, "\\")));
  return {
    async fileExists(path: string): Promise<boolean> {
      const key = path.toLowerCase().replace(/\//g, "\\");
      return Object.prototype.hasOwnProperty.call(norm, key);
    },
    async pathExists(path: string): Promise<boolean> {
      const key = path.toLowerCase().replace(/\//g, "\\");
      return Object.prototype.hasOwnProperty.call(norm, key) || dirSet.has(key);
    },
    async readTextFile(path: string): Promise<string> {
      const key = path.toLowerCase().replace(/\//g, "\\");
      if (Object.prototype.hasOwnProperty.call(norm, key)) {
        return norm[key]!;
      }
      throw new Error(`File not found: ${path}`);
    },
  };
}

describe("cli-update-providers", () => {
  const fakeRunner: ProcessRunner = async (exe, args) => {
    if (args.some((arg) => arg.includes("Get-CimInstance"))) {
      return { exitCode: 0, signal: null, stdout: "[]", stderr: "", timedOut: false, aborted: false };
    }
    if (args.includes("--version")) {
      if (exe.includes("grok")) {
        return {
          exitCode: 0,
          signal: null,
          stdout: "grok 1.0.50 (c58f321264ba) [stable]\n",
          stderr: "",
          timedOut: false,
          aborted: false,
        };
      }
      if (exe.includes("agy")) {
        return {
          exitCode: 0,
          signal: null,
          stdout: "1.3.3\n",
          stderr: "",
          timedOut: false,
          aborted: false,
        };
      }
    }
    return {
      exitCode: 0,
      signal: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      aborted: false,
    };
  };

  it("marks all providers unsupported on non-Windows platforms", async () => {
    const deps: CliDetectorDeps = {
      platform: "linux",
      env: {},
      fs: createMockFs({}),
      runner: fakeRunner,
    };
    const rows = await detectInstalledClis(deps);
    expect(rows).toHaveLength(6);
    for (const row of rows) {
      expect(row.state).toBe("unsupported");
      expect(row.canUpdate).toBe(false);
      expect(row.detail).toBe("Windows host only");
    }
  });

  it("handles missing environment roots gracefully", async () => {
    const deps: CliDetectorDeps = {
      platform: "win32",
      env: {},
      fs: createMockFs({}),
      runner: fakeRunner,
    };
    for (const id of ALL_CLI_IDS) {
      const detected = await detectCli(id, deps);
      expect(detected.state).toBe("missing");
      expect(detected.supported).toBe(false);
    }
  });

  describe("Claude provider", () => {
    const appdata = "C:\\Users\\test\\AppData\\Roaming";
    const claudeDir = `${appdata}\\npm\\node_modules\\@anthropic-ai\\claude-code`;
    const npmCli = `${appdata}\\npm\\node_modules\\npm\\bin\\npm-cli.js`;

    it("detects valid Claude installation and formats update command", async () => {
      const fs = createMockFs({
        [`${claudeDir}\\bin\\claude.exe`]: "binary",
        [`${claudeDir}\\package.json`]: JSON.stringify({
          name: "@anthropic-ai/claude-code",
          version: "2.1.296",
        }),
        [npmCli]: "cli",
      });
      const deps: CliDetectorDeps = {
        platform: "win32",
        env: { APPDATA: appdata },
        fs,
        runner: fakeRunner,
        nodePath: "C:\\Program Files\\nodejs\\node.exe",
      };
      const res = await detectCli("claude", deps);
      expect(res.state).toBe("ready");
      expect(res.version).toBe("2.1.296");
      expect(res.supported).toBe(true);
      expect(res.updateCommand).toEqual({
        executable: "C:\\Program Files\\nodejs\\node.exe",
        args: [
          npmCli,
          "install",
          "--global",
          "--prefix",
          `${appdata}\\npm`,
          "@anthropic-ai/claude-code@latest",
          "--no-fund",
          "--no-audit",
        ],
        cwd: `${appdata}\\npm`,
        env: { APPDATA: appdata },
        timeoutMs: 300_000,
      });
    });

    it("rejects Claude if launch binary is missing", async () => {
      const fs = createMockFs({
        [`${claudeDir}\\package.json`]: JSON.stringify({
          name: "@anthropic-ai/claude-code",
          version: "2.1.296",
        }),
        [npmCli]: "cli",
      });
      const deps: CliDetectorDeps = {
        platform: "win32",
        env: { APPDATA: appdata },
        fs,
        runner: fakeRunner,
      };
      const res = await detectCli("claude", deps);
      expect(res.state).toBe("missing");
      expect(res.supported).toBe(false);
    });

    it("rejects Claude if package.json has wrong package name", async () => {
      const fs = createMockFs({
        [`${claudeDir}\\bin\\claude.exe`]: "binary",
        [`${claudeDir}\\package.json`]: JSON.stringify({
          name: "unrelated-package",
          version: "1.0.0",
        }),
        [npmCli]: "cli",
      });
      const deps: CliDetectorDeps = {
        platform: "win32",
        env: { APPDATA: appdata },
        fs,
        runner: fakeRunner,
      };
      const res = await detectCli("claude", deps);
      expect(res.state).toBe("unsupported");
      expect(res.supported).toBe(false);
    });
  });

  describe("Codex provider", () => {
    const appdata = "C:\\Users\\test\\AppData\\Roaming";
    const codexDir = `${appdata}\\npm\\node_modules\\@openai\\codex`;
    const npmCli = `${appdata}\\npm\\node_modules\\npm\\bin\\npm-cli.js`;

    it("detects valid Codex installation", async () => {
      const fs = createMockFs({
        [`${codexDir}\\bin\\codex.js`]: "js",
        [`${codexDir}\\package.json`]: JSON.stringify({
          name: "@openai/codex",
          version: "0.159.0",
        }),
        [npmCli]: "cli",
      });
      const deps: CliDetectorDeps = {
        platform: "win32",
        env: { APPDATA: appdata },
        fs,
        runner: fakeRunner,
        nodePath: "C:\\Program Files\\nodejs\\node.exe",
      };
      const res = await detectCli("codex", deps);
      expect(res.state).toBe("ready");
      expect(res.version).toBe("0.159.0");
      expect(res.updateCommand?.args).toEqual([
        npmCli,
        "install",
        "--global",
        "--prefix",
        `${appdata}\\npm`,
        "@openai/codex@latest",
        "--no-fund",
        "--no-audit",
      ]);
    });
  });

  describe("OpenCode provider", () => {
    const appdata = "C:\\Users\\test\\AppData\\Roaming";
    const npmPrefix = `${appdata}\\npm`;
    const opencodeAiDir = `${npmPrefix}\\node_modules\\opencode-ai`;
    const opencodeWinDir = `${npmPrefix}\\node_modules\\opencode-windows-x64`;
    const npmCli = `${npmPrefix}\\node_modules\\npm\\bin\\npm-cli.js`;
    const prefixNodeExe = `${npmPrefix}\\node.exe`;
    const v2Dir = `${npmPrefix}\\node_modules\\@opencode\\cli`;
    const v2Bin = `${v2Dir}\\bin\\opencode.exe`;
    const v1Files = {
      [`${opencodeAiDir}\\bin\\opencode.exe`]: "exe",
      [`${opencodeAiDir}\\package.json`]: '{"name":"opencode-ai","version":"1.19.6"}',
      [npmCli]: "cli",
      [prefixNodeExe]: "exe",
    };

    it.each([
      ["success", ["install", "postinstall", "verify", "uninstall", "rebuild"], "updated"],
      ["install", ["install"], "failed"],
      ["postinstall", ["install", "postinstall"], "failed"],
      ["verify", ["install", "postinstall", "verify"], "failed"],
      ["uninstall", ["install", "postinstall", "verify", "uninstall"], "failed"],
      ["rebuild", ["install", "postinstall", "verify", "uninstall", "rebuild"], "failed"],
      // A migration replaces one package with another in place, so an open tile makes it wait.
      ["busy", [], "waiting"],
    ] as const)("migrates V1 with outcome %s", async (failure, expected, state) => {
      const commands: string[] = [];
      const runner: ProcessRunner = async (exe, args, options) => {
        const ok = await fakeRunner(exe, args, options);
        if (args[1] === "view") {
          expect(args.slice(2)).toEqual(["@opencode/cli@latest", "version", "--json"]);
          return { ...ok, stdout: '"2.3.2"' };
        }
        const step = exe === v2Bin ? "verify" : args.includes("postinstall") ? "postinstall" : args[1]!;
        commands.push(step);
        if (step === "install") {
          expect(exe).toBe(prefixNodeExe);
          expect(args).toContain("@opencode/cli@latest");
          expect(args).toContain("--ignore-scripts");
          expect(options?.cwd).toBe(npmPrefix);
        } else if (step === "postinstall") {
          expect(args).toContain(v2Dir);
          expect(args).toContain("--ignore-scripts");
        } else if (step === "verify") {
          expect(args).toEqual(["--version"]);
          return { ...ok, stdout: failure === step ? "1.19.6\n" : "opencode v2.3.2\n" };
        } else if (step === "rebuild") {
          expect(args).toEqual([npmCli, "rebuild", "--global", "--prefix", npmPrefix, "@opencode/cli", "--ignore-scripts"]);
        } else {
          expect(args).toEqual([npmCli, "uninstall", "--global", "--prefix", npmPrefix, "opencode-ai", "--ignore-scripts"]);
        }
        return failure === step ? { ...ok, exitCode: 1, stderr: "fixture-secret-value" } : ok;
      };
      const manager = new CliUpdatesManager({
        platform: "win32",
        env: { APPDATA: appdata },
        fs: createMockFs(v1Files),
        runner,
        fetchLatestVersion: async (pkg) => pkg === "@opencode/cli" ? "2.3.2" : null,
        termhostOrigin: "fixture",
        token: "fixture",
        externalProcessScanner: async () => [],
        listSessions: async () => new Map([["opencode", failure === "busy" ? 1 : 0]]),
      });
      try {
        const initial = (await manager.refresh()).rows.find((row) => row.id === "opencode");
        if (failure !== "busy") {
          expect(initial).toMatchObject({ updateAvailable: true, canUpdate: true, detail: "OpenCode 2 (2.3.2)" });
        }
        const completed = new Promise<void>((resolve) => manager.onRunComplete(resolve));
        expect(manager.startUpdate(["opencode"]).ok).toBe(true);
        await completed;
        const row = (await manager.getSnapshot()).rows.find((row) => row.id === "opencode");
        expect(commands).toEqual(expected);
        expect(row?.state).toBe(state);
        expect(JSON.stringify(row)).not.toContain("fixture-secret-value");
        if (state === "updated") expect(row).toMatchObject({
          previousVersion: "1.19.6", version: "2.3.2", installation: v2Bin, updateAvailable: false, canUpdate: false,
        });
        if (state === "failed") expect(row?.version).toBe("1.19.6");
      } finally {
        await manager.close();
      }
    });

    it("tracks the scoped npm package once on V2", async () => {
      const result = await detectCli("opencode", {
        platform: "win32",
        env: { APPDATA: appdata },
        fs: createMockFs({
          [npmCli]: "cli",
          [prefixNodeExe]: "exe",
          [v2Bin]: "exe",
          [`${v2Dir}\\package.json`]: '{"name":"@opencode/cli","version":"2.3.2"}',
        }),
        externalProcessScanner: async () => [],
        runner: async () => { throw new Error("V2 discovery should use package paths"); },
      });
      expect(result).toMatchObject({ state: "ready", version: "2.3.2", installation: v2Bin });
      expect(result.updateCommand?.args).toContain("@opencode/cli@latest");
      expect(await result.verifyPostUpdate({
        platform: "win32", env: {}, fs: createMockFs({}), runner: async () => ({
          exitCode: 0, signal: null, stdout: "2.3.3\n", stderr: "", timedOut: false, aborted: false,
        }),
      })).toBe("2.3.3");
    });

    it("prefers opencode-ai over opencode-windows-x64 and uses the node and npm of its own prefix", async () => {
      const fs = createMockFs({
        [`${opencodeAiDir}\\bin\\opencode.exe`]: "exe",
        [`${opencodeAiDir}\\package.json`]: JSON.stringify({
          name: "opencode-ai",
          version: "1.19.0",
        }),
        [`${opencodeWinDir}\\bin\\opencode.exe`]: "exe",
        [`${opencodeWinDir}\\package.json`]: JSON.stringify({
          name: "opencode-windows-x64",
          version: "1.18.26",
        }),
        [npmCli]: "cli",
        [prefixNodeExe]: "node-exe",
      });
      const deps: CliDetectorDeps = {
        platform: "win32",
        env: { APPDATA: appdata },
        fs,
        runner: fakeRunner,
      };
      const res = await detectCli("opencode", deps);
      expect(res.state).toBe("ready");
      expect(res.version).toBe("1.19.0");
      expect(res.updateCommand?.executable).toBe(prefixNodeExe);
      expect(res.updateCommand?.args[0]).toBe(npmCli);
      expect(res.updateCommand?.args[5]).toBe("opencode-ai@latest");
    });

    it("falls back to opencode-windows-x64 if opencode-ai is absent", async () => {
      const fs = createMockFs({
        [`${opencodeWinDir}\\bin\\opencode.exe`]: "exe",
        [`${opencodeWinDir}\\package.json`]: JSON.stringify({
          name: "opencode-windows-x64",
          version: "1.18.26",
        }),
        [npmCli]: "cli",
        [prefixNodeExe]: "node-exe",
      });
      const deps: CliDetectorDeps = {
        platform: "win32",
        env: { APPDATA: appdata },
        fs,
        runner: fakeRunner,
      };
      const res = await detectCli("opencode", deps);
      expect(res.state).toBe("ready");
      expect(res.version).toBe("1.18.26");
      expect(res.updateCommand?.args[5]).toBe("opencode-windows-x64@latest");
    });

    describe("where OpenCode is looked for", () => {
      const local = "C:\\Users\\test\\AppData\\Local";
      const earlierPrefix = `${local}\\hermes\\node`;
      const onPath = "D:\\tools\\node";
      const installIn = (prefix: string, version: string) => ({
        [`${prefix}\\node_modules\\opencode-ai\\bin\\opencode.exe`]: "exe",
        [`${prefix}\\node_modules\\opencode-ai\\package.json`]: JSON.stringify({ name: "opencode-ai", version }),
        [`${prefix}\\node_modules\\npm\\bin\\npm-cli.js`]: "cli",
        [`${prefix}\\node.exe`]: "node-exe",
      });
      const detect = (files: Record<string, string>, env: Record<string, string> = {}) => detectCli("opencode", {
        platform: "win32",
        env: { APPDATA: appdata, LOCALAPPDATA: local, PATH: `C:\\Windows\\System32;${onPath}`, ...env },
        fs: createMockFs(files),
        runner: fakeRunner,
      });

      it("an install in the earlier location is still found, and updates where it is", async () => {
        const res = await detect(installIn(earlierPrefix, "1.19.0"));
        expect(res.state).toBe("ready");
        expect(res.version).toBe("1.19.0");
        expect(res.installation).toBe(`${earlierPrefix}\\node_modules\\opencode-ai\\bin\\opencode.exe`);
        expect(res.updateCommand?.executable).toBe(`${earlierPrefix}\\node.exe`);
        expect(res.updateCommand?.cwd).toBe(earlierPrefix);
        expect(res.updateCommand?.args).toContain(earlierPrefix);
      });

      it("npm's own global folder wins, then a folder on PATH, then the earlier location", async () => {
        const everywhere = { ...installIn(npmPrefix, "1.21.0"), ...installIn(onPath, "1.20.0"), ...installIn(earlierPrefix, "1.19.0") };
        expect((await detect(everywhere)).version).toBe("1.21.0");
        expect((await detect({ ...installIn(onPath, "1.20.0"), ...installIn(earlierPrefix, "1.19.0") })).version).toBe("1.20.0");
        const fromPath = await detect(installIn(onPath, "1.20.0"));
        expect(fromPath.state).toBe("ready");
        expect(fromPath.updateCommand?.cwd).toBe(onPath);
      });

      it("says how to install it when it is nowhere, naming the usual place and no other product", async () => {
        const res = await detect({});
        expect(res.state).toBe("missing");
        expect(res.detail).toBe("OpenCode was not found. Install it with npm (npm install -g opencode-ai) and choose Refresh versions.");
        expect(res.installation).toBe(`${npmPrefix}\\node_modules\\opencode-ai\\bin\\opencode.exe`);
      });

      it("a running OpenCode counts wherever it was started from", () => {
        const env = { APPDATA: appdata, LOCALAPPDATA: local, PATH: onPath };
        for (const prefix of [npmPrefix, onPath, earlierPrefix]) {
          const exe = `${prefix}\\node_modules\\opencode-ai\\bin\\opencode.exe`;
          expect(isExternalProcessRunningForCli("opencode", [{ pid: 999999, executablePath: exe, commandLine: null }], env), prefix).toBe(999999);
        }
        expect(isExternalProcessRunningForCli("opencode", [
          { pid: 999999, executablePath: "D:\\elsewhere\\opencode-ai\\bin\\opencode.exe", commandLine: null },
        ], env)).toBeNull();
      });

      it("a chat starts the program itself from the same places, never a .cmd shim", () => {
        const env = { APPDATA: appdata, LOCALAPPDATA: local, USERPROFILE: "C:\\Users\\test", PATH: `C:\\Windows\\System32;${onPath}` };
        const find = (files: string[], extra: Record<string, string> = {}) =>
          findOpenCodeProgram({ ...env, ...extra }, (path) => files.includes(path));
        const v1 = (prefix: string) => `${prefix}\\node_modules\\opencode-ai\\bin\\opencode.exe`;
        const v2 = (prefix: string) => `${prefix}\\node_modules\\@opencode\\cli\\bin\\opencode.exe`;
        const installer = "C:\\Users\\test\\.opencode\\bin\\opencode.exe";

        expect(find([])).toBeNull();
        expect(find([v1(earlierPrefix)])).toBe(v1(earlierPrefix));
        expect(find([v1(earlierPrefix), installer])).toBe(v1(earlierPrefix));
        expect(find([installer])).toBe(installer);
        // An npm shim on PATH is found through its package, since a shim cannot be started without a shell.
        expect(find([`${onPath}\\opencode.cmd`, v2(onPath), v1(earlierPrefix)])).toBe(v2(onPath));
        expect(find([`${onPath}\\opencode.cmd`])).toBeNull();
        expect(find([`${onPath}\\opencode.exe`])).toBe(`${onPath}\\opencode.exe`);
        // The newer package wins inside one folder; npm's own folder wins over the others.
        expect(find([v1(npmPrefix), v2(npmPrefix), v2(onPath)])).toBe(v2(npmPrefix));
        expect(find([v1(npmPrefix)], { OPENCODE_BIN: "D:\\custom\\opencode.exe" })).toBe(v1(npmPrefix));
        expect(find([v1(npmPrefix), "D:\\custom\\opencode.exe"], { OPENCODE_BIN: "D:\\custom\\opencode.exe" })).toBe("D:\\custom\\opencode.exe");
        expect(openCodePrefixes(env)).toEqual([npmPrefix, "C:\\Windows\\System32", onPath, earlierPrefix]);
      });
    });

    it("marks unsupported if OPENCODE_BIN override is set", async () => {
      const deps: CliDetectorDeps = {
        platform: "win32",
        env: { APPDATA: appdata, OPENCODE_BIN: "C:\\custom\\opencode.exe" },
        fs: createMockFs({}),
        runner: fakeRunner,
      };
      const res = await detectCli("opencode", deps);
      expect(res.state).toBe("unsupported");
      expect(res.detail).toContain("OPENCODE_BIN override is unsupported");
      expect(res.supported).toBe(false);
    });
  });

  describe("Grok provider", () => {
    const userprofile = "C:\\Users\\test";
    const grokExe = `${userprofile}\\.grok\\bin\\grok.exe`;

    it("detects Grok via --version and creates update command", async () => {
      const fs = createMockFs({
        [grokExe]: "exe",
      });
      const deps: CliDetectorDeps = {
        platform: "win32",
        env: { USERPROFILE: userprofile },
        fs,
        runner: fakeRunner,
      };
      const res = await detectCli("grok", deps);
      expect(res.state).toBe("ready");
      expect(res.version).toBe("1.0.50");
      expect(res.updateCommand).toEqual({
        executable: grokExe,
        args: ["update"],
        cwd: `${userprofile}\\.grok`,
        env: { USERPROFILE: userprofile },
        timeoutMs: 300_000,
      });
    });

    it("marks missing if Grok exe does not exist", async () => {
      const deps: CliDetectorDeps = {
        platform: "win32",
        env: { USERPROFILE: userprofile },
        fs: createMockFs({}),
        runner: fakeRunner,
      };
      const res = await detectCli("grok", deps);
      expect(res.state).toBe("missing");
      expect(res.supported).toBe(false);
    });
  });

  describe("Antigravity provider", () => {
    const localappdata = "C:\\Users\\test\\AppData\\Local";
    const agyExe = `${localappdata}\\agy\\bin\\agy.exe`;

    it("detects Antigravity via --version and creates update command", async () => {
      const fs = createMockFs({
        [agyExe]: "exe",
      });
      const deps: CliDetectorDeps = {
        platform: "win32",
        env: { LOCALAPPDATA: localappdata },
        fs,
        runner: fakeRunner,
      };
      const res = await detectCli("antigravity", deps);
      expect(res.state).toBe("ready");
      expect(res.version).toBe("1.3.3");
      expect(res.updateCommand).toEqual({
        executable: agyExe,
        args: ["update"],
        cwd: `${localappdata}\\agy`,
        env: { LOCALAPPDATA: localappdata },
        timeoutMs: 300_000,
      });
    });
  });

  describe("Muse provider", () => {
    const localappdata = "C:\\Users\\test\\AppData\\Local";
    const museDir = `${localappdata}\\Programs\\muse`;
    const museCmd = `${museDir}\\muse.cmd`;
    const versionFile = `${museDir}\\.muse-version`;
    const binExe = `${museDir}\\muse-bin-1.4.4-R5419.1.exe`;
    const launcherFile = `${museDir}\\.muse-launcher.ps1`;
    const psExe = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
    const validCmdContent =
      '@echo off\r\nsetlocal\r\n"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0.muse-launcher.ps1" %*\r\nexit /b %ERRORLEVEL%\r\n';
    const validLauncherContent =
      "if ($env:MUSE_INTERNAL_UPDATE -eq '1') {\r\n  $env:MUSE_LOGIN = '0'\r\n  Update-Launcher -Self $self\r\n  Update-Binary -Dir $dir\r\n  exit 0\r\n}";

    it("detects Muse, validates binary and recognizes launcher contract", async () => {
      const fs = createMockFs({
        [museCmd]: validCmdContent,
        [versionFile]: "1.4.4-R5419.1\n",
        [binExe]: "bin",
        [launcherFile]: validLauncherContent,
        [psExe]: "ps",
      });
      const deps: CliDetectorDeps = {
        platform: "win32",
        env: { LOCALAPPDATA: localappdata, SystemRoot: "C:\\Windows" },
        fs,
        runner: fakeRunner,
      };
      const res = await detectCli("muse", deps);
      expect(res.state).toBe("ready");
      expect(res.version).toBe("1.4.4-R5419.1");
      expect(res.installation).toBe(museCmd);
      expect(res.updateCommand).toEqual({
        executable: psExe,
        args: [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          launcherFile,
        ],
        cwd: museDir,
        env: {
          LOCALAPPDATA: localappdata,
          SystemRoot: "C:\\Windows",
          MUSE_INTERNAL_UPDATE: "1",
          MUSE_LOGIN: "0",
          MUSE_CHANNEL: "muse-stable",
        },
        timeoutMs: 300_000,
      });

      // Verify post-update succeeds
      const verified = await res.verifyPostUpdate(deps);
      expect(verified).toBe("1.4.4-R5419.1");
    });

    it("rejects Muse if muse.cmd shim is missing", async () => {
      const fs = createMockFs({
        [versionFile]: "1.4.4-R5419.1",
        [binExe]: "bin",
        [launcherFile]: validLauncherContent,
        [psExe]: "ps",
      });
      const deps: CliDetectorDeps = {
        platform: "win32",
        env: { LOCALAPPDATA: localappdata, SystemRoot: "C:\\Windows" },
        fs,
        runner: fakeRunner,
      };
      const res = await detectCli("muse", deps);
      expect(res.state).toBe("missing");
      expect(res.detail).toContain("muse.cmd not found");
      expect(res.supported).toBe(false);
    });

    it("rejects Muse if muse.cmd does not match publisher shim", async () => {
      const fs = createMockFs({
        [museCmd]: "@echo off\r\nstart custom-muse.exe %*\r\n",
        [versionFile]: "1.4.4-R5419.1",
        [binExe]: "bin",
        [launcherFile]: validLauncherContent,
        [psExe]: "ps",
      });
      const deps: CliDetectorDeps = {
        platform: "win32",
        env: { LOCALAPPDATA: localappdata, SystemRoot: "C:\\Windows" },
        fs,
        runner: fakeRunner,
      };
      const res = await detectCli("muse", deps);
      expect(res.state).toBe("unsupported");
      expect(res.detail).toContain("does not match publisher launcher shim");
      expect(res.supported).toBe(false);
    });

    it("rejects Muse if launcher is comment-only without concrete update branch", async () => {
      // 1. Simple marker comment
      const fs1 = createMockFs({
        [museCmd]: validCmdContent,
        [versionFile]: "1.4.4-R5419.1",
        [binExe]: "bin",
        [launcherFile]: "# MUSE_INTERNAL_UPDATE Update-Launcher Update-Binary\r\nexit 1",
        [psExe]: "ps",
      });
      const deps: CliDetectorDeps = {
        platform: "win32",
        env: { LOCALAPPDATA: localappdata, SystemRoot: "C:\\Windows" },
        fs: fs1,
        runner: fakeRunner,
      };
      const res1 = await detectCli("muse", deps);
      expect(res1.state).toBe("unsupported");
      expect(res1.detail).toContain("Muse launcher update branch marker not found");
      expect(res1.supported).toBe(false);

      // 2. Block comment around update branch
      const fs2 = createMockFs({
        [museCmd]: validCmdContent,
        [versionFile]: "1.4.4-R5419.1",
        [binExe]: "bin",
        [launcherFile]: `<#\r\n${validLauncherContent}\r\n#>\r\nWrite-Host "hello"`,
        [psExe]: "ps",
      });
      const res2 = await detectCli("muse", { ...deps, fs: fs2 });
      expect(res2.state).toBe("unsupported");
      expect(res2.detail).toContain("Muse launcher update branch marker not found");

      // 3. Line-by-line commented out branch
      const fs3 = createMockFs({
        [museCmd]: validCmdContent,
        [versionFile]: "1.4.4-R5419.1",
        [binExe]: "bin",
        [launcherFile]: validLauncherContent.split("\n").map((l) => `# ${l}`).join("\n"),
        [psExe]: "ps",
      });
      const res3 = await detectCli("muse", { ...deps, fs: fs3 });
      expect(res3.state).toBe("unsupported");
      expect(res3.detail).toContain("Muse launcher update branch marker not found");
    });

    it("detects post-update launcher or shim disappearance", async () => {
      const fs = createMockFs({
        [museCmd]: validCmdContent,
        [versionFile]: "1.4.4-R5419.1",
        [binExe]: "bin",
        [launcherFile]: validLauncherContent,
        [psExe]: "ps",
      });
      const deps: CliDetectorDeps = {
        platform: "win32",
        env: { LOCALAPPDATA: localappdata, SystemRoot: "C:\\Windows" },
        fs,
        runner: fakeRunner,
      };
      const res = await detectCli("muse", deps);
      expect(res.state).toBe("ready");

      // Disappearance of muse.cmd post update
      const noShimFs = createMockFs({
        [versionFile]: "1.4.4-R5419.1",
        [binExe]: "bin",
        [launcherFile]: validLauncherContent,
      });
      expect(await res.verifyPostUpdate({ ...deps, fs: noShimFs })).toBeNull();

      // Disappearance of launcher post update
      const noLauncherFs = createMockFs({
        [museCmd]: validCmdContent,
        [versionFile]: "1.4.4-R5419.1",
        [binExe]: "bin",
      });
      expect(await res.verifyPostUpdate({ ...deps, fs: noLauncherFs })).toBeNull();
    });

    it("rejects Muse with invalid version format", async () => {
      const fs = createMockFs({
        [museCmd]: validCmdContent,
        [versionFile]: "invalid-version",
      });
      const deps: CliDetectorDeps = {
        platform: "win32",
        env: { LOCALAPPDATA: localappdata },
        fs,
        runner: fakeRunner,
      };
      const res = await detectCli("muse", deps);
      expect(res.state).toBe("unsupported");
      expect(res.detail).toContain("Invalid Muse version format");
    });

    it("rejects Muse if corresponding binary is missing", async () => {
      const fs = createMockFs({
        [museCmd]: validCmdContent,
        [versionFile]: "1.4.4-R5419.1",
      });
      const deps: CliDetectorDeps = {
        platform: "win32",
        env: { LOCALAPPDATA: localappdata },
        fs,
        runner: fakeRunner,
      };
      const res = await detectCli("muse", deps);
      expect(res.state).toBe("unsupported");
      expect(res.detail).toContain("Corresponding Muse binary");
    });

    it("rejects Muse if launcher branch markers are missing", async () => {
      const fs = createMockFs({
        [museCmd]: validCmdContent,
        [versionFile]: "1.4.4-R5419.1",
        [binExe]: "bin",
        [launcherFile]: "# regular script without internal update markers",
        [psExe]: "ps",
      });
      const deps: CliDetectorDeps = {
        platform: "win32",
        env: { LOCALAPPDATA: localappdata, SystemRoot: "C:\\Windows" },
        fs,
        runner: fakeRunner,
      };
      const res = await detectCli("muse", deps);
      expect(res.state).toBe("unsupported");
      expect(res.detail).toContain("Muse launcher update branch marker not found");
    });

    it("marks unsupported if MUSE_BIN override is set", async () => {
      const deps: CliDetectorDeps = {
        platform: "win32",
        env: { LOCALAPPDATA: localappdata, MUSE_BIN: "C:\\custom\\muse.exe" },
        fs: createMockFs({}),
        runner: fakeRunner,
      };
      const res = await detectCli("muse", deps);
      expect(res.state).toBe("unsupported");
      expect(res.detail).toContain("MUSE_BIN override is unsupported");
    });

    it("detects held .muse-update-lock (both file and directory) and marks state busy", async () => {
      const updateLock = `${museDir}\\.muse-update-lock`;
      // File lock
      const fsFile = createMockFs({
        [museCmd]: validCmdContent,
        [versionFile]: "1.4.4-R5419.1",
        [binExe]: "bin",
        [launcherFile]: validLauncherContent,
        [psExe]: "ps",
        [updateLock]: "lock",
      });
      const deps: CliDetectorDeps = {
        platform: "win32",
        env: { LOCALAPPDATA: localappdata, SystemRoot: "C:\\Windows" },
        fs: fsFile,
        runner: fakeRunner,
      };
      const resFile = await detectCli("muse", deps);
      expect(resFile.state).toBe("busy");
      expect(resFile.supported).toBe(false);
      expect(resFile.detail).toContain(".muse-update-lock");

      // Directory lock (Test-Path -PathType Container semantics)
      const fsDir = createMockFs(
        {
          [museCmd]: validCmdContent,
          [versionFile]: "1.4.4-R5419.1",
          [binExe]: "bin",
          [launcherFile]: validLauncherContent,
          [psExe]: "ps",
        },
        [updateLock],
      );
      const resDir = await detectCli("muse", { ...deps, fs: fsDir });
      expect(resDir.state).toBe("busy");
      expect(resDir.supported).toBe(false);
      expect(resDir.detail).toContain(".muse-update-lock");
    });

    it("preserves installed .muse-channel and rejects unreadable/unknown channel", async () => {
      const channelFile = `${museDir}\\.muse-channel`;
      const baseFs = {
        [museCmd]: validCmdContent,
        [versionFile]: "1.4.4-R5419.1",
        [binExe]: "bin",
        [launcherFile]: validLauncherContent,
        [psExe]: "ps",
      };
      const deps: CliDetectorDeps = {
        platform: "win32",
        env: { LOCALAPPDATA: localappdata, SystemRoot: "C:\\Windows" },
        fs: createMockFs({ ...baseFs, [channelFile]: "muse-canary\n" }),
        runner: fakeRunner,
      };
      const resCanary = await detectCli("muse", deps);
      expect(resCanary.state).toBe("ready");
      expect(resCanary.updateCommand?.env.MUSE_CHANNEL).toBe("muse-canary");

      // Unknown channel fails unsupported
      const resUnknown = await detectCli("muse", {
        ...deps,
        fs: createMockFs({ ...baseFs, [channelFile]: "muse-experimental\n" }),
      });
      expect(resUnknown.state).toBe("unsupported");
      expect(resUnknown.supported).toBe(false);
      expect(resUnknown.detail).toContain("Unrecognized Muse channel");
    });

    it("rejects comment-only target or custom forwarding in muse.cmd", async () => {
      const baseFs = {
        [versionFile]: "1.4.4-R5419.1",
        [binExe]: "bin",
        [launcherFile]: validLauncherContent,
        [psExe]: "ps",
      };
      // Commented target followed by foreign script
      const commentOnlyCmd = "@echo off\r\nrem .muse-launcher.ps1\r\nother-launcher.cmd %*\r\n";
      const deps: CliDetectorDeps = {
        platform: "win32",
        env: { LOCALAPPDATA: localappdata, SystemRoot: "C:\\Windows" },
        fs: createMockFs({ ...baseFs, [museCmd]: commentOnlyCmd }),
        runner: fakeRunner,
      };
      const res = await detectCli("muse", deps);
      expect(res.state).toBe("unsupported");
      expect(res.supported).toBe(false);
      expect(res.detail).toContain("does not match publisher launcher shim");
    });
  });

  describe("Exact process boundary matching", () => {
    const env = {
      APPDATA: "C:/fixture/roaming",
      LOCALAPPDATA: "C:/fixture/local",
      USERPROFILE: "C:/fixture",
    };

    it("matches native Codex executable without command line", () => {
      const match = isExternalProcessRunningForCli(
        "codex",
        [
          {
            pid: 999999,
            executablePath:
              "C:/fixture/roaming/npm/node_modules/@openai/codex/vendor/x86_64-pc-windows-msvc/codex/codex.exe",
            commandLine: null,
          },
        ],
        env,
      );
      expect(match).toBe(999999);
    });

    it("does not allow Codex executable to block separate Claude package", () => {
      const match = isExternalProcessRunningForCli(
        "claude",
        [
          {
            pid: 999999,
            executablePath:
              "C:/fixture/roaming/npm/node_modules/@openai/codex/vendor/x86_64-pc-windows-msvc/codex/codex.exe",
            commandLine: "codex",
          },
        ],
        env,
      );
      expect(match).toBeNull();
    });

    it("keeps unrelated npm Codex copy independent", () => {
      const match = isExternalProcessRunningForCli(
        "codex",
        [
          {
            pid: 999999,
            executablePath: "C:/node/node.exe",
            commandLine: "node D:/other/node_modules/@openai/codex/bin/codex.js",
          },
        ],
        env,
      );
      expect(match).toBeNull();
    });

    it("does not treat the Node that runs the Bridge as OpenCode, even from a folder OpenCode may be in", () => {
      const match = isExternalProcessRunningForCli(
        "opencode",
        [
          {
            pid: 999999,
            executablePath: "C:/fixture/roaming/npm/node.exe",
            commandLine: "node C:/fixture/bridge/index.js",
          },
        ],
        env,
      );
      expect(match).toBeNull();
    });

    it("does not prefix-match a shim against a different command name", () => {
      const match = isExternalProcessRunningForCli(
        "codex",
        [
          {
            pid: 999999,
            executablePath: "C:/Windows/System32/cmd.exe",
            commandLine: "cmd /c C:/fixture/roaming/npm/codex-anything.cmd",
          },
        ],
        env,
      );
      expect(match).toBeNull();
    });
  });

  describe("Grok autoupdater env guard", () => {
    it("passes GROK_DISABLE_AUTOUPDATER to runner during read-only version probe", async () => {
      const userprofile = "C:\\Users\\test";
      const grokExe = `${userprofile}\\.grok\\bin\\grok.exe`;
      let capturedEnv: Record<string, string | undefined> | undefined;
      const runner: ProcessRunner = async (_exe, args, options) => {
        if (args.includes("--version")) {
          capturedEnv = options?.env;
          return {
            exitCode: 0,
            signal: null,
            stdout: "grok 1.0.50 (c58f321264ba) [stable]\n",
            stderr: "",
            timedOut: false,
            aborted: false,
          };
        }
        return { exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false, aborted: false };
      };
      const deps: CliDetectorDeps = {
        platform: "win32",
        env: { USERPROFILE: userprofile },
        fs: createMockFs({ [grokExe]: "exe" }),
        runner,
        externalProcessScanner: async () => [],
      };
      const res = await detectCli("grok", deps);
      expect(res.state).toBe("ready");
      expect(capturedEnv?.GROK_DISABLE_AUTOUPDATER).toBe("1");
      // Update command itself does NOT disable autoupdater
      expect(res.updateCommand?.env.GROK_DISABLE_AUTOUPDATER).toBeUndefined();
    });
  });

  describe("Post-update launch file verification", () => {
    it("fails post-update verification if launchFile is missing even if package.json exists", async () => {
      const appdata = "C:\\Users\\test\\AppData\\Roaming";
      const prefix = `${appdata}\\npm`;
      const pkgDir = `${prefix}\\node_modules\\@anthropic-ai\\claude-code`;
      const launchFile = `${pkgDir}\\bin\\claude.exe`;
      const pkgJsonPath = `${pkgDir}\\package.json`;
      const npmCli = `${prefix}\\node_modules\\npm\\bin\\npm-cli.js`;

      const fs = createMockFs({
        [launchFile]: "bin",
        [pkgJsonPath]: JSON.stringify({ name: "@anthropic-ai/claude-code", version: "1.0.0" }),
        [npmCli]: "cli",
      });
      const deps: CliDetectorDeps = {
        platform: "win32",
        env: { APPDATA: appdata },
        fs,
        runner: fakeRunner,
      };
      const detected = await detectCli("claude", deps);
      expect(detected.state).toBe("ready");

      // Verify post update when launch file exists
      const verifiedOk = await detected.verifyPostUpdate(deps);
      expect(verifiedOk).toBe("1.0.0");

      // If launch file is deleted post update:
      const brokenFs = createMockFs({
        [pkgJsonPath]: JSON.stringify({ name: "@anthropic-ai/claude-code", version: "2.0.0" }),
      });
      const brokenDeps: CliDetectorDeps = {
        ...deps,
        fs: brokenFs,
      };
      const verifiedBroken = await detected.verifyPostUpdate(brokenDeps);
      expect(verifiedBroken).toBeNull();
    });
  });

  describe("Strict version string validator", () => {
    it("validates semantic version strings strictly", () => {
      expect(isValidVersionString("1.0.0")).toBe(true);
      expect(isValidVersionString("0.159.0")).toBe(true);
      expect(isValidVersionString("1.18.26")).toBe(true);
      expect(isValidVersionString("2.0.0-beta.1")).toBe(true);

      expect(isValidVersionString("")).toBe(false);
      expect(isValidVersionString("   ")).toBe(false);
      expect(isValidVersionString("not-a-version")).toBe(false);
      expect(isValidVersionString("\x1b[32m1.0.0\x1b[0m")).toBe(false);
      expect(isValidVersionString("1.0.0\nmalicious")).toBe(false);
      expect(isValidVersionString(null)).toBe(false);
      expect(isValidVersionString(123)).toBe(false);
    });
  });

  describe("External process matching and scanning", () => {
    const env: Record<string, string | undefined> = {
      APPDATA: "C:\\Users\\test\\AppData\\Roaming",
      LOCALAPPDATA: "C:\\Users\\test\\AppData\\Local",
      USERPROFILE: "C:\\Users\\test",
    };

    it("matches running Claude processes under npm prefix or node command line", () => {
      const procs: ExternalProcessInfo[] = [
        { pid: 101, executablePath: "C:\\Users\\test\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" },
      ];
      expect(isExternalProcessRunningForCli("claude", procs, env)).toBe(101);

      const nodeProcs: ExternalProcessInfo[] = [
        { pid: 102, executablePath: "C:\\Program Files\\nodejs\\node.exe", commandLine: "node C:\\Users\\test\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.js" },
      ];
      expect(isExternalProcessRunningForCli("claude", nodeProcs, env)).toBe(102);
    });

    it("matches running Codex CLI and avoids blocking unrelated Codex Desktop", () => {
      // Unrelated Codex Desktop should NOT be matched
      const desktopProcs: ExternalProcessInfo[] = [
        { pid: 201, executablePath: "C:\\Users\\test\\AppData\\Local\\Programs\\Codex\\Codex.exe", commandLine: '"C:\\Users\\test\\AppData\\Local\\Programs\\Codex\\Codex.exe"' },
      ];
      expect(isExternalProcessRunningForCli("codex", desktopProcs, env)).toBeNull();

      // Node process running npm @openai/codex SHOULD be matched
      const cliProcs: ExternalProcessInfo[] = [
        { pid: 202, executablePath: "C:\\Program Files\\nodejs\\node.exe", commandLine: "node C:\\Users\\test\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js" },
      ];
      expect(isExternalProcessRunningForCli("codex", cliProcs, env)).toBe(202);
    });

    describe("telling Meridian's own processes from outside ones", () => {
      const claudeExe = "C:\\Users\\test\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe";
      const BRIDGE = 9000;
      const roots = new Set([BRIDGE]);

      it("counts a process the Bridge started as its own, whatever it is doing", () => {
        // An idle chat's CLI and a replying one look the same in a process list: both are the Bridge's.
        const procs: ExternalProcessInfo[] = [
          { pid: 9101, parentPid: BRIDGE, name: "claude.exe", executablePath: claudeExe },
          { pid: 9102, parentPid: BRIDGE, name: "claude.exe", executablePath: claudeExe },
        ];
        expect(findCliProcesses("claude", procs, env, roots)).toEqual({ own: procs, outside: [] });
        expect(isExternalProcessRunningForCli("claude", procs, env, roots)).toBeNull();
        // A process whose id the Bridge recorded is its own even with no parent in the listing.
        const recorded = [{ pid: 9103, name: "claude.exe", executablePath: claudeExe }];
        expect(findCliProcesses("claude", recorded, env, new Set([BRIDGE, 9103])).outside).toEqual([]);
      });

      it("counts the children of an own process as own, down the whole chain", () => {
        const node = "C:\\Program Files\\nodejs\\node.exe";
        const procs: ExternalProcessInfo[] = [
          { pid: 9201, parentPid: BRIDGE, name: "cmd.exe", executablePath: "C:\\Windows\\System32\\cmd.exe", commandLine: "cmd /c launcher" },
          { pid: 9202, parentPid: 9201, name: "claude.exe", executablePath: claudeExe },
          { pid: 9203, parentPid: 9202, name: "node.exe", executablePath: node, commandLine: `node ${claudeExe.replace("claude.exe", "helper.js")}` },
        ];
        const found = findCliProcesses("claude", procs, env, roots);
        expect(found.own.map((proc) => proc.pid)).toEqual([9202, 9203]);
        expect(found.outside).toEqual([]);
      });

      it("calls a process nothing of Meridian's started an outside one, and names its program", () => {
        const procs: ExternalProcessInfo[] = [
          { pid: 9301, parentPid: 4, name: "claude.exe", executablePath: claudeExe, commandLine: `"${claudeExe}" --secret-flag value` },
          // A parent loop in a damaged listing must not hang or be mistaken for ownership.
          { pid: 9302, parentPid: 9303, name: "claude.exe", executablePath: claudeExe },
          { pid: 9303, parentPid: 9302, name: "pwsh.exe", executablePath: "C:\\Program Files\\PowerShell\\7\\pwsh.exe", commandLine: "pwsh" },
        ];
        const found = findCliProcesses("claude", procs, env, roots);
        expect(found.own).toEqual([]);
        expect(found.outside.map((proc) => proc.pid)).toEqual([9301, 9302]);
        expect(isExternalProcessRunningForCli("claude", procs, env, roots)).toBe(9301);
        const block = outsideBlocker("claude", procs[0]!, procs, env);
        expect(block).toEqual({ kind: "outside", program: "claude.exe", pid: 9301 });
        // Never a path or a command line.
        expect(programName({ pid: 1, executablePath: claudeExe })).toBe("claude.exe");
        expect(programName({ pid: 1 })).toBe("another program");
        expect(JSON.stringify(block)).not.toContain("secret-flag");
      });

      it("names a CLI started by hand inside a Meridian terminal as that, not as outside Meridian", () => {
        const procs: ExternalProcessInfo[] = [
          { pid: 9600, parentPid: 4, name: "meridian-runtime.exe", executablePath: "C:\\Apps\\Meridian\\meridian-runtime.exe" },
          { pid: 9601, parentPid: 9600, name: "pwsh.exe", executablePath: "C:\\Program Files\\PowerShell\\7\\pwsh.exe", commandLine: "pwsh" },
          { pid: 9602, parentPid: 9601, name: "claude.exe", executablePath: claudeExe },
        ];
        // Not the Bridge's own; Meridian closes no terminal.
        expect(findCliProcesses("claude", procs, env, roots).outside.map((proc) => proc.pid)).toEqual([9602]);
        expect(outsideBlocker("claude", procs[2]!, procs, env)).toEqual({ kind: "tile", program: "claude.exe", pid: 9602 });
        // Without the list there is nothing to tell it by.
        expect(outsideBlocker("claude", procs[2]!, [], env).kind).toBe("outside");
      });

      describe("naming the program that is using a CLI", () => {
        const shim = "C:\\Users\\test\\AppData\\Roaming\\npm\\claude.cmd";
        const cmd = (pid: number, parentPid: number): ExternalProcessInfo =>
          ({ pid, parentPid, name: "cmd.exe", executablePath: "C:\\Windows\\System32\\cmd.exe", commandLine: `C:\\Windows\\system32\\cmd.exe /d /s /c "${shim} -p --secret-flag value"` });
        const cli = (pid: number, parentPid: number): ExternalProcessInfo =>
          ({ pid, parentPid, name: "claude.exe", executablePath: claudeExe });
        const named = (procs: ExternalProcessInfo[]) => outsideBlocker("claude", procs[0]!, procs, env);

        it("names the program behind a command shim, not cmd.exe", () => {
          const procs = [cmd(100, 200), cli(101, 100), { pid: 200, parentPid: 4, name: "Code.exe", executablePath: "C:\\Apps\\Editor\\Code.exe" }];
          // The first process found is the shim's cmd.exe: the name is the editor that started it.
          expect(findCliProcesses("claude", procs, env, roots).outside[0]!.pid).toBe(100);
          expect(named(procs)).toEqual({ kind: "outside", program: "Code.exe", pid: 100 });
        });

        it("looks past shells to the terminal program they run in", () => {
          const procs = [
            cli(101, 100),
            { pid: 100, parentPid: 99, name: "pwsh.exe", executablePath: "C:\\Program Files\\PowerShell\\7\\pwsh.exe", commandLine: "pwsh" },
            { pid: 99, parentPid: 98, name: "OpenConsole.exe", executablePath: "C:\\Apps\\Terminal\\OpenConsole.exe" },
            { pid: 98, parentPid: 4, name: "WindowsTerminal.exe", executablePath: "C:\\Apps\\Terminal\\WindowsTerminal.exe" },
          ];
          expect(named(procs).program).toBe("WindowsTerminal.exe");
        });

        it("names the script a script host is running, by its file or its folder, never the command line", () => {
          const node = "C:\\Program Files\\nodejs\\node.exe";
          const fromNode = (line: string) => [cmd(100, 200), { pid: 200, parentPid: 4, name: "node.exe", executablePath: node, commandLine: line }];
          expect(named(fromNode(`"${node}" C:\\Tools\\watcher\\poll-usage.mjs --token hidden`)).program).toBe("poll-usage.mjs");
          // A script only called index or main is named by its folder.
          expect(named(fromNode(`"${node}" --max-old-space-size=512 "C:\\Tools\\usage monitor\\dist\\index.js"`)).program).toBe("usage monitor");
          const python = [cmd(100, 200), { pid: 200, parentPid: 4, name: "python.exe", executablePath: "C:\\Python\\python.exe", commandLine: "python.exe -u D:\\jobs\\nightly.py" }];
          expect(named(python).program).toBe("nightly.py");
          expect(JSON.stringify(named(fromNode(`"${node}" C:\\Tools\\watcher\\poll-usage.mjs --token hidden`)))).not.toMatch(/hidden|Tools/);
          // A host with no script on its line is named itself when nothing above it says more.
          expect(named(fromNode(`"${node}"`)).program).toBe("node.exe");
        });

        it("names the shell when the person opened it themselves, or Windows started it", () => {
          const window = [cli(101, 100), { pid: 100, parentPid: 50, name: "cmd.exe", executablePath: "C:\\Windows\\System32\\cmd.exe", commandLine: "cmd.exe" },
            { pid: 50, parentPid: 4, name: "explorer.exe", executablePath: "C:\\Windows\\explorer.exe" }];
          expect(named(window).program).toBe("cmd.exe");
          // Started directly with nothing above it in the listing: the CLI's own name is all there is.
          expect(named([cli(101, 4)]).program).toBe("claude.exe");
          // A parent loop in a damaged listing ends.
          expect(usingProgram(cmd(100, 100), [cmd(100, 100)])).toBe("cmd.exe");
        });
      });


      it("leaves Meridian's own process out of what uses a CLI, and reports an outside one beside it", async () => {
        const grokExe = "C:\\Users\\test\\.grok\\bin\\grok.exe";
        const deps = (procs: ExternalProcessInfo[]): Partial<CliDetectorDeps> => ({
          platform: "win32", env, fs: createMockFs({ [grokExe]: "exe" }), runner: fakeRunner,
          externalProcessScanner: async () => procs, ownProcessRoots: () => roots,
        });
        const own = (await detectInstalledClis(deps([{ pid: 9401, parentPid: BRIDGE, name: "grok.exe", executablePath: grokExe }])))
          .find((row) => row.id === "grok")!;
        expect(own).toMatchObject({ state: "ready", canUpdate: true });
        expect(own.blocker).toBeUndefined();

        const both = (await detectInstalledClis(deps([
          { pid: 9401, parentPid: BRIDGE, name: "grok.exe", executablePath: grokExe },
          { pid: 9402, parentPid: 4, name: "grok.exe", executablePath: grokExe },
        ]))).find((row) => row.id === "grok")!;
        // In use, said on the row, and still updatable: the update waits for a free moment.
        expect(both).toMatchObject({ state: "ready", canUpdate: true, blocker: { kind: "outside", program: "grok.exe", pid: 9402 } });
      });

      it.skipIf(process.platform !== "win32")("reads each process's parent and name from the listing", async () => {
        const runner: ProcessRunner = async () => ({
          exitCode: 0, signal: null, stderr: "", timedOut: false, aborted: false,
          stdout: JSON.stringify([
            { ProcessId: 9501, ParentProcessId: 9000, Name: "claude.exe", ExecutablePath: claudeExe, CommandLine: null },
            { ProcessId: 9502, ParentProcessId: 0, Name: null, ExecutablePath: null, CommandLine: "fixture" },
          ]),
        });
        expect(await createDefaultExternalProcessScanner(runner, {})()).toEqual([
          { pid: 9501, parentPid: 9000, name: "claude.exe", executablePath: claudeExe, commandLine: null },
          { pid: 9502, parentPid: null, name: null, executablePath: null, commandLine: "fixture" },
        ]);
      });
    });

    it("says so on a row when the process list cannot be read, without calling anything in use", async () => {
      const grokExe = "C:\\Users\\test\\.grok\\bin\\grok.exe";
      const rows = await detectInstalledClis({
        platform: "win32", env, fs: createMockFs({ [grokExe]: "exe" }), runner: fakeRunner,
        externalProcessScanner: async () => null,
      });
      expect(rows.find((row) => row.id === "grok")).toMatchObject({ state: "ready", canUpdate: true, blocker: { kind: "unknown" } });
    });

    it("says what is using a CLI during detectInstalledClis, and leaves the row updatable", async () => {
      const runningScanner: ExternalProcessScanner = async () => [
        { pid: 301, executablePath: "C:\\Users\\test\\.grok\\bin\\grok.exe" },
      ];
      const grokExe = "C:\\Users\\test\\.grok\\bin\\grok.exe";
      const deps: Partial<CliDetectorDeps> = {
        platform: "win32",
        env,
        fs: createMockFs({ [grokExe]: "exe" }),
        runner: fakeRunner,
        externalProcessScanner: runningScanner,
      };
      const rows = await detectInstalledClis(deps);
      const grokRow = rows.find((r) => r.id === "grok");
      expect(grokRow?.state).toBe("ready");
      expect(grokRow?.canUpdate).toBe(true);
      // The program is named in words; its process id is only a secondary detail.
      expect(grokRow?.blocker).toEqual({ kind: "outside", program: "grok.exe", pid: 301 });
    });
  });
});


describe("PM provider safety regressions", () => {
  it.skipIf(process.platform !== "win32").each([
    "", "{}", "[{}]", '[{"ProcessId":1,"ExecutablePath":123,"CommandLine":null}]',
    '[{"ProcessId":1.5,"ExecutablePath":"fixture","CommandLine":null}]',
  ])("rejects incomplete process inspection: %s", async (stdout) => {
    const runner: ProcessRunner = async () => ({ exitCode: 0, signal: null, stdout,
      stderr: "", timedOut: false, aborted: false });
    expect(await createDefaultExternalProcessScanner(runner, {})()).toBeNull();
  });

  it("requires the complete publisher shim command", () => {
    const line = '"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0.muse-launcher.ps1" %*';
    const shim = (command: string) => `@echo off\nsetlocal\n${command}\nexit /b %ERRORLEVEL%\n`;
    expect(isValidMuseCmdShim(shim(line))).toBe(true);
    expect(isValidMuseCmdShim(shim(line + " & other-command.exe"))).toBe(false);
    expect(isValidMuseCmdShim(shim(line.replace("%SystemRoot%", "C:\\custom")))).toBe(false);
  });

  it("keeps all six rows with private failure details when installation inspection throws", async () => {
    const rows = await detectInstalledClis({ platform: "win32",
      env: { APPDATA: "C:/fixture/roaming", LOCALAPPDATA: "C:/fixture/local", USERPROFILE: "C:/fixture" },
      fs: { fileExists: async () => { throw Error("fixture-private-value"); }, readTextFile: async () => "" },
      externalProcessScanner: async () => [],
    });
    expect(rows).toHaveLength(6);
    expect(rows.every((row) => !row.canUpdate && row.state === "unsupported")).toBe(true);
    expect(JSON.stringify(rows)).not.toContain("fixture-private-value");
  });
});
