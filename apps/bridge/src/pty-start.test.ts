import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createAccountBindingRegistry, type AccountBindingRegistry } from "./account-auth.js";
import type { Profile, ProfilesDocument } from "./profiles.js";
import { injectAccountIntoPtyStart, PtyAccountResolutionError } from "./pty-start.js";
import { ANTIGRAVITY_MODEL, OPENCODE_MODEL, SHARED_MODELS } from "./model-defaults-policy.js";

function profile(partial: Partial<Profile> & Pick<Profile, "id" | "harness" | "accountRef">): Profile {
  return {
    label: partial.id,
    model: "claude-opus-5-6",
    effort: "high",
    fallbackProfileId: null,
    rank: 1,
    capabilities: ["code"],
    limits: {},
    ...partial,
  };
}

const START_BODY = {
  id: "tile-1",
  program: "claude",
  cwd: "C:\\Projects\\Atlas",
  model: "claude-opus-5-6",
  effort: "high",
  permission_mode: "default",
  resume: null,
  rows: 40,
  cols: 120,
  kickoff: "",
};

describe("injectAccountIntoPtyStart", () => {
  let root: string;
  let claudeHome: string;
  let codexHome: string;
  let bindings: AccountBindingRegistry;
  let logs: string[];

  const profiles: ProfilesDocument = {
    revision: 3,
    profiles: [
      profile({ id: "claude-work", harness: "claude", accountRef: "claude_work" }),
      profile({ id: "codex-personal", harness: "codex", model: "gpt-6-sol", accountRef: "codex_personal" }),
      profile({ id: "claude-noacct", harness: "claude", accountRef: null }),
      profile({ id: "claude-unknown", harness: "claude", accountRef: "claude_personal_2" }),
      profile({ id: "claude-bogus", harness: "claude", accountRef: "nobody" }),
      profile({ id: "grok", harness: "grok", model: "grok-4.7", accountRef: null }),
      profile({ id: "opencode", harness: "opencode", model: "zen/gemini-2.5-flash", accountRef: null }),
      profile({ id: "muse", harness: "muse", model: "subscription", accountRef: null }),
    ],
  };

  const deps = (extra?: { sccacheAvailable?: boolean }) => ({
    loadProfiles: async () => profiles,
    bindings,
    sccacheAvailable: extra?.sccacheAvailable ?? false,
    log: (message: string) => {
      logs.push(message);
    },
  });

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "meridian-pty-start-"));
    claudeHome = join(root, ".claude-work");
    codexHome = join(root, ".codex");
    await mkdir(claudeHome);
    await mkdir(codexHome);
    bindings = createAccountBindingRegistry(
      [
        { accountId: "claude_work", home: claudeHome },
        { accountId: "codex_personal", home: codexHome },
      ],
      { allowlistedRoots: [root] },
    );
    logs = [];
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function body(extra: Record<string, unknown>): Buffer {
    return Buffer.from(JSON.stringify({ ...START_BODY, ...extra }), "utf8");
  }

  /** The forwarded body when nothing but the Claude updater switch is added. */
  function expectForwarded(out: Buffer, input: Buffer): void {
    const sent = JSON.parse(input.toString("utf8")) as Record<string, unknown>;
    if (sent.program !== "claude") {
      expect(out).toBe(input);
      return;
    }
    expect(JSON.parse(out.toString("utf8"))).toEqual({ ...sent, env: { DISABLE_AUTOUPDATER: "1" } });
  }

  it.each(["cmd", "powershell", "pwsh", "bash", "wsl"])("forwards the freeform %s launch unchanged", async program => {
    const input = body({ program, model: "", effort: "", permission_mode: "", resume: "", terminal_kind: "freeform",
      fast: false, viewer: "terminal-viewer", viewer_version: 1 });
    expect(await injectAccountIntoPtyStart(input, deps())).toBe(input);
  });

  it("adds CLAUDE_CONFIG_DIR for a claude profile and leaves every other field untouched", async () => {
    const input = body({ profile_id: "claude-work" });
    const out = await injectAccountIntoPtyStart(input, deps());
    expect(out).not.toBe(input);
    const parsed = JSON.parse(out.toString("utf8")) as Record<string, unknown>;
    expect(parsed.env).toEqual({ DISABLE_AUTOUPDATER: "1", CLAUDE_CONFIG_DIR: claudeHome });
    expect(parsed.env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    const { env, ...rest } = parsed;
    void env;
    // The resolved account rides along so the runtime can remember it for reattach.
    expect(rest).toEqual({ ...START_BODY, profile_id: "claude-work", account_id: "claude_work" });
    expect(logs.join("\n")).toContain("claude-work");
    expect(logs.join("\n")).not.toContain(claudeHome);
  });

  it("injects RUSTC_WRAPPER=sccache into PTY env when sccache is available and unset", async () => {
    const prev = process.env.RUSTC_WRAPPER;
    delete process.env.RUSTC_WRAPPER;
    try {
      const input = body({ profile_id: "claude-work" });
      const out = await injectAccountIntoPtyStart(input, deps({ sccacheAvailable: true }));
      const parsed = JSON.parse(out.toString("utf8")) as { env: Record<string, string> };
      expect(parsed.env.RUSTC_WRAPPER).toBe("sccache");
      expect(parsed.env.CARGO_TARGET_DIR).toBeUndefined();

      // Existing explicit RUSTC_WRAPPER is preserved.
      const custom = body({ profile_id: "claude-work", env: { RUSTC_WRAPPER: "custom-cache" } });
      const outCustom = await injectAccountIntoPtyStart(custom, deps({ sccacheAvailable: true }));
      const parsedCustom = JSON.parse(outCustom.toString("utf8")) as { env: Record<string, string> };
      expect(parsedCustom.env.RUSTC_WRAPPER).toBe("custom-cache");
    } finally {
      if (prev !== undefined) process.env.RUSTC_WRAPPER = prev;
    }
  });

  it("forwards CLAUDE_CODE_OAUTH_TOKEN when oauth-token.txt exists in the Claude account home without logging it", async () => {
    const token = "sk-ant-oat-synthetic-year-token-12345";
    await writeFile(join(claudeHome, "oauth-token.txt"), `${token}\n`, "utf8");

    const out = await injectAccountIntoPtyStart(body({ account_id: "claude_work" }), deps());
    const parsed = JSON.parse(out.toString("utf8")) as { env: Record<string, string> };
    expect(parsed.env).toEqual({
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_CONFIG_DIR: claudeHome,
      CLAUDE_CODE_OAUTH_TOKEN: token,
    });
    expect(logs.join("\n")).not.toContain(token);
    expect(logs.join("\n")).not.toContain("sk-ant-oat");
  });

  it("omits CLAUDE_CODE_OAUTH_TOKEN when oauth-token.txt is absent or does not hold a valid setup token", async () => {
    const outMissing = await injectAccountIntoPtyStart(body({ account_id: "claude_work" }), deps());
    const parsedMissing = JSON.parse(outMissing.toString("utf8")) as { env: Record<string, string> };
    expect(parsedMissing.env).toEqual({ DISABLE_AUTOUPDATER: "1", CLAUDE_CONFIG_DIR: claudeHome });
    expect(parsedMissing.env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");

    await writeFile(join(claudeHome, "oauth-token.txt"), "not-a-setup-token\n", "utf8");
    const outInvalid = await injectAccountIntoPtyStart(body({ account_id: "claude_work" }), deps());
    const parsedInvalid = JSON.parse(outInvalid.toString("utf8")) as { env: Record<string, string> };
    expect(parsedInvalid.env).toEqual({ DISABLE_AUTOUPDATER: "1", CLAUDE_CONFIG_DIR: claudeHome });
    expect(parsedInvalid.env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
  });

  it("uses account_id from the tile's Account dropdown without any profile", async () => {
    const out = await injectAccountIntoPtyStart(body({ account_id: "claude_work" }), deps());
    const parsed = JSON.parse(out.toString("utf8")) as Record<string, unknown>;
    expect(parsed.env).toEqual({ DISABLE_AUTOUPDATER: "1", CLAUDE_CONFIG_DIR: claudeHome });
    expect(parsed.account_id).toBe("claude_work");
    expect(logs.join("\n")).toContain('account_id "claude_work"');
  });

  it("prefers account_id over the profile's accountRef", async () => {
    const out = await injectAccountIntoPtyStart(
      body({ program: "codex", profile_id: "codex-personal", account_id: "codex_personal" }),
      deps(),
    );
    const parsed = JSON.parse(out.toString("utf8")) as { env: Record<string, string>; account_id: string };
    expect(parsed.env).toEqual({ CODEX_HOME: codexHome });
    expect(parsed.account_id).toBe("codex_personal");
  });

  it("rejects when account_id names an unknown account", async () => {
    const input = body({ account_id: "nobody" });
    await expect(injectAccountIntoPtyStart(input, deps())).rejects.toThrow(PtyAccountResolutionError);
    await expect(injectAccountIntoPtyStart(input, deps())).rejects.toThrow('unknown account "nobody"');
  });

  it("adds CODEX_HOME for a codex profile", async () => {
    const out = await injectAccountIntoPtyStart(
      body({ program: "codex", model: "gpt-6-sol", profile_id: "codex-personal" }),
      deps(),
    );
    const parsed = JSON.parse(out.toString("utf8")) as { env: Record<string, string> };
    expect(parsed.env).toEqual({ CODEX_HOME: codexHome });
  });

  it("merges into an env object the UI already sent", async () => {
    const out = await injectAccountIntoPtyStart(
      body({ profile_id: "claude-work", env: { FOO: "bar" } }),
      deps(),
    );
    const parsed = JSON.parse(out.toString("utf8")) as { env: Record<string, string> };
    expect(parsed.env).toEqual({ FOO: "bar", DISABLE_AUTOUPDATER: "1", CLAUDE_CONFIG_DIR: claudeHome });
  });

  it("forwards the same bytes when there is no profile_id or account_id", async () => {
    const input = body({});
    const out = await injectAccountIntoPtyStart(input, deps());
    expectForwarded(out, input);
    expect(logs[0]).toMatch(/no profile_id/);
  });

  it.each([
    ["deliberate null account_id", { account_id: null }, /no profile_id/],
    ["deliberate empty account_id", { account_id: "" }, /no profile_id/],
    ["deliberate whitespace account_id", { account_id: "   " }, /no profile_id/],
    ["deliberate null profile_id", { profile_id: null }, /no profile_id/],
    ["deliberate empty profile_id", { profile_id: "" }, /no profile_id/],
    ["deliberate whitespace profile_id", { profile_id: "   " }, /no profile_id/],
    ["profile without accountRef", { profile_id: "claude-noacct" }, /no accountRef/],
    ["grok profile without accountRef", { program: "grok", profile_id: "grok" }, /no accountRef/],
    ["opencode profile without accountRef", { program: "opencode", profile_id: "opencode" }, /no accountRef/],
    ["muse profile without accountRef", { program: "muse", profile_id: "muse" }, /no accountRef/],
  ])("preserves default home launch on %s", async (_label, extra, why) => {
    const input = body(extra);
    const out = await injectAccountIntoPtyStart(input, deps());
    expectForwarded(out, input);
    expect(logs[0]).toMatch(why);
  });

  it.each([
    ["unknown profile", { profile_id: "missing" }, /unknown profile/],
    ["account with no bound home", { profile_id: "claude-unknown" }, /home unavailable/],
    ["accountRef that is not an account", { profile_id: "claude-bogus" }, /unknown account/],
    ["program the profile does not match", { profile_id: "codex-personal" }, /codex profile; program is claude/],
    ["program that takes no account home when account is requested", { program: "grok", account_id: "claude_work" }, /takes no account home/],
    ["non-string account_id (number)", { account_id: 123 }, /account_id is not a string/],
    ["non-string account_id (boolean)", { account_id: true }, /account_id is not a string/],
    ["non-string account_id (object)", { account_id: {} }, /account_id is not a string/],
    ["non-string profile_id (number)", { profile_id: 7 }, /profile_id is not a string/],
    ["non-string profile_id (boolean)", { profile_id: false }, /profile_id is not a string/],
    ["account bindings unavailable", { profile_id: "claude-work" }, /bindings unavailable/],
  ])("fails with actionable error on %s", async (_label, extra, why) => {
    const input = body(extra);
    const d = _label === "account bindings unavailable" ? { ...deps(), bindings: undefined } : deps();
    await expect(injectAccountIntoPtyStart(input, d)).rejects.toThrow(PtyAccountResolutionError);
    await expect(injectAccountIntoPtyStart(input, d)).rejects.toThrow(why);
  });

  it("fails open on a body that is not JSON", async () => {
    const raw = Buffer.from("not json", "utf8");
    expect(await injectAccountIntoPtyStart(raw, deps())).toBe(raw);
  });

  it("fails with actionable error when requested profile cannot be read", async () => {
    const input = body({ profile_id: "claude-work" });
    const throwingDeps = {
      ...deps(),
      loadProfiles: async () => {
        throw new Error("disk gone");
      },
    };
    await expect(injectAccountIntoPtyStart(input, throwingDeps)).rejects.toThrow(PtyAccountResolutionError);
    await expect(injectAccountIntoPtyStart(input, throwingDeps)).rejects.toThrow(/profiles unreadable: disk gone/);
  });

  it("preserves an explicit terminal_kind freeform intent through account injection", async () => {
    const out = await injectAccountIntoPtyStart(
      body({ profile_id: "claude-work", terminal_kind: "freeform" }),
      deps(),
    );
    const parsed = JSON.parse(out.toString("utf8")) as Record<string, unknown>;
    expect(parsed.terminal_kind).toBe("freeform");
  });

  /* New terminal: a start with no registered folder behind it, in a project folder or in a task's copy.
   * The account goes on exactly as it does for any other start, and a CLI without accounts is forwarded
   * with its profile and nothing added. */
  describe.each([
    ["a project folder", "C:\\Projects\\Atlas"],
    ["a task's copy", "C:\\Tasks\\atlas\\fix-the-login-a1b2c3d4"],
  ])("a terminal_kind freeform start in %s", (_where, cwd) => {
    const start = (extra: Record<string, unknown>) =>
      injectAccountIntoPtyStart(body({ cwd, terminal_kind: "freeform", ...extra }), deps());
    const parse = (out: Buffer) => JSON.parse(out.toString("utf8")) as Record<string, unknown>;

    it("attaches the picked Claude account", async () => {
      const parsed = parse(await start({ program: "claude", account_id: "claude_work" }));
      expect(parsed).toMatchObject({ cwd, terminal_kind: "freeform", account_id: "claude_work" });
      expect(parsed.env).toEqual({ DISABLE_AUTOUPDATER: "1", CLAUDE_CONFIG_DIR: claudeHome });
    });

    it("attaches the picked Codex account", async () => {
      const parsed = parse(await start({ program: "codex", model: "gpt-6.2-sol", account_id: "codex_personal" }));
      expect(parsed).toMatchObject({ cwd, terminal_kind: "freeform", account_id: "codex_personal" });
      expect(parsed.env).toEqual({ CODEX_HOME: codexHome });
    });

    it.each([
      ["grok", "grok-4.7", "grok"],
      ["opencode", "zen/gemini-2.5-flash", "opencode"],
      ["muse", "", "muse"],
      ["antigravity", ANTIGRAVITY_MODEL, undefined],
      ["cmd", "", undefined],
    ])("forwards %s with no account and no environment added", async (program, model, profileId) => {
      const sent = body({
        cwd, terminal_kind: "freeform", program, model,
        ...(profileId ? { profile_id: profileId } : {}),
      });
      expectForwarded(await injectAccountIntoPtyStart(sent, deps()), sent);
    });
  });

  it("forwards explicit intent bytes unchanged when no account is requested", async () => {
    const freeform = body({ terminal_kind: "freeform" });
    expectForwarded(await injectAccountIntoPtyStart(freeform, deps()), freeform);
  });

  /* S0-G (UI-6): /pty/start is where a retired model id becomes the current one, for every
   * harness, so the Runtime never sees a legacy id and the tile label cannot disagree. */
  it.each([
    ["codex", "gpt-5.6-terra-900k", "gpt-6.1-terra-900k"],
    ["codex", "gpt-5.3-codex-spark", "gpt-6.2-sol"],
    ["claude", "claude-sonnet-5", "claude-sonnet-5-6"],
    ["grok", "grok-4.6", "grok-4.7"],
    ["antigravity", "gemini-3.7-flash", "gemini-4-hydrogen-high"],
  ])("upgrades a legacy %s model %s to %s with no account requested", async (program, legacy, current) => {
    const input = body({ program, model: legacy });
    const out = await injectAccountIntoPtyStart(input, deps());
    const parsed = JSON.parse(out.toString("utf8")) as Record<string, unknown>;
    const env = program === "claude" ? { env: { DISABLE_AUTOUPDATER: "1" } } : {};
    expect(parsed).toEqual({ ...START_BODY, program, model: current, ...env });
  });

  it("upgrades a legacy model on the account-injection path too", async () => {
    const out = await injectAccountIntoPtyStart(
      body({ program: "codex", model: "gpt-5.6-terra-900k", profile_id: "codex-personal" }),
      deps(),
    );
    const parsed = JSON.parse(out.toString("utf8")) as Record<string, unknown>;
    expect(parsed.model).toBe("gpt-6.1-terra-900k");
    expect(parsed.env).toEqual({ CODEX_HOME: codexHome });
  });

  it.each(["", " \t", undefined])("fills an Antigravity /pty/start model of %j from shared policy", async (model) => {
    const input = body({ program: "antigravity", model });
    const out = await injectAccountIntoPtyStart(input, deps());
    expect(JSON.parse(out.toString("utf8"))).toEqual({
      ...START_BODY, program: "antigravity", model: ANTIGRAVITY_MODEL,
    });
    const codex = body({ program: "codex", model });
    expect(await injectAccountIntoPtyStart(codex, deps())).toBe(codex);
  });

  it("switches off Claude Code's own updater on every claude start, keeping env the UI sent", async () => {
    const input = body({ env: { FOO: "bar", DISABLE_AUTOUPDATER: "0" } });
    const parsed = JSON.parse((await injectAccountIntoPtyStart(input, deps())).toString("utf8")) as {
      env: Record<string, string>;
    };
    expect(parsed.env).toEqual({ FOO: "bar", DISABLE_AUTOUPDATER: "1" });
    const codex = body({ program: "codex" });
    expect(await injectAccountIntoPtyStart(codex, deps())).toBe(codex);
  });

  it("leaves a legacy id of another harness alone (a mismatch, not a migration)", async () => {
    const input = body({ program: "codex", model: "grok-4.6" });
    expect(await injectAccountIntoPtyStart(input, deps())).toBe(input);
  });

  it("starts a model of a provider Meridian no longer configures on the OpenCode default, and logs it", async () => {
    const [retiredProvider] = SHARED_MODELS.harnesses.opencode!.retiredProviders!;
    const stored = `${retiredProvider}/finch-7b`;
    const out = await injectAccountIntoPtyStart(body({ program: "opencode", model: stored }), deps());
    expect((JSON.parse(out.toString("utf8")) as Record<string, unknown>).model).toBe(OPENCODE_MODEL);
    expect(logs).toContain(`[bridge] pty/start: retired model "${stored}" launches as "${OPENCODE_MODEL}"`);

    // Any other provider is left to OpenCode: a project may define its own.
    const own = body({ program: "opencode", model: "example-local/finch-7b" });
    expect(await injectAccountIntoPtyStart(own, deps())).toBe(own);
    // The provider id is retired for OpenCode only.
    const codex = body({ program: "codex", model: stored });
    expect(await injectAccountIntoPtyStart(codex, deps())).toBe(codex);
  });
});
