import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatSessionSummary } from "../chat/chatClient";
import { TestNode, findAll, findOne, findOptional, installTestDom } from "../chat/testDom";
import type { AccountOption } from "./accountChoice";
import { readFastMode } from "./fastMode";
import { publishLaunchRoster, resetLaunchRosterForTesting } from "./launchRoster";
import {
  NewTerminalDialog,
  TERMINAL_PROGRAMS,
  defaultTerminalModel,
  newTerminalLaunch,
  terminalModelOptions,
  terminalPlaceChoices,
  type NewTerminalLaunch,
} from "./NewTerminalDialog";
import type { RailProfile } from "./railLabel";
import { SHELL_LABELS, type Project } from "./projectModel";

const PROJECT = { key: "arbor", name: "Arbor", folder: "C:\\Projects\\Arbor" };
const TASK_FOLDER = "C:\\Tasks\\arbor\\fix-the-login-a1b2c3d4";

function session(overrides: Partial<ChatSessionSummary>): ChatSessionSummary {
  return {
    id: "main", title: "Project chat", model: "claude:opus", provider: "claude", kind: "project-chat",
    branch: null, folder: null, running: false, commits: 0, pr: null, landed: false,
    createdAt: null, updatedAt: null,
    ...overrides,
  };
}

const SESSIONS: ChatSessionSummary[] = [
  session({}),
  session({ id: "t-open", kind: "task", title: "Fix the login", folder: TASK_FOLDER, branch: "task/fix-the-login" }),
  session({ id: "t-draft", kind: "task", title: "A draft", draft: true }),
  session({ id: "t-landed", kind: "task", title: "Merged work", folder: "C:\\Tasks\\arbor\\merged", landed: true }),
  session({ id: "t-done", kind: "task", title: "Checked off", folder: "C:\\Tasks\\arbor\\done", done: true }),
];

const PROFILES: RailProfile[] = [
  { id: "claude", label: "Claude", harness: "claude", model: "claude-opus-5-6", effort: "max" },
  { id: "codex", label: "Codex", harness: "codex", model: "gpt-6.2-sol" },
  { id: "grok", label: "Grok", harness: "grok", model: "grok-4.7" },
  { id: "opencode", label: "Qwen", harness: "opencode", model: "example-local/qwen9.9-11b", effort: "n/a" },
];

const ACCOUNTS: AccountOption[] = [
  { id: "claude_personal", label: "Claude Personal", provider: "claude" },
  { id: "claude_work", label: "Claude Work", provider: "claude" },
  { id: "codex_personal", label: "Codex Personal", provider: "codex" },
];

describe("New terminal: what the dialog offers and launches", () => {
  it("offers the six CLIs and a plain shell", () => {
    expect(TERMINAL_PROGRAMS.map((program) => program.label)).toEqual([
      "Claude Code", "Codex", "OpenCode", "Grok", "Antigravity", "Muse", "Shell",
    ]);
    expect(TERMINAL_PROGRAMS.map((program) => program.id)).toEqual([
      "claude", "codex", "opencode", "grok", "antigravity", "muse", "cmd",
    ]);
  });

  it("lists the project folder, then only tasks that are open and have a copy", () => {
    expect(terminalPlaceChoices(PROJECT, SESSIONS)).toEqual([
      { id: "", folder: PROJECT.folder, label: "Project folder · Arbor" },
      {
        id: "t-open",
        folder: TASK_FOLDER,
        label: "Task · Fix the login",
        place: { projectFolder: PROJECT.folder, label: "Fix the login" },
      },
    ]);
  });

  it("offers each CLI's models, none for Muse or the shell, and a profile's model the list lacks", () => {
    for (const harness of ["claude", "codex", "grok", "antigravity", "opencode"]) {
      expect(terminalModelOptions(harness, [], null).length, harness).toBeGreaterThan(0);
    }
    expect(terminalModelOptions("muse", PROFILES, null)).toEqual([]);
    expect(terminalModelOptions("cmd", PROFILES, null)).toEqual([]);
    const withProfile = terminalModelOptions(
      "opencode",
      [{ id: "oc", label: "Mine", harness: "opencode", model: "example/own-model" }],
      null,
    );
    expect(withProfile.at(-1)).toEqual({ id: "example/own-model", label: "example/own-model" });
  });

  it("starts on the default profile's model, else the shared default, else the first listed", () => {
    const grok = terminalModelOptions("grok", PROFILES, null);
    expect(defaultTerminalModel("grok", PROFILES, grok)).toBe("grok-4.7");
    const claude = terminalModelOptions("claude", [], null);
    expect(defaultTerminalModel("claude", [], claude)).toBe("claude-opus-5-6");
    expect(defaultTerminalModel("claude", [], [{ id: "only", label: "Only" }])).toBe("only");
    expect(defaultTerminalModel("cmd", PROFILES, [])).toBe("");
  });

  it.each([
    ["the project folder", terminalPlaceChoices(PROJECT, SESSIONS)[0]],
    ["a task's copy", terminalPlaceChoices(PROJECT, SESSIONS)[1]],
  ])("builds a start with no registered folder for every program in %s", (_where, place) => {
    const context = { profiles: PROFILES, accounts: ACCOUNTS };
    const launch = (harness: string, model: string, extra: { accountId?: string; fast?: boolean } = {}) =>
      newTerminalLaunch({ place, harness, model, fast: extra.fast ?? false, accountId: extra.accountId }, context);

    // Claude has no fast lane, so a stray flag is dropped.
    expect(launch("claude", "claude-opus-5-6", { accountId: "claude_work", fast: true })).toEqual({
      harness: "claude",
      folder: place.folder,
      model: "claude-opus-5-6",
      opts: { effort: "max", profileId: "claude", accountId: "claude_work", fast: false, terminalKind: "freeform" },
      ...(place.place ? { place: place.place } : {}),
    });
    // No pick: the provider's own default account.
    expect(launch("codex", "gpt-6.2-sol").opts).toEqual({
      effort: "medium", profileId: "codex", accountId: "codex_personal", fast: false, terminalKind: "freeform",
    });
    // A model no profile names: no profile, the shared default effort.
    expect(launch("claude", "claude-sonnet-5-6").opts).toEqual({
      effort: "medium", accountId: "claude_personal", fast: false, terminalKind: "freeform",
    });
    // CLIs without accounts carry none, and Fast is never on for them.
    expect(launch("grok", "grok-4.7", { fast: true }).opts).toEqual({
      effort: "high", profileId: "grok", fast: false, terminalKind: "freeform",
    });
    expect(launch("antigravity", "gemini-4-hydrogen-high").opts).toEqual({
      effort: "high", fast: false, terminalKind: "freeform",
    });
    expect(launch("opencode", "example-local/qwen9.9-11b").opts).toEqual({
      effort: "n/a", profileId: "opencode", fast: false, terminalKind: "freeform",
    });
    // Muse and the shell take no model whatever was picked for another program.
    expect(launch("muse", "left-over")).toMatchObject({ model: "", opts: { fast: false, terminalKind: "freeform" } });
    expect(launch("cmd", "left-over")).toEqual({
      harness: "cmd",
      folder: place.folder,
      model: "",
      opts: { fast: false, terminalKind: "freeform" },
      ...(place.place ? { place: place.place } : {}),
    });
    for (const program of TERMINAL_PROGRAMS) {
      const built = launch(program.id, "m");
      expect(built.folder).toBe(place.folder);
      expect(built.opts.terminalKind).toBe("freeform");
    }
  });
});

describe("NewTerminalDialog", () => {
  let container: TestNode;
  let root: Root | null = null;
  const storage = new Map<string, string>();
  let opened: NewTerminalLaunch[];
  let closed: number;

  const flush = async () => {
    for (let i = 0; i < 4; i++) await act(async () => { await Promise.resolve(); });
  };
  const named = (name: string) => (node: TestNode) => node.getAttribute("name") === name;
  const field = (name: string) => findOne(container, named(name));
  const optionLabels = (name: string) => field(name).options.map((option) => option.textContent);
  const change = (node: TestNode) => {
    const key = Object.keys(node).find((candidate) => candidate.startsWith("__reactProps$"))!;
    const props = (node as unknown as Record<string, { onChange: (event: unknown) => void }>)[key];
    act(() => props.onChange({ target: node, currentTarget: node }));
  };
  const choose = (name: string, value: string) => {
    const node = field(name);
    node.value = value;
    change(node);
  };
  const flip = (node: TestNode) => {
    node.checked = !node.checked;
    change(node);
  };
  const click = (node: TestNode) => act(() => {
    node.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
  });
  const openButton = () => findOne(container, (node) => node.getAttribute("data-testid") === "mc-new-terminal-open");

  async function mount(loadTasks: () => Promise<ChatSessionSummary[]> = async () => SESSIONS, project_settings?: Project["project_settings"]) {
    root = createRoot(container as unknown as Element);
    act(() => root!.render(
      <NewTerminalDialog
        project={{ ...PROJECT, project_settings }}
        profiles={PROFILES}
        accounts={ACCOUNTS}
        catalog={null}
        loadTasks={loadTasks}
        onOpen={(launch) => opened.push(launch)}
        onClose={() => { closed += 1; }}
      />,
    ));
    await flush();
  }

  beforeEach(() => {
    storage.clear();
    opened = [];
    closed = 0;
    ({ container } = installTestDom(storage));
  });

  afterEach(async () => {
    if (root) act(() => root?.unmount());
    root = null;
    await flush();
    vi.unstubAllGlobals();
  });

  it("opens Claude Code in the project folder on the defaults with one click", async () => {
    await mount();
    expect(optionLabels("terminal-place")).toEqual(["Project folder · Arbor", "Task · Fix the login"]);
    expect(optionLabels("terminal-program")).toEqual(TERMINAL_PROGRAMS.map((program) => program.label));
    expect(field("terminal-model").value).toBe("claude-opus-5-6");
    expect(optionLabels("terminal-account")).toEqual(["Claude Personal", "Claude Work"]);
    click(openButton());
    expect(opened).toEqual([{
      harness: "claude",
      folder: PROJECT.folder,
      model: "claude-opus-5-6",
      opts: { effort: "max", profileId: "claude", accountId: "claude_personal", fast: false, terminalKind: "freeform" },
    }]);
    expect(closed).toBe(1);
  });

  it.each(Object.keys(SHELL_LABELS) as Array<keyof typeof SHELL_LABELS>)("launches Shell as %s without CLI options", async terminalShell => {
    await mount(undefined, { terminalShell });
    expect(optionLabels("terminal-program")).toContain(terminalShell === "cmd" ? "Shell" : "Shell · " + SHELL_LABELS[terminalShell]);
    choose("terminal-program", "cmd");
    click(openButton());
    expect(opened[0]).toEqual({
      harness: terminalShell, folder: PROJECT.folder, model: "", opts: { fast: false, terminalKind: "freeform" },
    });
  });

  it("preselects the account chosen for all of Meridian, ignoring an account an earlier version saved for the project", async () => {
    publishLaunchRoster({
      profiles: PROFILES, accounts: ACCOUNTS,
      accountPolicy: { policies: [{ provider: "claude", primary: "claude_work", fallbackOrder: [], automaticFallback: false }] },
    });
    try {
      const saved = { accounts: { claude: "claude_personal" } } as Project["project_settings"];
      await mount(undefined, saved);
      expect(field("terminal-account").value).toBe("claude_work");
      // A pick in the dialog is for this terminal only, and still wins.
      choose("terminal-account", "claude_personal");
      click(openButton());
      expect(opened[0]?.opts.accountId).toBe("claude_personal");
    } finally {
      resetLaunchRosterForTesting();
    }
  });

  it("never forwards an arbitrary program from the project registry", async () => {
    await mount(undefined, { terminalShell: "unknown.exe" as "cmd" });
    choose("terminal-program", "cmd");
    click(openButton());
    expect(opened[0].harness).toBe("cmd");
  });

  it("opens the picked CLI, model and account in a task's copy and names the task", async () => {
    await mount();
    choose("terminal-place", "t-open");
    choose("terminal-program", "codex");
    expect(optionLabels("terminal-account")).toEqual(["Codex Personal"]);
    choose("terminal-program", "claude");
    choose("terminal-account", "claude_work");
    const sonnet = field("terminal-model").options.find((option) => option.value.includes("sonnet"))!;
    choose("terminal-model", sonnet.value);
    click(openButton());
    expect(opened).toEqual([{
      harness: "claude",
      folder: TASK_FOLDER,
      model: sonnet.value,
      opts: { effort: "medium", accountId: "claude_work", fast: false, terminalKind: "freeform" },
      place: { projectFolder: PROJECT.folder, label: "Fix the login" },
    }]);
  });

  it("shows the Fast switch only for a CLI with a paid lane, and remembers it", async () => {
    await mount();
    const fastSwitch = () => findOptional(container, (node) => node.getAttribute("role") === "switch");
    choose("terminal-program", "codex");
    expect(fastSwitch()?.getAttribute("aria-label")).toBe("Codex Fast 2.5×");
    expect(fastSwitch()?.checked).toBe(false);
    flip(fastSwitch()!);
    expect(readFastMode("codex")).toBe(true);
    expect(fastSwitch()?.checked).toBe(true);
    click(openButton());
    expect(opened[0].opts.fast).toBe(true);
    for (const harness of ["claude", "opencode", "grok", "antigravity", "muse", "cmd"]) {
      choose("terminal-program", harness);
      expect(fastSwitch(), harness).toBeUndefined();
    }
  });

  it("offers no model or account for the shell and for Muse", async () => {
    await mount();
    choose("terminal-program", "cmd");
    expect(findOptional(container, named("terminal-model"))).toBeUndefined();
    expect(findOptional(container, named("terminal-account"))).toBeUndefined();
    click(openButton());
    expect(opened[0]).toEqual({
      harness: "cmd", folder: PROJECT.folder, model: "", opts: { fast: false, terminalKind: "freeform" },
    });
    choose("terminal-program", "muse");
    expect(findOptional(container, named("terminal-model"))).toBeUndefined();
    expect(container.textContent).toContain("Muse runs the model its subscription is set to.");
  });

  it("still offers the project folder when the tasks cannot be listed", async () => {
    await mount(async () => { throw new Error("offline"); });
    expect(optionLabels("terminal-place")).toEqual(["Project folder · Arbor"]);
    expect(container.textContent).toContain("tasks could not be listed");
    click(openButton());
    expect(opened[0].folder).toBe(PROJECT.folder);
  });

  it("Cancel closes without opening anything", async () => {
    await mount();
    click(findAll(container, (node) => node.tagName === "BUTTON" && node.textContent === "Cancel")[0]);
    expect(opened).toEqual([]);
    expect(closed).toBe(1);
  });
});
