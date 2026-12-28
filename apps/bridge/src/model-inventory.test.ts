import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { ProcessRunner } from "./bounded-spawn.js";
import type { CodexModelsLoadResult } from "./codex-models.js";
import { SELECTABLE_MODELS } from "./model-defaults-policy.js";
import {
  CLI_MODELS_TIMEOUT_MS,
  MODEL_INVENTORY_FILENAME,
  createModelInventoryService,
  parseAntigravityModels,
  parseGrokModels,
  type ModelInventoryServiceDeps,
} from "./model-inventory.js";

const SPEC_GROK_OUTPUT = `You are logged in with grok.com.

Default model: grok-4.7

Available models:
  * grok-4.7 (default)
  - grok-4.7-build-fast
  - grok-4.6
  - grok-4.5
`;

const SPEC_AGY_OUTPUT = `Fetching available models...
gemini-4-neon-high\tGemini 4 Neon (High)
gemini-4-argon-high\tGemini 4 Argon (High)
gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)
gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)
gemini-pro-orchestrator-neon\tOrchestrator (Neon)
gemini-3.8-flash-high\tGemini 3.8 Flash (High)
claude-opus-5-5-high\tClaude Opus 5.5 (High)
gpt-oss-120b-medium\tGPT-OSS 120B (Medium)
`;

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "meridian-model-inventory-"));
  tempDirs.push(dir);
  return dir;
}

function makeCodexResult(
  models: Array<{
    id: string;
    label?: string;
    efforts?: string[];
    visible?: boolean;
    fast?: boolean;
  }>,
): CodexModelsLoadResult {
  return {
    status: 200,
    body: {
      fetchedAt: "2026-11-18T12:00:00Z",
      models: models.map((m) => ({
        id: m.id,
        label: m.label ?? m.id,
        efforts: m.efforts ?? ["low", "medium", "high"],
        defaultEffort: "medium",
        visible: m.visible ?? true,
        ...(m.fast !== undefined ? { fast: m.fast } : {}),
        accounts: ["codex_personal"],
      })),
    },
  };
}

describe("parseGrokModels", () => {
  it("parses the captured spec output", () => {
    expect(parseGrokModels(SPEC_GROK_OUTPUT)).toEqual([
      { id: "grok-4.7", label: "grok-4.7", efforts: null },
      { id: "grok-4.7-build-fast", label: "grok-4.7-build-fast", efforts: null },
      { id: "grok-4.6", label: "grok-4.6", efforts: null },
      { id: "grok-4.5", label: "grok-4.5", efforts: null },
    ]);
  });

  it("handles ANSI codes, CRLF, blank lines, and empty or banner-only output", () => {
    const noisy =
      "\u001b[32mYou are logged in with grok.com.\u001b[0m\r\n\r\n" +
      "Default model: grok-4.7\r\n\r\n" +
      "Available models:\r\n" +
      "  \u001b[1m*\u001b[0m grok-4.7 (default)\r\n" +
      "\r\n" +
      "  - \u001b[36mgrok-4.6\u001b[0m\r\n";
    expect(parseGrokModels(noisy)).toEqual([
      { id: "grok-4.7", label: "grok-4.7", efforts: null },
      { id: "grok-4.6", label: "grok-4.6", efforts: null },
    ]);
    expect(parseGrokModels("Available models:\r\n")).toEqual([]);
    expect(parseGrokModels("")).toEqual([]);
  });
});

describe("parseAntigravityModels", () => {
  it("parses the captured spec output", () => {
    expect(parseAntigravityModels(SPEC_AGY_OUTPUT)).toEqual([
      { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)", efforts: null },
      { id: "gemini-4-argon-high", label: "Gemini 4 Argon (High)", efforts: null },
      { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)", efforts: null },
      { id: "gemini-4-hydrogen-xhigh", label: "Gemini 4 Hydrogen (XHigh)", efforts: null },
      { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)", efforts: null },
      { id: "gemini-3.8-flash-high", label: "Gemini 3.8 Flash (High)", efforts: null },
      { id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)", efforts: null },
      { id: "gpt-oss-120b-medium", label: "GPT-OSS 120B (Medium)", efforts: null },
    ]);
  });

  it("handles ANSI codes, CRLF, blank lines, and banner-only output", () => {
    const noisy =
      "\u001b[90mFetching available models...\u001b[0m\r\n\r\n" +
      "\u001b[32mgemini-4-hydrogen-high\u001b[0m\tGemini 4 Hydrogen (High)\r\n" +
      "\r\n" +
      "Warning: banner line with no tab\r\n" +
      "Invalid id with spaces\tIgnored\r\n";
    expect(parseAntigravityModels(noisy)).toEqual([
      { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)", efforts: null },
    ]);
    expect(parseAntigravityModels("Fetching available models...\r\n")).toEqual([]);
    expect(parseAntigravityModels("")).toEqual([]);
  });
});

describe("createModelInventoryService", () => {
  function baseDeps(
    appDataDir: string,
    overrides: Partial<ModelInventoryServiceDeps> = {},
  ): ModelInventoryServiceDeps {
    return {
      appDataDir,
      platform: "win32",
      env: {
        USERPROFILE: "C:\\Users\\test-user",
        LOCALAPPDATA: "C:\\Users\\test-user\\AppData\\Local",
        SECRET_TOKEN: "super-secret-token-value",
      },
      fs: { fileExists: async () => true },
      codexModels: {
        load: async () =>
          makeCodexResult([
            { id: "gpt-6.2-sol", label: "GPT-6.2-Sol", efforts: ["low", "medium", "high", "ultra"] },
            { id: "gpt-hidden", label: "Hidden", visible: false },
          ]),
      },
      runner: async (exe) => {
        if (exe.endsWith("grok.exe")) {
          return {
            exitCode: 0,
            signal: null,
            stdout: SPEC_GROK_OUTPUT,
            stderr: "",
            timedOut: false,
            aborted: false,
          };
        }
        return {
          exitCode: 0,
          signal: null,
          stdout: SPEC_AGY_OUTPUT,
          stderr: "",
          timedOut: false,
          aborted: false,
        };
      },
      now: () => new Date("2026-11-18T20:00:00.000Z"),
      ...overrides,
    };
  }

  it("snapshot returns all-static with refreshedAt null before first refresh without running CLIs", async () => {
    const dir = await makeTempDir();
    const runner = vi.fn<ProcessRunner>();
    const codexLoad = vi.fn(async () => makeCodexResult([]));
    const service = createModelInventoryService(
      baseDeps(dir, { runner, codexModels: { load: codexLoad } }),
    );

    const snap = await service.snapshot();
    expect(snap.refreshedAt).toBeNull();
    for (const harness of ["claude", "codex", "grok", "antigravity", "opencode", "muse"] as const) {
      expect(snap.harnesses[harness]).toEqual({
        source: "static",
        models: SELECTABLE_MODELS[harness].map((id) => ({ id, label: id, efforts: null })),
        error: null,
      });
    }
    expect(runner).not.toHaveBeenCalled();
    expect(codexLoad).not.toHaveBeenCalled();
  });

  it("first refresh records live models, filters Codex hidden models, yields no supersessions, and persists", async () => {
    const dir = await makeTempDir();
    const runnerCalls: Array<{ exe: string; args: readonly string[]; timeoutMs: number | undefined }> = [];
    const service = createModelInventoryService(
      baseDeps(dir, {
        runner: async (exe, args, options) => {
          runnerCalls.push({ exe, args, timeoutMs: options?.timeoutMs });
          if (exe.endsWith("grok.exe")) {
            return {
              exitCode: 0,
              signal: null,
              stdout: SPEC_GROK_OUTPUT,
              stderr: "",
              timedOut: false,
              aborted: false,
            };
          }
          return {
            exitCode: 0,
            signal: null,
            stdout: SPEC_AGY_OUTPUT,
            stderr: "",
            timedOut: false,
            aborted: false,
          };
        },
      }),
    );

    const first = await service.refresh();
    expect(first.refreshedAt).toBe("2026-11-18T20:00:00.000Z");
    expect(first.supersessions).toEqual([]);
    expect(first.harnesses.codex).toEqual({
      source: "live",
      models: [
        { id: "gpt-6.2-sol", label: "GPT-6.2-Sol", efforts: ["low", "medium", "high", "ultra"] },
        { id: "gpt-6.2-sol-900k", label: "GPT-6.2-Sol 900K", efforts: ["low", "medium", "high", "ultra"] },
      ],
      error: null,
    });
    expect(first.harnesses.grok.source).toBe("live");
    expect(first.harnesses.antigravity.source).toBe("live");
    expect(first.harnesses.claude.source).toBe("static");
    expect(first.harnesses.opencode.source).toBe("static");
    expect(first.harnesses.muse.source).toBe("static");

    expect(runnerCalls).toEqual([
      {
        exe: join("C:\\Users\\test-user", ".grok", "bin", "grok.exe"),
        args: ["models"],
        timeoutMs: CLI_MODELS_TIMEOUT_MS,
      },
      {
        exe: join("C:\\Users\\test-user\\AppData\\Local", "agy", "bin", "agy.exe"),
        args: ["models"],
        timeoutMs: CLI_MODELS_TIMEOUT_MS,
      },
    ]);

    const storedRaw = await readFile(join(dir, MODEL_INVENTORY_FILENAME), "utf8");
    const stored = JSON.parse(storedRaw) as { schemaVersion: number; known: Record<string, string[]> };
    expect(stored.schemaVersion).toBe(1);
    expect(stored.known.codex).toEqual(["gpt-6.2-sol", "gpt-6.2-sol-900k"]);

    const snap = await service.snapshot();
    expect(snap).toEqual({
      refreshedAt: "2026-11-18T20:00:00.000Z",
      harnesses: first.harnesses,
      known: stored.known,
    });
  });

  it("offers a newly released Codex model and its 900K variant from the live list", async () => {
    const dir = await makeTempDir();
    const efforts = ["low", "medium", "high", "xhigh", "max", "ultra"];
    const service = createModelInventoryService(
      baseDeps(dir, {
        codexModels: {
          load: async () =>
            makeCodexResult([
              { id: "gpt-6.3-astra", label: "GPT-6.3-Astra", efforts, fast: true },
              { id: "gpt-6.2-astra", label: "GPT-6.2-Astra", efforts },
            ]),
        },
      }),
    );

    const refreshed = await service.refresh();
    expect(refreshed.harnesses.codex).toEqual({
      source: "live",
      models: [
        { id: "gpt-6.3-astra", label: "GPT-6.3-Astra", efforts, fast: true },
        { id: "gpt-6.3-astra-900k", label: "GPT-6.3-Astra 900K", efforts, fast: true },
        { id: "gpt-6.2-astra", label: "GPT-6.2-Astra", efforts },
        { id: "gpt-6.2-astra-900k", label: "GPT-6.2-Astra 900K", efforts },
      ],
      error: null,
    });
  });

  it("synthesizes 900K variants only for qualifying Codex families without duplicating or double-suffixing", async () => {
    const dir = await makeTempDir();
    const service = createModelInventoryService(
      baseDeps(dir, {
        codexModels: {
          load: async () =>
            makeCodexResult([
              { id: "gpt-6.2-sol", label: "GPT-6.2-Sol", efforts: ["medium", "high"] },
              { id: "gpt-6.2-sol-900k", label: "Already Listed 900K", efforts: ["medium", "high"] },
              { id: "gpt-6.2-astra", label: "GPT-6.2-Astra", efforts: ["medium"] },
              { id: "gpt-5.5", label: "GPT-5.5", efforts: ["low", "medium"] },
            ]),
        },
      }),
    );

    const res = await service.refresh();
    expect(res.harnesses.codex.models).toEqual([
      { id: "gpt-6.2-sol", label: "GPT-6.2-Sol", efforts: ["medium", "high"] },
      { id: "gpt-6.2-sol-900k", label: "Already Listed 900K", efforts: ["medium", "high"] },
      { id: "gpt-6.2-astra", label: "GPT-6.2-Astra", efforts: ["medium"] },
      { id: "gpt-6.2-astra-900k", label: "GPT-6.2-Astra 900K", efforts: ["medium"] },
      { id: "gpt-5.5", label: "GPT-5.5", efforts: ["low", "medium"] },
    ]);
  });

  it("fires supersessions once when a newer family version appears, then nothing on repeat, with synthesized Codex 900K variants", async () => {
    const dir = await makeTempDir();
    let codexModelsList = [
      { id: "gpt-6.2-sol", label: "GPT-6.2-Sol", efforts: ["medium", "high"] },
      { id: "gpt-5.5", label: "GPT-5.5", efforts: ["low", "medium"] },
    ];
    let grokOutput = SPEC_GROK_OUTPUT;
    let tick = 0;

    const service = createModelInventoryService(
      baseDeps(dir, {
        codexModels: { load: async () => makeCodexResult(codexModelsList) },
        runner: async (exe) => ({
          exitCode: 0,
          signal: null,
          stdout: exe.endsWith("grok.exe") ? grokOutput : SPEC_AGY_OUTPUT,
          stderr: "",
          timedOut: false,
          aborted: false,
        }),
        now: () => new Date(Date.parse("2026-11-18T20:00:00.000Z") + tick++ * 1000),
      }),
    );

    // Refresh 1: initial baseline, no supersessions; gpt-5.5 gets no 900K entry.
    const r1 = await service.refresh();
    expect(r1.supersessions).toEqual([]);
    expect(r1.harnesses.codex.models.map((m) => m.id)).toEqual([
      "gpt-6.2-sol",
      "gpt-6.2-sol-900k",
      "gpt-5.5",
    ]);

    // Refresh 2: live Codex gains gpt-6.3-sol (not in static SELECTABLE_MODELS) and Grok 4.8 arrives.
    codexModelsList = [
      { id: "gpt-6.2-sol", label: "GPT-6.2-Sol", efforts: ["medium", "high"] },
      { id: "gpt-6.3-sol", label: "GPT-6.3-Sol", efforts: ["medium", "high"] },
      { id: "gpt-5.5", label: "GPT-5.5", efforts: ["low", "medium"] },
    ];
    grokOutput = SPEC_GROK_OUTPUT.replace("  * grok-4.7 (default)", "  * grok-4.8 (default)\n  - grok-4.7");

    const r2 = await service.refresh();
    expect(r2.harnesses.codex.models.map((m) => m.id)).toEqual([
      "gpt-6.2-sol",
      "gpt-6.2-sol-900k",
      "gpt-6.3-sol",
      "gpt-6.3-sol-900k",
      "gpt-5.5",
    ]);
    expect(r2.supersessions).toEqual([
      { harness: "codex", from: "gpt-6.2-sol", to: "gpt-6.3-sol" },
      { harness: "codex", from: "gpt-6.2-sol-900k", to: "gpt-6.3-sol-900k" },
      { harness: "grok", from: "grok-4.7", to: "grok-4.8" },
      { harness: "grok", from: "grok-4.6", to: "grok-4.8" },
      { harness: "grok", from: "grok-4.5", to: "grok-4.8" },
    ]);

    // Without acknowledge, pending supersessions remain and repeat refresh returns them again.
    const r2Retry = await service.refresh();
    expect(r2Retry.supersessions).toEqual(r2.supersessions);

    // Acknowledge removes only what it was given; partial acknowledge leaves the rest.
    await service.acknowledge(r2.supersessions.slice(0, 2));
    const r2Partial = await service.refresh();
    expect(r2Partial.supersessions).toEqual(r2.supersessions.slice(2));

    // Acknowledge the rest; repeat refresh yields nothing.
    await service.acknowledge(r2Partial.supersessions);
    const r3 = await service.refresh();
    expect(r3.supersessions).toEqual([]);
  });

  it("loads an older store file without a pending key and chains pending supersessions oldest-first", async () => {
    const dir = await makeTempDir();
    let codexModelsList = [{ id: "gpt-6.1-sol", label: "GPT-6.1-Sol", efforts: ["medium"] }];

    const service = createModelInventoryService(
      baseDeps(dir, {
        codexModels: { load: async () => makeCodexResult(codexModelsList) },
      }),
    );

    await service.refresh();
    // Strip `pending` from model-inventory.json to simulate an older store file.
    const storePath = join(dir, MODEL_INVENTORY_FILENAME);
    const oldStore = JSON.parse(await readFile(storePath, "utf8")) as Record<string, unknown>;
    delete oldStore.pending;
    await writeFile(storePath, JSON.stringify(oldStore, null, 2), "utf8");

    expect((await service.snapshot()).refreshedAt).not.toBeNull();

    // 6.2 arrives -> pending [6.1 -> 6.2] (not acknowledged).
    codexModelsList = [
      { id: "gpt-6.1-sol", label: "GPT-6.1-Sol", efforts: ["medium"] },
      { id: "gpt-6.2-sol", label: "GPT-6.2-Sol", efforts: ["medium"] },
    ];
    const r2 = await service.refresh();
    expect(r2.supersessions).toEqual([
      { harness: "codex", from: "gpt-6.1-sol", to: "gpt-6.2-sol" },
      { harness: "codex", from: "gpt-6.1-sol-900k", to: "gpt-6.2-sol-900k" },
    ]);

    // 6.3 arrives while 6.1 -> 6.2 is still pending -> oldest-first order preserved and deduplicated.
    codexModelsList = [
      { id: "gpt-6.1-sol", label: "GPT-6.1-Sol", efforts: ["medium"] },
      { id: "gpt-6.2-sol", label: "GPT-6.2-Sol", efforts: ["medium"] },
      { id: "gpt-6.3-sol", label: "GPT-6.3-Sol", efforts: ["medium"] },
    ];
    const r3 = await service.refresh();
    expect(r3.supersessions).toEqual([
      { harness: "codex", from: "gpt-6.1-sol", to: "gpt-6.2-sol" },
      { harness: "codex", from: "gpt-6.1-sol-900k", to: "gpt-6.2-sol-900k" },
      { harness: "codex", from: "gpt-6.1-sol", to: "gpt-6.3-sol" },
      { harness: "codex", from: "gpt-6.2-sol", to: "gpt-6.3-sol" },
      { harness: "codex", from: "gpt-6.1-sol-900k", to: "gpt-6.3-sol-900k" },
      { harness: "codex", from: "gpt-6.2-sol-900k", to: "gpt-6.3-sol-900k" },
    ]);
  });

  it("leaves a failed harness known set alone and reports short error strings with no paths, tokens, or env values", async () => {
    const dir = await makeTempDir();
    let grokShouldFail = false;
    let grokStdout = SPEC_GROK_OUTPUT;

    const secretUserProfile = "C:\\Users\\secret-dev-profile";
    const secretLocalAppData = "C:\\Users\\secret-dev-profile\\AppData\\Local\\secret-token-xyz";

    const service = createModelInventoryService(
      baseDeps(dir, {
        env: {
          USERPROFILE: secretUserProfile,
          LOCALAPPDATA: secretLocalAppData,
        },
        codexModels: {
          load: async () => ({ status: 503, body: { error: "no Codex models cache found" } }),
        },
        runner: async (exe) => {
          if (exe.endsWith("grok.exe")) {
            if (grokShouldFail) {
              return {
                exitCode: 1,
                signal: null,
                stdout: "",
                stderr: `Fatal at ${secretUserProfile}\\secret-token-xyz`,
                timedOut: true,
                aborted: false,
              };
            }
            return {
              exitCode: 0,
              signal: null,
              stdout: grokStdout,
              stderr: "",
              timedOut: false,
              aborted: false,
            };
          }
          throw new Error(`Spawn failed at ${secretLocalAppData}`);
        },
      }),
    );

    // First refresh: grok succeeds, codex and antigravity fail.
    const r1 = await service.refresh();
    expect(r1.harnesses.grok.source).toBe("live");
    expect(r1.harnesses.codex.source).toBe("static");
    expect(r1.harnesses.codex.error).toBeTruthy();
    expect(r1.harnesses.antigravity.source).toBe("static");
    expect(r1.harnesses.antigravity.error).toBeTruthy();

    for (const err of [r1.harnesses.codex.error!, r1.harnesses.antigravity.error!]) {
      expect(err).not.toContain("secret");
      expect(err).not.toContain("C:\\");
      expect(err).not.toContain("/");
    }

    // Second refresh: grok fails; its known set must remain intact.
    grokShouldFail = true;
    const r2 = await service.refresh();
    expect(r2.harnesses.grok.source).toBe("static");
    expect(r2.harnesses.grok.error).toBe("Grok CLI timed out");
    expect(r2.harnesses.grok.error).not.toContain("secret");
    expect(r2.harnesses.grok.error).not.toContain("C:\\");
    expect(r2.supersessions).toEqual([]);

    const storedAfterFail = JSON.parse(
      await readFile(join(dir, MODEL_INVENTORY_FILENAME), "utf8"),
    ) as { known: Record<string, string[]> };
    expect(storedAfterFail.known.grok).toEqual(["grok-4.7", "grok-4.7-build-fast", "grok-4.6", "grok-4.5"]);
    expect(storedAfterFail.known.codex).toBeUndefined();

    // Third refresh: grok recovers with grok-4.8; supersedes using preserved known set.
    grokShouldFail = false;
    grokStdout = SPEC_GROK_OUTPUT.replace("  * grok-4.7 (default)", "  * grok-4.8 (default)\n  - grok-4.7");
    const r3 = await service.refresh();
    expect(r3.supersessions).toEqual([
      { harness: "grok", from: "grok-4.7", to: "grok-4.8" },
      { harness: "grok", from: "grok-4.6", to: "grok-4.8" },
      { harness: "grok", from: "grok-4.5", to: "grok-4.8" },
    ]);
  });

  it("treats a corrupt store as first refresh on both snapshot and refresh", async () => {
    const dir = await makeTempDir();
    await writeFile(join(dir, MODEL_INVENTORY_FILENAME), "{ not valid json", "utf8");

    const service = createModelInventoryService(baseDeps(dir));
    const snap = await service.snapshot();
    expect(snap.refreshedAt).toBeNull();
    expect(snap.harnesses.codex.source).toBe("static");

    const refreshed = await service.refresh();
    expect(refreshed.supersessions).toEqual([]);
    expect(refreshed.harnesses.codex.source).toBe("live");

    // Corrupt schemaVersion is also treated as corrupt.
    await writeFile(
      join(dir, MODEL_INVENTORY_FILENAME),
      JSON.stringify({ schemaVersion: 99, refreshedAt: "2026-11-18T00:00:00Z", known: {}, harnesses: {} }),
      "utf8",
    );
    expect((await service.snapshot()).refreshedAt).toBeNull();
  });

  it("coalesces concurrent refresh calls into a single run", async () => {
    const dir = await makeTempDir();
    let resolveGrok!: () => void;
    const grokGate = new Promise<void>((resolve) => {
      resolveGrok = resolve;
    });
    const runner = vi.fn<ProcessRunner>(async (exe) => {
      if (exe.endsWith("grok.exe")) {
        await grokGate;
        return {
          exitCode: 0,
          signal: null,
          stdout: SPEC_GROK_OUTPUT,
          stderr: "",
          timedOut: false,
          aborted: false,
        };
      }
      return {
        exitCode: 0,
        signal: null,
        stdout: SPEC_AGY_OUTPUT,
        stderr: "",
        timedOut: false,
        aborted: false,
      };
    });
    const codexLoad = vi.fn(async () => makeCodexResult([{ id: "gpt-6.2-sol" }]));

    const service = createModelInventoryService(
      baseDeps(dir, { runner, codexModels: { load: codexLoad } }),
    );

    const p1 = service.refresh();
    const p2 = service.refresh();
    resolveGrok();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual(r2);
    expect(codexLoad).toHaveBeenCalledTimes(1);
    // A refresh asks the installed Codex CLI, not only the cache file another Codex may have written.
    expect(codexLoad).toHaveBeenCalledWith({ live: true });
    expect(runner).toHaveBeenCalledTimes(2); // once for grok, once for antigravity
  });

  it("writes model-inventory.json atomically via temp file then rename", async () => {
    const dir = await makeTempDir();
    const ops: string[] = [];
    const { mkdir, readFile, writeFile, rename, unlink } = await import("node:fs/promises");

    const service = createModelInventoryService(
      baseDeps(dir, {
        storeIo: {
          mkdir,
          readFile,
          writeFile: async (path, data, encoding) => {
            ops.push(`write:${String(path)}`);
            return writeFile(path, data, encoding);
          },
          rename: async (from, to) => {
            ops.push(`rename:${String(from)}->${String(to)}`);
            return rename(from, to);
          },
          unlink,
        },
      }),
    );

    await service.refresh();
    expect(ops).toHaveLength(2);
    const target = join(dir, MODEL_INVENTORY_FILENAME);
    expect(ops[0]).toMatch(new RegExp(`^write:.*${MODEL_INVENTORY_FILENAME}\\.tmp\\.`));
    expect(ops[1]).toMatch(new RegExp(`^rename:.*${MODEL_INVENTORY_FILENAME}\\.tmp\\..*->`));
    expect(ops[1]!.endsWith(`->${target}`)).toBe(true);
  });

  it("falls back to static with path-free errors for missing binaries, empty CLI output, and hidden-only Codex cache", async () => {
    const dir = await makeTempDir();
    const secretUserProfile = "C:\\Users\\dev-secret";
    const secretLocalAppData = "C:\\Users\\dev-secret\\AppData\\Local";

    const service = createModelInventoryService(
      baseDeps(dir, {
        env: {
          USERPROFILE: secretUserProfile,
          LOCALAPPDATA: secretLocalAppData,
        },
        fs: {
          fileExists: async (p) => p.includes("agy.exe"),
        },
        codexModels: {
          load: async () => makeCodexResult([{ id: "gpt-hidden", visible: false }]),
        },
        runner: async () => ({
          exitCode: 0,
          signal: null,
          stdout: "Fetching available models...\n",
          stderr: "",
          timedOut: false,
          aborted: false,
        }),
      }),
    );

    const res = await service.refresh();
    expect(res.harnesses.codex).toEqual({
      source: "static",
      models: SELECTABLE_MODELS.codex.map((id) => ({ id, label: id, efforts: null })),
      error: "Codex models cache returned no visible models",
    });
    expect(res.harnesses.grok).toEqual({
      source: "static",
      models: SELECTABLE_MODELS.grok.map((id) => ({ id, label: id, efforts: null })),
      error: "Grok CLI executable not found",
    });
    expect(res.harnesses.antigravity).toEqual({
      source: "static",
      models: SELECTABLE_MODELS.antigravity.map((id) => ({ id, label: id, efforts: null })),
      error: "Antigravity CLI returned no models",
    });

    for (const h of ["codex", "grok", "antigravity"] as const) {
      const err = res.harnesses[h].error!;
      expect(err).not.toContain("dev");
      expect(err).not.toContain("C:\\");
      expect(err).not.toContain("/");
    }
  });

  it("reads live Claude models, detects Claude family supersessions once, and falls back to static on failure", async () => {
    const dir = await makeTempDir();
    let claudeRes: { ok: true; models: Array<{ id: string; label: string; efforts: string[] | null }> } | { ok: false; error: string } = {
      ok: true,
      models: [
        { id: "claude-opus-5-6", label: "Opus 5.6", efforts: ["low", "medium", "high", "xhigh", "max"] },
        { id: "claude-sonnet-5-6", label: "Sonnet 5.6", efforts: ["low", "medium", "high", "xhigh", "max"] },
      ],
    };
    let tick = 0;

    const service = createModelInventoryService(
      baseDeps(dir, {
        claudeModels: { load: async () => claudeRes },
        now: () => new Date(Date.parse("2026-12-21T20:00:00.000Z") + tick++ * 1000),
      }),
    );

    const r1 = await service.refresh();
    expect(r1.harnesses.claude).toEqual({
      source: "live",
      models: [
        { id: "claude-opus-5-6", label: "Opus 5.6", efforts: ["low", "medium", "high", "xhigh", "max"] },
        { id: "claude-sonnet-5-6", label: "Sonnet 5.6", efforts: ["low", "medium", "high", "xhigh", "max"] },
      ],
      error: null,
    });
    expect(r1.supersessions).toEqual([]);

    // Next release arrives: Opus 5.7 supersedes Opus 5.6 once.
    claudeRes = {
      ok: true,
      models: [
        { id: "claude-opus-5-7", label: "Opus 5.7", efforts: ["low", "medium", "high", "xhigh", "max"] },
        { id: "claude-opus-5-6", label: "Opus 5.6", efforts: ["low", "medium", "high", "xhigh", "max"] },
        { id: "claude-sonnet-5-6", label: "Sonnet 5.6", efforts: ["low", "medium", "high", "xhigh", "max"] },
      ],
    };
    const r2 = await service.refresh();
    expect(r2.supersessions).toEqual([
      { harness: "claude", from: "claude-opus-5-6", to: "claude-opus-5-7" },
    ]);
    await service.acknowledge(r2.supersessions);

    const r3 = await service.refresh();
    expect(r3.supersessions).toEqual([]);

    // Transient Claude failure falls back to static without clobbering known.
    claudeRes = { ok: false, error: "Claude CLI timed out" };
    const r4 = await service.refresh();
    expect(r4.harnesses.claude.source).toBe("static");
    expect(r4.harnesses.claude.error).toBe("Claude CLI timed out");
    const snap = await service.snapshot();
    expect(snap.known.claude).toContain("claude-opus-5-7");
  });
});
