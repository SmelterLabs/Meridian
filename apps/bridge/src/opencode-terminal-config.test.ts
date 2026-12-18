import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { opencodeHome } from "./child-env.js";
import { ensureOpencodeTerminalConfig, opencodeTerminalConfigPath } from "./opencode-terminal-config.js";

const MERIDIAN_SETTINGS = '{"provider":{"local":{}},"permission":"allow"}\n';
const FOLDER_SETTINGS = '{"provider":{"own":{}}}\n';

describe("OpenCode provider settings for a terminal", () => {
  let root: string;
  let folder: string;
  let env: NodeJS.ProcessEnv;
  let meridianSettingsPath: string;
  let logged: string[];

  const start = (fields: Record<string, unknown> = {}): Buffer =>
    Buffer.from(
      JSON.stringify({
        id: "3b2f9608-9e59-4615-bc63-9597c2a47854",
        program: "opencode",
        cwd: folder,
        model: "local/some-model",
        terminal_kind: "freeform",
        ...fields,
      }),
      "utf8",
    );
  const ensure = (body: Buffer = start()) =>
    ensureOpencodeTerminalConfig(body, { env, meridianSettingsPath, log: (line) => logged.push(line) });
  const written = async (): Promise<string | null> => {
    try {
      return await readFile(opencodeTerminalConfigPath(folder, env), "utf8");
    } catch {
      return null;
    }
  };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "opencode-terminal-"));
    folder = join(root, "project");
    await mkdir(folder, { recursive: true });
    env = { USERPROFILE: join(root, "user"), HOME: join(root, "user") };
    meridianSettingsPath = join(root, "meridian-settings.json");
    await writeFile(meridianSettingsPath, MERIDIAN_SETTINGS, "utf8");
    logged = [];
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("puts the config in the private home the Runtime derives from the folder", () => {
    expect(opencodeTerminalConfigPath(folder, env)).toBe(
      join(opencodeHome(folder, env), "config", "opencode", "opencode.json"),
    );
  });

  it("writes Meridian's provider settings for a folder that has none, and nothing into the folder", async () => {
    expect(await ensure()).toBe("written");
    expect(await written()).toBe(MERIDIAN_SETTINGS);
    await expect(readFile(join(folder, "opencode.json"), "utf8")).rejects.toThrow();
    expect(logged.join("\n")).not.toContain(root);
  });

  it("prefers the folder's own shared provider settings", async () => {
    await mkdir(join(folder, "shared"), { recursive: true });
    await writeFile(join(folder, "shared", "opencode.seed.json"), FOLDER_SETTINGS, "utf8");
    expect(await ensure()).toBe("written");
    expect(await written()).toBe(FOLDER_SETTINGS);
  });

  it("does not rewrite settings that are already current, and replaces stale ones", async () => {
    expect(await ensure()).toBe("written");
    expect(await ensure()).toBe("current");
    await writeFile(meridianSettingsPath, FOLDER_SETTINGS, "utf8");
    expect(await ensure()).toBe("written");
    expect(await written()).toBe(FOLDER_SETTINGS);
  });

  it.each(["opencode.json", "opencode.jsonc"])("leaves a folder with its own %s alone", async (name) => {
    await writeFile(join(folder, name), "{}", "utf8");
    expect(await ensure()).toBe("folder-config");
    expect(await written()).toBeNull();
  });

  describe("with model servers running on this computer", () => {
    const LOCAL = {
      ollama: {
        npm: "@ai-sdk/openai-compatible" as const,
        name: "Ollama (this computer)",
        options: { baseURL: "http://127.0.0.1:11434/v1" },
        models: { "sparrow:7b": { name: "sparrow:7b", limit: { context: 8192, output: 2048 } } },
      },
    };
    let asked: (string | null)[];
    const ensureLocal = (providers: Record<string, (typeof LOCAL)["ollama"]> = LOCAL) =>
      ensureOpencodeTerminalConfig(start({ model: "ollama/sparrow:7b" }), {
        env, meridianSettingsPath, log: (line) => logged.push(line),
        localProviders: async (folderConfig) => {
          asked.push(folderConfig);
          return providers;
        },
      });

    beforeEach(() => {
      asked = [];
    });

    it("adds them to Meridian's provider settings in the private home", async () => {
      expect(await ensureLocal()).toBe("written");
      expect(JSON.parse((await written())!)).toEqual({
        provider: { local: {}, ollama: LOCAL.ollama },
        permission: "allow",
      });
      expect(asked).toEqual([null]);
      await expect(readFile(join(folder, "opencode.json"), "utf8")).rejects.toThrow();
      // Nothing changed since: not written again.
      expect(await ensureLocal()).toBe("current");
    });

    it("writes them alone when no provider settings exist", async () => {
      await rm(meridianSettingsPath);
      expect(await ensureLocal()).toBe("written");
      expect(JSON.parse((await written())!)).toEqual({ $schema: "https://opencode.ai/config.json", provider: LOCAL });
    });

    it.each(["opencode.json", "opencode.jsonc"])("never touches a folder's own %s, and gives its home the local providers only", async (name) => {
      await writeFile(join(folder, name), FOLDER_SETTINGS, "utf8");
      expect(await ensureLocal()).toBe("written");
      // The folder's file is byte for byte what it was.
      expect(await readFile(join(folder, name), "utf8")).toBe(FOLDER_SETTINGS);
      // Meridian's own settings are not added beside a folder that speaks for itself.
      expect(JSON.parse((await written())!)).toEqual({ $schema: "https://opencode.ai/config.json", provider: LOCAL });
      // The folder's configuration is what decides which provider ids are left to it.
      expect(asked).toEqual([FOLDER_SETTINGS]);
    });

    it("writes nothing for a folder with its own config when no server is running", async () => {
      await writeFile(join(folder, "opencode.json"), FOLDER_SETTINGS, "utf8");
      expect(await ensureLocal({})).toBe("folder-config");
      expect(await written()).toBeNull();
    });

    it("still writes Meridian's settings when the local servers cannot be asked", async () => {
      const result = await ensureOpencodeTerminalConfig(start(), {
        env, meridianSettingsPath, log: (line) => logged.push(line),
        localProviders: async () => { throw new Error("no answer"); },
      });
      expect(result).toBe("written");
      expect(await written()).toBe(MERIDIAN_SETTINGS);
      expect(logged.some((line) => line.includes("local model providers not read"))).toBe(true);
    });
  });

  it("writes nothing when no provider settings exist", async () => {
    await rm(meridianSettingsPath);
    expect(await ensure()).toBe("no-settings");
    expect(await written()).toBeNull();
  });

  it.each(["claude", "codex", "grok", "antigravity", "muse", "cmd"])("ignores a %s start", async (program) => {
    expect(await ensure(start({ program }))).toBe("not-opencode");
    expect(await written()).toBeNull();
  });

  it("ignores a body that is not a start it understands", async () => {
    expect(await ensure(Buffer.from("not json", "utf8"))).toBe("not-opencode");
    expect(await ensure(Buffer.from("[]", "utf8"))).toBe("not-opencode");
    expect(await ensure(start({ cwd: "" }))).toBe("not-opencode");
  });

  it("reports a failure instead of throwing, so the terminal still opens", async () => {
    // The home's parent is a file, so the config directory cannot be made.
    await writeFile(join(root, "user"), "in the way", "utf8");
    expect(await ensure()).toBe("failed");
    expect(logged.some((line) => line.includes("not written"))).toBe(true);
  });
});
