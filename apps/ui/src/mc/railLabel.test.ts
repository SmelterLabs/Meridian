import { describe, it, expect, vi } from "vitest";
import { runWord } from "./railLabel";
import { setLiveHarnessModels } from "./modelDisplayName";
import {
  deriveSessionStatus,
  mcSessionFromPanel,
  railLabel,
  terminalTabTitle,
  terminalTabTitleParts,
  type McSession,
} from "./railLabel";

const s = (id: string, folder: string, harness = "claude"): McSession => ({ id, harness, folder });

describe("deriveSessionStatus", () => {
  it("marks dead panels dead", () => {
    expect(deriveSessionStatus({ dead: true, outputActive: true })).toBe("dead");
  });

  it("marks a terminal with live output as working", () => {
    expect(deriveSessionStatus({ dead: false, outputActive: true })).toBe("working");
  });

  it("keeps idle live panels as live", () => {
    expect(deriveSessionStatus({ dead: false, outputActive: false })).toBe("live");
    expect(deriveSessionStatus({ dead: false })).toBe("live");
  });
});

describe("mcSessionFromPanel", () => {
  it("maps terminal output activity to working", () => {
    const dead = new Set<string>();
    expect(
      mcSessionFromPanel(
        {
          id: "term-panel-1",
          params: { harness: "claude", folder: "C:\\dev\\Atlas", sessionId: "pty-1" },
        },
        dead,
        { outputActiveSessionIds: new Set(["pty-1"]) },
      ).status,
    ).toBe("working");
  });

  it("keeps a terminal live when it is not in the output-active set", () => {
    const dead = new Set<string>();
    expect(
      mcSessionFromPanel(
        {
          id: "term-panel-1",
          params: { harness: "claude", folder: "C:\\dev\\Atlas", sessionId: "pty-1" },
        },
        dead,
        { outputActiveSessionIds: new Set() },
      ).status,
    ).toBe("live");
  });

  it("marks dead ids dead even when output is active", () => {
    const dead = new Set(["term-1"]);
    expect(
      mcSessionFromPanel(
        {
          id: "term-1",
          params: { harness: "claude", folder: "C:\\dev\\Atlas", sessionId: "pty-1" },
        },
        dead,
        { outputActiveSessionIds: new Set(["pty-1"]) },
      ).status,
    ).toBe("dead");
  });

  it("carries the panel's profile id and role through", () => {
    const session = mcSessionFromPanel(
      {
        id: "term-2",
        params: {
          harness: "codex",
          folder: "C:\\dev\\Atlas-w2",
          sessionId: "pty-2",
          profileId: "codex",
          terminalRole: "router",
        },
      },
      new Set(),
    );
    expect(session.profileId).toBe("codex");
    expect(session.terminalRole).toBe("router");
  });
});

describe("railLabel", () => {
  it("reads the tile's own CLI and model, whatever profiles are saved", () => {
    const a: McSession = { id: "1", harness: "opencode", folder: "C:\\dev\\Meridian-w3", model: "example-local/qwen9.9-11b" };
    expect(railLabel(a, [a])).toBe("Qwen9.9 11B · Meridian-w3");
    expect(railLabel({ ...a, model: undefined }, [a])).toBe("opencode · Meridian-w3");
  });

  it("names the account after the worktree, and reads the same on every surface", () => {
    const accounts = [
      { id: "claude_personal", label: "Claude Personal", provider: "claude" },
      { id: "claude_work", label: "Claude Work", provider: "claude" },
    ];
    const a: McSession = { id: "1", harness: "claude", folder: "C:\\Projects\\Meridian\\w6", accountId: "claude_work" };
    expect(railLabel(a, [a], accounts)).toBe("claude · w6 · Work");
    expect(terminalTabTitle(a, accounts)).toBe("claude · w6 · Work");
    // An account the store does not list is still named, by id.
    expect(railLabel({ ...a, accountId: "claude_x" }, [a], accounts)).toBe("claude · w6 · X");
    // No account, no third part.
    expect(railLabel({ ...a, accountId: null }, [a], accounts)).toBe("claude · w6");
  });

  it("uses harness + last path segment when unique", () => {
    const a = s("1", "C:\\dev\\Atlas");
    expect(railLabel(a, [a])).toBe("claude · Atlas");
  });

  it("handles forward slashes and trailing separators", () => {
    const a = s("1", "C:/dev/Home Base/");
    expect(railLabel(a, [a])).toBe("claude · Home Base");
  });

  it("appends #1/#2 when two sessions share harness + folder", () => {
    const a = s("1", "C:\\dev\\Atlas");
    const b = s("2", "C:\\dev\\Atlas");
    const all = [a, b];
    expect(railLabel(a, all)).toBe("claude · Atlas #1");
    expect(railLabel(b, all)).toBe("claude · Atlas #2");
  });

  it("does NOT collide across different harnesses in the same folder", () => {
    const a = s("1", "C:\\dev\\Atlas", "claude");
    const b = s("2", "C:\\dev\\Atlas", "codex");
    const all = [a, b];
    expect(railLabel(a, all)).toBe("claude · Atlas");
    expect(railLabel(b, all)).toBe("codex · Atlas");
  });

  it("names the worktree leaf, never a project-name transform", () => {
    const a = s("1", "C:\\dev\\CS Dashboard\\codex", "codex");
    expect(railLabel(a, [a])).toBe("codex · codex");
  });

  it("still numbers #1/#2 for two sessions in the same nested folder", () => {
    const a = s("1", "C:\\dev\\CS Dashboard\\codex", "codex");
    const b = s("2", "C:\\dev\\CS Dashboard\\codex", "codex");
    const all = [a, b];
    expect(railLabel(a, all)).toBe("codex · codex #1");
    expect(railLabel(b, all)).toBe("codex · codex #2");
  });
});

describe("runWord: the tile names the model for every harness", () => {
  // What the Bridge reports the Muse CLI is set to (liveModels on GET /profiles).
  setLiveHarnessModels({ muse: "muse-wonder-1.0" });

  it("leads with harness and model", () => {
    expect(runWord("claude", "opus[1m]")).toBe("Claude · Opus");
    expect(runWord("claude", "claude-opus-5-5")).toBe("Claude Opus 5.5");
    expect(runWord("codex", "gpt-6.2-sol")).toBe("Codex GPT-6.2 Sol");
    expect(runWord("grok", "grok-4.7")).toBe("Grok 4.7");
    expect(runWord("antigravity", "gemini-4-neon-medium")).toBe("Antigravity 4 Neon");
    expect(runWord("muse", "subscription-default")).toBe("Muse Wonder 1.0");
    // A Muse tile launches with an empty model; it still reads the live one.
    expect(runWord("muse", "")).toBe("Muse Wonder 1.0");
    expect(runWord("opencode", "example-local/qwen9.9-11b")).toBe("Qwen9.9 11B");
  });

  it("keeps the bare harness word when the model is unknown", () => {
    expect(runWord("claude", "")).toBe("claude");
    expect(runWord("codex", undefined)).toBe("codex");
  });

  it("puts the model in the tile title and its parts", () => {
    const w3 = { harness: "claude", folder: "C:\\dev\\Atlas\\w3", model: "opus[1m]" };
    expect(terminalTabTitle(w3)).toBe("Claude · Opus · w3");
    expect(terminalTabTitleParts(w3)).toEqual({ harness: "Claude · Opus", worktree: "w3", account: "" });
  });
});

describe("terminalTabTitle", () => {
  it("is harness · worktree leaf, with a middle dot, on every surface", () => {
    expect(terminalTabTitle({ harness: "claude", folder: "C:\\Users\\dev\\Home Base" })).toBe("claude · Home Base");
    expect(terminalTabTitle({ harness: "codex", folder: "C:\\dev\\CS Dashboard\\codex" })).toBe("codex · codex");
    expect(terminalTabTitle({ harness: "codex", folder: "C:\\dev\\Atlas-codex" })).toBe("codex · Atlas-codex");
    expect(terminalTabTitle({ harness: "claude", folder: "C:\\Projects\\Meridian\\w6" })).toBe("claude · w6");
    expect(terminalTabTitle({ harness: "codex", folder: "codex" })).toBe("codex · codex");
  });

  it("uses a distinct title for the Home Base router tile", () => {
    expect(terminalTabTitle({ harness: "claude", folder: "C:\\Users\\dev\\Home Base", terminalRole: "router" })).toBe(
      "Router - Home Base",
    );
  });

  it("the default Personal account is an account too: codex_personal reads Personal, with or without the store", () => {
    const accounts = [{ id: "codex_personal", label: "Personal", provider: "codex" }];
    const w2 = { harness: "codex", folder: "C:\\Projects\\Meridian\\w2", accountId: "codex_personal" };
    expect(terminalTabTitle(w2, accounts)).toBe("codex · w2 · Personal");
    expect(terminalTabTitle(w2, [{ id: "codex_personal", label: "Codex Personal", provider: "codex" }])).toBe(
      "codex · w2 · Personal",
    );
    // Store not loaded yet: the id's own word stands in.
    expect(terminalTabTitle(w2, [])).toBe("codex · w2 · Personal");
    expect(terminalTabTitleParts(w2, accounts)).toEqual({ harness: "codex", worktree: "w2", account: "Personal" });
  });

  it("appends the account word for a tile on a Bridge-managed account", () => {
    const accounts = [{ id: "codex_work_1", label: "Codex Work 1", provider: "codex" }];
    expect(
      terminalTabTitle({ harness: "codex", folder: "C:\\Projects\\Meridian\\w4", accountId: "codex_work_1" }, accounts),
    ).toBe("codex · w4 · Work 1");
  });
});

describe("a New terminal tile's title", () => {
  it("names the project folder, and the task when the terminal is in a task's copy", async () => {
    const values = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
    });
    try {
      const { rememberTerminalPlace } = await import("./terminalPlaces");
      const copy = "C:\\Tasks\\atlas\\fix-the-login-a1b2c3d4";
      expect(terminalTabTitle({ harness: "codex", folder: "C:\\Projects\\Atlas", model: "gpt-6.2-sol" }))
        .toBe("Codex GPT-6.2 Sol · Atlas");
      expect(terminalTabTitle({ harness: "codex", folder: copy, model: "gpt-6.2-sol" }))
        .toBe("Codex GPT-6.2 Sol · fix-the-login-a1b2c3d4");
      rememberTerminalPlace(copy, { projectFolder: "C:\\Projects\\Atlas", label: "Fix the login" });
      expect(terminalTabTitle({ harness: "codex", folder: copy, model: "gpt-6.2-sol" }))
        .toBe("Codex GPT-6.2 Sol · Fix the login");
      expect(terminalTabTitleParts({ harness: "cmd", folder: copy }))
        .toEqual({ harness: "Shell", worktree: "Fix the login", account: "" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("calls the plain shell Shell", () => {
    expect(terminalTabTitle({ harness: "cmd", folder: "C:\\Projects\\Atlas" })).toBe("Shell · Atlas");
  });
});
