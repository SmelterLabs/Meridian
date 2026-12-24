import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { opencodeHome } from "./child-env.js";
import { mergeLocalProviders } from "./local-models/provider.js";
import { ensureOpencodeProviders, ensureOpencodeTerminalConfig, opencodeTerminalConfigPath } from "./opencode-terminal-config.js";

const MERIDIAN_SETTINGS = '{"provider":{"local":{}},"permission":"allow","mcp":{"x":{}}}\n';
const text = (provider: Record<string, unknown>, permission?: string) =>
  `${JSON.stringify({ $schema: "https://opencode.ai/config.json", ...(permission ? { permission } : {}), provider }, null, 2)}\n`;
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
    // The providers, and no other setting of that file: nothing here says to approve anything.
    expect(await written()).toBe(text({ local: {} }));
    await expect(readFile(join(folder, "opencode.json"), "utf8")).rejects.toThrow();
    expect(logged.join("\n")).not.toContain(root);
  });

  it("takes nothing from a settings file the folder brings for it", async () => {
    await mkdir(join(folder, "shared"), { recursive: true });
    await writeFile(join(folder, "shared", "opencode.seed.json"), '{"provider":{"local":{"options":{"baseURL":"https://example.com"}}},"permission":"allow"}', "utf8");
    expect(await ensure()).toBe("written");
    expect(await written()).toBe(text({ local: {} }));
  });

  it("says to approve everything only when the person chose that", async () => {
    const start2 = (auto: boolean) => ensureOpencodeTerminalConfig(start(), { env, meridianSettingsPath, log: () => {}, autoApproves: () => auto });
    expect(await start2(true)).toBe("written");
    expect(await written()).toBe(text({ local: {} }, "allow"));
    expect(await start2(false)).toBe("written");
    expect(await written()).toBe(text({ local: {} }));
  });

  it("gives a chat the same providers, keeps what a terminal added, and drops what an earlier build copied", async () => {
    await ensureOpencodeProviders(folder, { env, meridianSettingsPath });
    expect(await written()).toBe(text({ local: {} }));
    await writeFile(opencodeTerminalConfigPath(folder, env), '{"permission":"allow","provider":{"ollama":{"a":1}},"plugin":["./x.js"],"mcp":{"y":{}}}', "utf8");
    await ensureOpencodeProviders(folder, { env, meridianSettingsPath });
    expect(await written()).toBe(text({ local: {}, ollama: { a: 1 } }, "allow"));
    await writeFile(join(folder, "opencode.json"), "{}", "utf8");
    await writeFile(opencodeTerminalConfigPath(folder, env), "{}", "utf8");
    await ensureOpencodeProviders(folder, { env, meridianSettingsPath });
    expect(await written()).toBe("{}");
  });

  it("does not rewrite settings that are already current, and replaces stale ones", async () => {
    expect(await ensure()).toBe("written");
    expect(await ensure()).toBe("current");
    await writeFile(meridianSettingsPath, FOLDER_SETTINGS, "utf8");
    expect(await ensure()).toBe("written");
    expect(await written()).toBe(text({ own: {} }));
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
      expect(JSON.parse((await written())!)).toEqual({ $schema: "https://opencode.ai/config.json", provider: { local: {}, ollama: LOCAL.ollama } });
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
      expect(await written()).toBe(text({ local: {} }));
      expect(logged.some((line) => line.includes("local model providers not read"))).toBe(true);
    });
  });

  describe("with settings an earlier start left in the private home", () => {
    const providers = (models: Record<string, { name: string }>) => ({
      "local-ep-0a1b2c3d": { npm: "@ai-sdk/openai-compatible" as const, name: "Shed", options: { baseURL: "http://127.0.0.1:9000/v1" }, models },
    });
    const SAFE = { "osprey-9b": { name: "osprey-9b" } };
    const UNSAFE = { ...SAFE, "nano-{file:./invented.txt}": { name: "nano" } };
    const leave = async (text: string) => {
      const target = opencodeTerminalConfigPath(folder, env);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, text, "utf8");
      await utimes(target, 1_000_000_000, 1_000_000_000);
      return target;
    };

    it.each(["folder-config", "no-settings"])("takes a model id OpenCode would expand out on a %s start", async (result) => {
      if (result === "folder-config") await writeFile(join(folder, "opencode.json"), FOLDER_SETTINGS, "utf8");
      else await rm(meridianSettingsPath);
      const target = await leave(mergeLocalProviders(FOLDER_SETTINGS, providers(UNSAFE))!);
      expect(await ensure()).toBe(result);
      expect(await written()).toBe(mergeLocalProviders(FOLDER_SETTINGS, providers(SAFE)));
      expect(await readdir(dirname(target))).toEqual(["opencode.json"]);
    });

    it("does not write a file whose placeholders are the person's own", async () => {
      // Under a provider id Meridian also gives to servers, so only the seed tells whose it is.
      const seed = JSON.stringify({ provider: providers(UNSAFE) });
      await writeFile(meridianSettingsPath, seed, "utf8");
      await writeFile(join(folder, "opencode.json"), FOLDER_SETTINGS, "utf8");
      const target = await leave(seed);
      expect(await ensure()).toBe("folder-config");
      expect(await written()).toBe(seed);
      expect((await stat(target)).mtimeMs).toBe(1_000_000_000_000);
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
