import { symlinkSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  assertClaudeAccountLeaseValid,
  bindAccountRuntime,
  createAccountBindingRegistry,
  createDiscoveringAccountBindingRegistry,
  probeChildEnvironment,
} from "./account-auth.js";
import { assertCodexAccountLeaseValid } from "./codex-home.js";
import {
  CLAUDE_DIRECTORY_SELECTOR,
  CODEX_DIRECTORY_SELECTOR,
  type AccountId,
} from "./account-types.js";

const SYNTHETIC_BASE_ENV: NodeJS.ProcessEnv = {
  PATH: "C:\\fixture\\bin",
  TEMP: "C:\\fixture\\temp",
  CLAUDE_CODE_OAUTH_TOKEN: "synthetic-oauth-override",
  ANTHROPIC_API_KEY: "synthetic-anthropic-key",
  OPENAI_API_KEY: "synthetic-openai-key",
  OPENAI_API_KEY_CODEX: "synthetic-codex-api-key",
  XAI_API_KEY: "synthetic-xai-key",
  GROK_API_KEY: "synthetic-grok-key",
  AUTHORIZATION: "Bearer synthetic-authz",
  CODEX_API_KEY: "synthetic-codex-key",
  // Unrelated other-account selectors that must not leak into the bound child.
  CODEX_HOME: "C:\\synthetic\\other-codex-home",
  CLAUDE_CONFIG_DIR: "C:\\synthetic\\other-claude-home",
};

function envFingerprint(env: NodeJS.ProcessEnv = process.env): string {
  const keys = Object.keys(env).sort();
  return keys
    .map((key) => `${key}:${env[key] === undefined ? -1 : String(env[key]).length}`)
    .join("|");
}

describe("account-auth binding + child environment", () => {
  let root: string;
  let personalHome: string;
  let workHome: string;
  let claudeHome: string;
  let claudeWorkHome: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "meridian-account-auth-"));
    personalHome = join(root, "codex-personal");
    workHome = join(root, "codex-work1");
    claudeHome = join(root, "claude-personal");
    claudeWorkHome = join(root, "claude-work");
    await mkdir(personalHome);
    await mkdir(workHome);
    await mkdir(claudeHome);
    await mkdir(claudeWorkHome);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("binds Codex through the P0 lease primitives from AccountId only", () => {
    const registry = createAccountBindingRegistry(
      [
        { accountId: "codex_personal", home: personalHome },
        { accountId: "codex_work_1", home: workHome },
      ],
      { allowlistedRoots: [root] },
    );
    const bound = bindAccountRuntime("codex_personal", registry);
    expect(bound.accountId).toBe("codex_personal");
    expect(bound.provider).toBe("codex");
    expect(bound.selector).toBe(CODEX_DIRECTORY_SELECTOR);
    expect(bound.home).toBe(personalHome);
    expect(bound.codexLease).toBeDefined();
    expect(bound.codexLease?.accountId).toBe("codex_personal");
    expect(bound.codexLease?.codexHome).toBe(personalHome);
  });

  it("binds Claude through CLAUDE_CONFIG_DIR without a Codex lease", () => {
    const registry = createAccountBindingRegistry(
      [{ accountId: "claude_personal", home: claudeHome }],
      { allowlistedRoots: [root] },
    );
    const bound = bindAccountRuntime("claude_personal", registry);
    expect(bound.selector).toBe(CLAUDE_DIRECTORY_SELECTOR);
    expect(bound.codexLease).toBeUndefined();
    expect(bound.home).toBe(claudeHome);
  });

  it("captures exact child env per binding from synthetic maps only", () => {
    const registry = createAccountBindingRegistry(
      [
        { accountId: "codex_personal", home: personalHome },
        { accountId: "codex_work_1", home: workHome },
        { accountId: "claude_personal", home: claudeHome },
        { accountId: "claude_work", home: claudeWorkHome },
      ],
      { allowlistedRoots: [root] },
    );

    const before = envFingerprint(process.env);
    const baseCopy = { ...SYNTHETIC_BASE_ENV };

    const personal = bindAccountRuntime("codex_personal", registry);
    const work = bindAccountRuntime("codex_work_1", registry);
    const claude = bindAccountRuntime("claude_personal", registry);

    const personalEnv = probeChildEnvironment("codex", personal.home, baseCopy, personal.accountId);
    const workEnv = probeChildEnvironment("codex", work.home, baseCopy, work.accountId);
    const claudeEnv = probeChildEnvironment("claude", claude.home, baseCopy, claude.accountId);

    expect(personalEnv.CODEX_HOME).toBe(personalHome);
    expect(workEnv.CODEX_HOME).toBe(workHome);
    expect(claudeEnv.CLAUDE_CONFIG_DIR).toBe(claudeHome);
    expect(personalEnv.CODEX_HOME).not.toBe(workEnv.CODEX_HOME);

    expect(personalEnv).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    expect(workEnv).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    expect(claudeEnv).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    expect(claudeEnv).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(personalEnv).not.toHaveProperty("OPENAI_API_KEY");
    expect(personalEnv).not.toHaveProperty("OPENAI_API_KEY_CODEX");
    expect(personalEnv).not.toHaveProperty("CODEX_API_KEY");
    expect(claudeEnv).not.toHaveProperty("CODEX_HOME");
    expect(personalEnv).not.toHaveProperty("CLAUDE_CONFIG_DIR");

    const serialized = JSON.stringify([personalEnv, workEnv, claudeEnv]);
    expect(serialized).not.toMatch(/synthetic-oauth-override|synthetic-anthropic-key|synthetic-openai-key|synthetic-codex-api-key|Bearer synthetic/i);

    expect(baseCopy).toEqual(SYNTHETIC_BASE_ENV);
    expect(envFingerprint(process.env)).toBe(before);
  });

  it("does not inherit credential-shaped names or unrelated subscription overrides", () => {
    const registry = createAccountBindingRegistry(
      [{ accountId: "claude_work", home: claudeWorkHome }],
      { allowlistedRoots: [root] },
    );
    const bound = bindAccountRuntime("claude_work", registry);
    const env = probeChildEnvironment(
      "claude",
      bound.home,
      {
        ...SYNTHETIC_BASE_ENV,
        CLIENT_SECRET: "synthetic-client-secret",
        REFRESH_TOKEN: "synthetic-refresh",
        SESSION_COOKIE: "synthetic-cookie",
      },
      bound.accountId,
    );
    expect(env.CLAUDE_CONFIG_DIR).toBe(claudeWorkHome);
    expect(env).not.toHaveProperty("CLIENT_SECRET");
    expect(env).not.toHaveProperty("REFRESH_TOKEN");
    expect(env).not.toHaveProperty("SESSION_COOKIE");
    expect(env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    expect(JSON.stringify(env)).not.toMatch(/synthetic-/i);
  });

  it("injects only that home's year token and still strips a parent token", async () => {
    const year = "sk-ant-oat-synthetic-year-token";
    await writeFile(join(claudeWorkHome, "oauth-token.txt"), `${year}\n`, "utf8");
    const registry = createAccountBindingRegistry(
      [{ accountId: "claude_work", home: claudeWorkHome }],
      { allowlistedRoots: [root] },
    );
    const bound = bindAccountRuntime("claude_work", registry);
    const env = probeChildEnvironment(
      "claude",
      bound.home,
      {
        ...SYNTHETIC_BASE_ENV,
        CLAUDE_CODE_OAUTH_TOKEN: "synthetic-parent-token",
      },
      bound.accountId,
    );
    expect(env.CLAUDE_CONFIG_DIR).toBe(claudeWorkHome);
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(year);
    expect(JSON.stringify(env)).not.toMatch(/synthetic-parent-token|synthetic-oauth-override/i);
  });

  it("fails closed when the account has no binding in the registry", () => {
    const registry = createAccountBindingRegistry(
      [{ accountId: "codex_personal", home: personalHome }],
      { allowlistedRoots: [root] },
    );
    expect(() => bindAccountRuntime("claude_personal", registry)).toThrow(
      /binding|allowlist|unknown/i,
    );
    expect(() =>
      bindAccountRuntime("not_an_account" as AccountId, registry),
    ).toThrow(/unknown account/i);
  });

  it("rejects unallowlisted homes and does not mint roots from live env", () => {
    expect(() =>
      createAccountBindingRegistry(
        [{ accountId: "codex_personal", home: join(root, "outside-never-created") }],
        { allowlistedRoots: [personalHome] },
      ),
    ).toThrow(/allowlist/i);

    const registry = createAccountBindingRegistry(
      [{ accountId: "codex_personal", home: personalHome }],
      { allowlistedRoots: [root] },
    );
    expect(registry.resolve("codex_work_1")).toBeUndefined();
    expect(registry.resolve("codex_personal")).toBe(personalHome);
  });

  it("discovers a new valid home while retaining cached bindings without revalidating them", async () => {
    let discovered: readonly { readonly accountId: AccountId; readonly home: string }[] = [
      { accountId: "codex_personal", home: personalHome },
    ];
    const registry = createDiscoveringAccountBindingRegistry({
      discover: () => discovered,
      allowlistedRoots: [root],
    });

    expect(registry.resolve("codex_personal")).toBe(personalHome);
    expect(registry.rediscover?.()).toEqual(["codex_personal"]);

    await rm(personalHome, { recursive: true });
    discovered = [
      { accountId: "codex_personal", home: personalHome },
      { accountId: "codex_work_1", home: workHome },
    ];

    expect(registry.resolve("codex_personal")).toBe(personalHome);
    expect(registry.resolve("codex_work_1")).toBe(workHome);
    expect(registry.rediscover?.()).toEqual(["codex_work_1"]);
  });

  it("rejects a newly discovered symlinked home and leaves it unbound", async () => {
    const outside = await mkdtemp(join(tmpdir(), "meridian-account-auth-outside-"));
    const lateHome = join(root, "late-codex-work1");
    try {
      const registry = createDiscoveringAccountBindingRegistry({
        discover: () => [{ accountId: "codex_work_1", home: lateHome }],
        allowlistedRoots: [root],
      });
      symlinkSync(outside, lateHome, "junction");

      expect(registry.resolve("codex_work_1")).toBeUndefined();
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});

describe("hostile physical account isolation and lease verification", () => {
  let root: string;
  let personalHome: string;
  let claudeHome: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "meridian-hostile-auth-"));
    personalHome = join(root, "codex-personal");
    claudeHome = join(root, "claude-personal");
    await mkdir(personalHome);
    await mkdir(claudeHome);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("rejects allowlisted root when an ancestor is a junction/symlink", async () => {
    const realDir = join(root, "real-parent");
    await mkdir(realDir);
    const junctionParent = join(root, "junc-parent");
    symlinkSync(realDir, junctionParent, "junction");

    const rootUnderJunction = join(junctionParent, "allowed-root");
    await mkdir(rootUnderJunction);

    expect(() =>
      createAccountBindingRegistry(
        [{ accountId: "codex_personal", home: rootUnderJunction }],
        { allowlistedRoots: [rootUnderJunction] },
      ),
    ).toThrow(/symlink|junction/i);

    expect(() =>
      createAccountBindingRegistry(
        [{ accountId: "claude_personal", home: rootUnderJunction }],
        { allowlistedRoots: [rootUnderJunction] },
      ),
    ).toThrow(/symlink|junction/i);
  });

  it("rejects candidate homes that are symlinks/junctions or reside under a junction parent", async () => {
    const realTarget = join(root, "target-home");
    await mkdir(realTarget);
    const symlinkHome = join(root, "symlink-home");
    symlinkSync(realTarget, symlinkHome, "junction");

    expect(() =>
      createAccountBindingRegistry(
        [{ accountId: "claude_personal", home: symlinkHome }],
        { allowlistedRoots: [root] },
      ),
    ).toThrow(/symlink|junction/i);

    expect(() =>
      createAccountBindingRegistry(
        [{ accountId: "codex_personal", home: symlinkHome }],
        { allowlistedRoots: [root] },
      ),
    ).toThrow(/symlink|junction/i);

    const realAncestor = join(root, "real-ancestor");
    await mkdir(realAncestor);
    const juncAncestor = join(root, "junc-ancestor");
    symlinkSync(realAncestor, juncAncestor, "junction");
    const childUnderJunc = join(juncAncestor, "home-dir");
    await mkdir(childUnderJunc);

    expect(() =>
      createAccountBindingRegistry(
        [{ accountId: "claude_personal", home: childUnderJunc }],
        { allowlistedRoots: [root] },
      ),
    ).toThrow(/symlink|junction/i);

    expect(() =>
      createAccountBindingRegistry(
        [{ accountId: "codex_personal", home: childUnderJunc }],
        { allowlistedRoots: [root] },
      ),
    ).toThrow(/symlink|junction/i);
  });

  it("detects delete/recreate on Claude home and fails closed before child env is built", async () => {
    const registry = createAccountBindingRegistry(
      [{ accountId: "claude_personal", home: claudeHome }],
      { allowlistedRoots: [root] },
    );
    const bound = bindAccountRuntime("claude_personal", registry);
    expect(bound.claudeLease).toBeDefined();

    // Verify initial lease succeeds
    expect(() => assertClaudeAccountLeaseValid(bound.claudeLease!)).not.toThrow();

    // Delete and recreate directory (changing birthtime/inode)
    await rm(claudeHome, { recursive: true, force: true });
    // small delay to ensure birthtime / ino changes
    await new Promise((r) => setTimeout(r, 20));
    await mkdir(claudeHome);

    expect(() => assertClaudeAccountLeaseValid(bound.claudeLease!)).toThrow(
      /delete\/recreate|replacement|changed/i,
    );
  });

  it("detects post-lease junction swap on Claude home and fails closed", async () => {
    const registry = createAccountBindingRegistry(
      [{ accountId: "claude_personal", home: claudeHome }],
      { allowlistedRoots: [root] },
    );
    const bound = bindAccountRuntime("claude_personal", registry);

    const outsideTarget = join(root, "outside-target");
    await mkdir(outsideTarget);

    // Remove Claude home and replace with a junction pointing outside
    await rm(claudeHome, { recursive: true, force: true });
    symlinkSync(outsideTarget, claudeHome, "junction");

    expect(() => assertClaudeAccountLeaseValid(bound.claudeLease!)).toThrow(
      /symlink|junction/i,
    );
  });

  it("detects delete/recreate on Codex home and fails closed before child env is built", async () => {
    const registry = createAccountBindingRegistry(
      [{ accountId: "codex_personal", home: personalHome }],
      { allowlistedRoots: [root] },
    );
    const bound = bindAccountRuntime("codex_personal", registry);
    expect(bound.codexLease).toBeDefined();

    // Verify initial lease succeeds
    expect(() => assertCodexAccountLeaseValid(bound.codexLease!)).not.toThrow();

    // Delete and recreate directory
    await rm(personalHome, { recursive: true, force: true });
    await new Promise((r) => setTimeout(r, 20));
    await mkdir(personalHome);

    expect(() => assertCodexAccountLeaseValid(bound.codexLease!)).toThrow(
      /delete\/recreate|replacement|changed/i,
    );
  });

  it("detects post-lease junction swap on Codex home and fails closed", async () => {
    const registry = createAccountBindingRegistry(
      [{ accountId: "codex_personal", home: personalHome }],
      { allowlistedRoots: [root] },
    );
    const bound = bindAccountRuntime("codex_personal", registry);

    const outsideTarget = join(root, "outside-target-codex");
    await mkdir(outsideTarget);

    await rm(personalHome, { recursive: true, force: true });
    symlinkSync(outsideTarget, personalHome, "junction");

    expect(() => assertCodexAccountLeaseValid(bound.codexLease!)).toThrow(
      /symlink|junction/i,
    );
  });

  it("supports concurrent child-env creation safely without races or shared mutation", async () => {
    const registry = createAccountBindingRegistry(
      [
        { accountId: "codex_personal", home: personalHome },
        { accountId: "claude_personal", home: claudeHome },
      ],
      { allowlistedRoots: [root] },
    );
    const codexBound = bindAccountRuntime("codex_personal", registry);
    const claudeBound = bindAccountRuntime("claude_personal", registry);

    const tasks = Array.from({ length: 40 }, (_, i) => {
      const isCodex = i % 2 === 0;
      const bound = isCodex ? codexBound : claudeBound;
      return Promise.resolve().then(() => {
        const env = probeChildEnvironment(
          bound.provider,
          bound.home,
          SYNTHETIC_BASE_ENV,
          bound.accountId,
        );
        if (isCodex) {
          expect(env.CODEX_HOME).toBe(personalHome);
          expect(env).not.toHaveProperty("CLAUDE_CONFIG_DIR");
        } else {
          expect(env.CLAUDE_CONFIG_DIR).toBe(claudeHome);
          expect(env).not.toHaveProperty("CODEX_HOME");
        }
      });
    });

    await Promise.all(tasks);
  });
});
