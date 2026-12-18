import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { opencodeHome } from "./child-env.js";
import type { LocalModelServer } from "../../../shared/contracts/local-models.js";
import { ensureOpencodeHomeConfig, ensureOpencodeTerminalConfig, opencodeTerminalConfigPath } from "./opencode-terminal-config.js";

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

  describe("with model servers on this computer", () => {
    const OLLAMA: LocalModelServer = {
      providerId: "ollama", runtimeId: "default:11434", name: "Ollama", baseUrl: "http://127.0.0.1:11434/v1",
      apiKeyEnv: null, status: "running", available: true,
      models: [
        { id: "sparrow:7b", name: "sparrow:7b", contextWindow: 8192, state: "loaded" },
        { id: "heron:latest", name: "heron:latest", contextWindow: null, state: "not_loaded" },
      ],
    };
    const SHED: LocalModelServer = {
      providerId: "local-shed", runtimeId: "shed", name: "Shed", baseUrl: "http://127.0.0.1:9000/v1",
      apiKeyEnv: "SHED_KEY", status: "running", available: true,
      models: [{ id: "nest/falcon-20b", name: "Falcon 20B", contextWindow: 65536, state: "unknown" }],
    };
    let found: LocalModelServer[];
    const localModels = { servers: async () => found };
    const terminal = () =>
      ensureOpencodeTerminalConfig(start(), { env, meridianSettingsPath, localModels, log: (line) => logged.push(line) });
    const chat = () =>
      ensureOpencodeHomeConfig(folder, { seed: false, label: "chat", env, meridianSettingsPath, localModels, log: (line) => logged.push(line) });
    const config = async () => JSON.parse((await written()) ?? "null") as {
      provider: Record<string, { npm?: string; name?: string; options?: Record<string, string>; models?: Record<string, { limit?: unknown }> }>;
      permission?: string;
    } | null;

    beforeEach(() => {
      found = [OLLAMA];
    });

    it("adds one provider for one server to a terminal's settings, with a context limit only where one is known", async () => {
      expect(await terminal()).toBe("written");
      const settings = (await config())!;
      expect(settings.permission).toBe("allow");
      expect(Object.keys(settings.provider)).toEqual(["local", "ollama"]);
      expect(settings.provider.ollama).toEqual({
        npm: "@ai-sdk/openai-compatible",
        name: "Ollama",
        options: { baseURL: "http://127.0.0.1:11434/v1" },
        models: {
          "sparrow:7b": { name: "sparrow:7b", limit: { context: 8192, output: 2048 } },
          "heron:latest": { name: "heron:latest" },
        },
      });
      expect(await terminal()).toBe("current");
      await expect(readFile(join(folder, "opencode.json"), "utf8")).rejects.toThrow();
    });

    it("adds one provider per server, and follows what is found from one start to the next", async () => {
      found = [OLLAMA, SHED];
      expect(await terminal()).toBe("written");
      expect(Object.keys((await config())!.provider)).toEqual(["local", "ollama", "local-shed"]);
      // The key stays where it is: only its variable is named.
      expect((await config())!.provider["local-shed"]!.options).toEqual({ baseURL: "http://127.0.0.1:9000/v1", apiKey: "{env:SHED_KEY}" });

      found = [SHED];
      expect(await terminal()).toBe("written");
      expect(Object.keys((await config())!.provider)).toEqual(["local", "local-shed"]);

      found = [];
      expect(await terminal()).toBe("written");
      expect(await written()).toBe(MERIDIAN_SETTINGS);
    });

    it.each(["opencode.json", "opencode.jsonc"])("leaves a folder's own %s untouched and puts only the local providers in the home", async (name) => {
      const own = '{ "provider": { "own": {} } } // the folder speaks for itself';
      await writeFile(join(folder, name), own, "utf8");
      expect(await terminal()).toBe("written");
      expect(await readFile(join(folder, name), "utf8")).toBe(own);
      // No provider settings file is laid over a folder that has its own: OpenCode merges the two.
      const settings = (await config())!;
      expect(Object.keys(settings.provider)).toEqual(["ollama"]);
      expect(settings.permission).toBeUndefined();
      expect(await terminal()).toBe("current");

      found = [];
      expect(await terminal()).toBe("written");
      expect((await config())!.provider).toEqual({});
      expect(await terminal()).toBe("folder-config");
    });

    it("writes only the local providers when no provider settings exist", async () => {
      await rm(meridianSettingsPath);
      expect(await terminal()).toBe("written");
      expect(Object.keys((await config())!.provider)).toEqual(["ollama"]);
    });

    it("gives a chat its local providers without laying the provider settings over it", async () => {
      expect(await chat()).toBe("written");
      expect(await config()).toEqual({
        $schema: "https://opencode.ai/config.json",
        provider: { ollama: expect.objectContaining({ name: "Ollama" }) },
      });
      expect(await chat()).toBe("current");
      found = [];
      expect(await chat()).toBe("written");
      expect((await config())!.provider).toEqual({});
    });

    it("lets a terminal and a chat share one home without either rewriting the other's settings", async () => {
      expect(await terminal()).toBe("written");
      const afterTerminal = await written();
      expect(await chat()).toBe("current");
      expect(await written()).toBe(afterTerminal);
      // What the chat finds is added to what the terminal wrote, which stays.
      found = [OLLAMA, SHED];
      expect(await chat()).toBe("written");
      expect(Object.keys((await config())!.provider)).toEqual(["local", "ollama", "local-shed"]);
      expect((await config())!.permission).toBe("allow");
      expect(await terminal()).toBe("current");
    });

    it("writes nothing for a chat when there is no local server", async () => {
      found = [];
      expect(await chat()).toBe("no-settings");
      expect(await written()).toBeNull();
    });

    it("still opens the session when detection fails", async () => {
      const broken = { servers: async (): Promise<LocalModelServer[]> => { throw new Error("detection broke"); } };
      expect(await ensureOpencodeTerminalConfig(start(), { env, meridianSettingsPath, localModels: broken, log: () => {} })).toBe("written");
      expect(await written()).toBe(MERIDIAN_SETTINGS);
    });
  });

  it("reports a failure instead of throwing, so the terminal still opens", async () => {
    // The home's parent is a file, so the config directory cannot be made.
    await writeFile(join(root, "user"), "in the way", "utf8");
    expect(await ensure()).toBe("failed");
    expect(logged.some((line) => line.includes("not written"))).toBe(true);
  });
});
