import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createAccountBindingRegistry } from "./account-auth.js";
import type { AccountManager, PublicAccount } from "./account-types.js";
import type { ProcessRunner } from "./bounded-spawn.js";
import {
  CLAUDE_MODELS_INIT_STDIN,
  CLAUDE_MODELS_PROBE_ARGS,
  ClaudeModelsLoader,
  mergeClaudeModelLists,
  parseClaudeInitializeModels,
  probeClaudeModels,
} from "./claude-models.js";

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function controlResponse(models: unknown[]): string {
  return JSON.stringify({
    type: "control_response",
    response: {
      subtype: "success",
      request_id: "meridian-models-init",
      response: { models },
    },
  });
}

function accountManager(accounts: PublicAccount[]): AccountManager {
  return {
    getAccounts: async () => accounts,
    getPolicy: vi.fn(),
    savePolicy: vi.fn(),
    updateAccountHealth: vi.fn(),
  };
}

function claudeAccount(id: "claude_personal" | "claude_work"): PublicAccount {
  return {
    id,
    provider: "claude",
    label: id,
    state: "ready",
    checkedAt: null,
    resetAt: null,
    identityVerified: true,
  };
}

describe("parseClaudeInitializeModels", () => {
  it("parses non-overflow models, resolves aliases, skips overflow rows, and deduplicates default", () => {
    const stdout = [
      JSON.stringify({ type: "system", subtype: "hook_started" }),
      controlResponse([
        {
          value: "default",
          resolvedModel: "claude-opus-5-6",
          displayName: "Default (recommended)",
          supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
        },
        {
          value: "opus",
          resolvedModel: "claude-opus-5-6",
          displayName: "Opus 5.6",
          supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
        },
        {
          value: "claude-opus-5-5",
          resolvedModel: "claude-opus-5-5",
          displayName: "Opus 5.5",
          supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
        },
        {
          value: "sonnet",
          resolvedModel: "claude-sonnet-5-6",
          displayName: "Sonnet 5.6",
          supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
        },
        {
          value: "claude-opus-4-8",
          resolvedModel: "claude-opus-4-8",
          displayName: "Opus 4.8",
          overflow: true,
          supportedEffortLevels: ["low", "medium", "high"],
        },
      ]),
    ].join("\n");

    expect(parseClaudeInitializeModels(stdout)).toEqual([
      {
        id: "claude-opus-5-6",
        label: "Opus 5.6",
        efforts: ["low", "medium", "high", "xhigh", "max"],
      },
      {
        id: "claude-opus-5-5",
        label: "Opus 5.5",
        efforts: ["low", "medium", "high", "xhigh", "max"],
      },
      {
        id: "claude-sonnet-5-6",
        label: "Sonnet 5.6",
        efforts: ["low", "medium", "high", "xhigh", "max"],
      },
    ]);
  });

  it("falls back to raw id when an unsigned probe returns versionless display names", () => {
    const stdout = controlResponse([
      { value: "default", resolvedModel: "claude-opus-5-6", displayName: "Default (recommended)" },
      { value: "opus", resolvedModel: "claude-opus-5-6", displayName: "Opus" },
      { value: "sonnet", resolvedModel: "claude-sonnet-5-6", displayName: "Sonnet" },
    ]);

    expect(parseClaudeInitializeModels(stdout)).toEqual([
      { id: "claude-opus-5-6", label: "claude-opus-5-6", efforts: null },
      { id: "claude-sonnet-5-6", label: "claude-sonnet-5-6", efforts: null },
    ]);
  });

  it("keeps a default-only resolved model without using 'Default (recommended)' as its label", () => {
    const stdout = controlResponse([
      { value: "default", resolvedModel: "claude-opus-5-7", displayName: "Default (recommended)" },
    ]);
    expect(parseClaudeInitializeModels(stdout)).toEqual([
      { id: "claude-opus-5-7", label: "claude-opus-5-7", efforts: null },
    ]);
  });

  it("returns empty for malformed, error, or empty stdout", () => {
    expect(parseClaudeInitializeModels("")).toEqual([]);
    expect(parseClaudeInitializeModels('not json\n{"broken')).toEqual([]);
    expect(
      parseClaudeInitializeModels(
        JSON.stringify({ type: "control_response", response: { subtype: "error", error: "boom" } }),
      ),
    ).toEqual([]);
  });
});

describe("mergeClaudeModelLists", () => {
  it("preserves first-seen order and upgrades bare labels or null efforts from later accounts", () => {
    expect(
      mergeClaudeModelLists([
        [{ id: "claude-opus-5-6", label: "claude-opus-5-6", efforts: null }],
        [
          { id: "claude-opus-5-6", label: "Opus 5.6", efforts: ["low", "medium", "high"] },
          { id: "claude-sonnet-5-6", label: "Sonnet 5.6", efforts: ["low", "medium", "high"] },
        ],
      ]),
    ).toEqual([
      { id: "claude-opus-5-6", label: "Opus 5.6", efforts: ["low", "medium", "high"] },
      { id: "claude-sonnet-5-6", label: "Sonnet 5.6", efforts: ["low", "medium", "high"] },
    ]);
  });
});

describe("probeClaudeModels and ClaudeModelsLoader", () => {
  it("probes bound Claude accounts in parallel with CLAUDE_CONFIG_DIR and setup tokens, stripping nesting vars", async () => {
    const root = await mkdtemp(join(tmpdir(), "meridian-claude-models-"));
    dirs.push(root);
    const personal = join(root, ".claude");
    const work = join(root, ".claude-work1");
    await mkdir(personal);
    await mkdir(work);
    await writeFile(join(work, "oauth-token.txt"), "sk-ant-oat-test-token\n", "utf8");

    const bindings = createAccountBindingRegistry(
      [
        { accountId: "claude_personal", home: personal },
        { accountId: "claude_work", home: work },
      ],
      { allowlistedRoots: [root] },
    );

    const calls: Array<{ exe: string; args: readonly string[]; stdin: string | undefined; env: Record<string, string | undefined> | undefined }> = [];
    const runner: ProcessRunner = async (exe, args, options) => {
      calls.push({ exe, args, stdin: options?.stdin, env: options?.env });
      const isWork = options?.env?.CLAUDE_CONFIG_DIR === work;
      return {
        exitCode: 0,
        signal: null,
        stdout: controlResponse(
          isWork
            ? [
                { value: "opus", resolvedModel: "claude-opus-5-6", displayName: "Opus 5.6", supportedEffortLevels: ["low", "high"] },
                { value: "sonnet", resolvedModel: "claude-sonnet-5-6", displayName: "Sonnet 5.6", supportedEffortLevels: ["low", "high"] },
              ]
            : [{ value: "opus", resolvedModel: "claude-opus-5-6", displayName: "Opus" }],
        ),
        stderr: "",
        timedOut: false,
        aborted: false,
      };
    };

    const loader = new ClaudeModelsLoader({
      accountManager: accountManager([claudeAccount("claude_personal"), claudeAccount("claude_work")]),
      accountBindings: bindings,
      platform: "win32",
      env: {
        APPDATA: "C:\\Users\\test-user\\AppData\\Roaming",
        CLAUDECODE: "1",
        MERIDIAN_SECRET: "drop-me",
        ANTHROPIC_API_KEY: "sk-ant-api-secret",
      },
      fs: { fileExists: async () => true },
      runner,
    });

    const res = await loader.load();
    expect(res).toEqual({
      ok: true,
      models: [
        { id: "claude-opus-5-6", label: "Opus 5.6", efforts: ["low", "high"] },
        { id: "claude-sonnet-5-6", label: "Sonnet 5.6", efforts: ["low", "high"] },
      ],
    });

    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.exe).toBe(join("C:\\Users\\test-user\\AppData\\Roaming", "npm", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"));
      expect(call.args).toEqual(CLAUDE_MODELS_PROBE_ARGS);
      expect(call.stdin).toBe(CLAUDE_MODELS_INIT_STDIN);
      expect(call.env?.CLAUDECODE).toBeUndefined();
      expect(call.env?.MERIDIAN_SECRET).toBeUndefined();
      expect(call.env?.ANTHROPIC_API_KEY).toBeUndefined();
    }
    const workCall = calls.find((c) => c.env?.CLAUDE_CONFIG_DIR === work);
    expect(workCall?.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-ant-oat-test-token");
  });

  it("falls back to a single ambient probe when no Claude account is bound", async () => {
    const runner = vi.fn<ProcessRunner>(async () => ({
      exitCode: 0,
      signal: null,
      stdout: controlResponse([
        { value: "opus", resolvedModel: "claude-opus-5-6", displayName: "Opus 5.6", supportedEffortLevels: ["low", "high"] },
      ]),
      stderr: "",
      timedOut: false,
      aborted: false,
    }));

    const loader = new ClaudeModelsLoader({
      accountManager: accountManager([]),
      platform: "win32",
      env: { APPDATA: "C:\\Users\\test-user\\AppData\\Roaming" },
      fs: { fileExists: async () => true },
      runner,
    });

    const res = await loader.load();
    expect(res).toEqual({
      ok: true,
      models: [{ id: "claude-opus-5-6", label: "Opus 5.6", efforts: ["low", "high"] }],
    });
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it("returns short path-free errors for missing executable, timeout, failure, and empty output", async () => {
    const missing = await probeClaudeModels(
      {},
      {
        platform: "win32",
        env: { APPDATA: "C:\\Users\\secret-user\\AppData\\Roaming" },
        fs: { fileExists: async () => false },
      },
    );
    expect(missing).toEqual({ ok: false, error: "Claude CLI executable not found" });

    const timedOut = await probeClaudeModels(
      {},
      {
        platform: "win32",
        env: { APPDATA: "C:\\Users\\secret-user\\AppData\\Roaming" },
        fs: { fileExists: async () => true },
        runner: async () => ({
          exitCode: 1,
          signal: null,
          stdout: "",
          stderr: "secret-user/path",
          timedOut: true,
          aborted: false,
        }),
      },
    );
    expect(timedOut).toEqual({ ok: false, error: "Claude CLI timed out" });

    const empty = await probeClaudeModels(
      {},
      {
        platform: "win32",
        env: { APPDATA: "C:\\Users\\secret-user\\AppData\\Roaming" },
        fs: { fileExists: async () => true },
        runner: async () => ({
          exitCode: 0,
          signal: null,
          stdout: "",
          stderr: "",
          timedOut: false,
          aborted: false,
        }),
      },
    );
    expect(empty).toEqual({ ok: false, error: "Claude CLI returned no models" });
  });
});
