import { describe, expect, it } from "vitest";
import type { ProjectChatMessage } from "../../../../shared/contracts/project-chat";
import { extractSubagents, isSubagentTool, sameSubagents, type LiveSubagent } from "./subagents";

describe("subagent detection and extraction", () => {
  it("recognizes subagent tools across Claude, Antigravity, Codex, and delegate harnesses while ignoring normal tools", () => {
    expect(isSubagentTool("Agent")).toBe(true);
    expect(isSubagentTool("Agent: Explore — Find chat files")).toBe(true);
    expect(isSubagentTool("Task: Audit auth flow")).toBe(true);
    expect(isSubagentTool("invoke_subagent: Codebase Researcher")).toBe(true);
    expect(isSubagentTool("spawn_agent: Test Runner")).toBe(true);
    expect(isSubagentTool("delegate: Verify build")).toBe(true);
    expect(isSubagentTool("mcp: spawn_agent")).toBe(true);

    expect(isSubagentTool("Bash: pnpm test")).toBe(false);
    expect(isSubagentTool("shell: git status")).toBe(false);
    expect(isSubagentTool("Read: apps/ui/src/chat/subagents.ts")).toBe(false);
    expect(isSubagentTool("Edit: apps/ui/src/chat/ProjectChat.tsx")).toBe(false);
    expect(isSubagentTool("Write: notes.md")).toBe(false);
    expect(isSubagentTool("Grep: taskStatus")).toBe(false);
    expect(isSubagentTool("Glob: **/*.ts")).toBe(false);
    expect(isSubagentTool("TaskCreate: Add unit tests")).toBe(false);
    expect(isSubagentTool("TaskUpdate: mark done")).toBe(false);
    expect(isSubagentTool("read_file: agent.ts")).toBe(false);
    expect(isSubagentTool("")).toBe(false);
    expect(isSubagentTool(undefined)).toBe(false);
  });

  it("extracts running, done, and error subagents with running ordered first (most recent first)", () => {
    const messages: ProjectChatMessage[] = [
      { id: "u1", role: "user", text: "Audit the chat workspace" },
      { id: "t-bash", role: "tool", title: "Bash: git status", status: "completed", text: "clean" },
      {
        id: "sub-1",
        role: "tool",
        title: "Agent: Explore — Inspect chat state",
        status: "completed",
        text: "Found 3 files in apps/ui/src/chat.",
      },
      {
        id: "sub-2",
        role: "tool",
        title: "invoke_subagent: Security Auditor",
        status: "failed",
        text: "Timeout waiting for response",
      },
      {
        id: "sub-3",
        role: "tool",
        title: "Task: Review CSS tokens in glass.css and verify no literal hex colors exist",
        status: "running",
        text: "Scanning theme stylesheets...",
      },
      {
        id: "sub-4",
        role: "tool",
        title: "invoke_subagent: Codebase Researcher — Trace attention state",
        status: "running",
        text: "Checking projectChatAttention.ts",
      },
    ];

    const list = extractSubagents(messages, true);
    expect(list.map((s) => s.id)).toEqual(["sub-4", "sub-3", "sub-2", "sub-1"]);

    expect(list[0]).toEqual({
      id: "sub-4",
      name: "Codebase Researcher",
      summary: "Trace attention state",
      detail: "Checking projectChatAttention.ts",
      status: "running",
    });
    expect(list[1]).toEqual({
      id: "sub-3",
      name: "Task",
      summary: "Review CSS tokens in glass.css and verify no literal hex colors exist",
      detail: "Scanning theme stylesheets...",
      status: "running",
    });
    expect(list[2]).toEqual({
      id: "sub-2",
      name: "Security Auditor",
      summary: "Timeout waiting for response",
      detail: "Timeout waiting for response",
      status: "error",
    });
    expect(list[3]).toEqual({
      id: "sub-1",
      name: "Explore",
      summary: "Inspect chat state",
      detail: "Found 3 files in apps/ui/src/chat.",
      status: "done",
    });
  });

  it("never leaves a subagent spinning once the parent turn has ended", () => {
    const messages: ProjectChatMessage[] = [
      { id: "sub-unfinished", role: "tool", title: "Agent: Explore", status: "running", text: "Checking files" },
    ];
    expect(extractSubagents(messages, false)[0]?.status).toBe("done");

    const interruptedMessages: ProjectChatMessage[] = [
      { id: "sub-cut", role: "tool", title: "invoke_subagent: Researcher", status: "running", text: "Working..." },
      { id: "n1", role: "notice", status: "interrupted", text: "Interrupted by Bridge restart." },
    ];
    expect(extractSubagents(interruptedMessages, false)[0]?.status).toBe("interrupted");
  });

  it("compares subagent lists by length, order, and every displayed field", () => {
    const first: LiveSubagent = {
      id: "sub-1",
      name: "Explore",
      summary: "Inspect chat state",
      detail: "Found 3 files.",
      status: "running",
    };
    const second: LiveSubagent = {
      id: "sub-2",
      name: "Test Runner",
      summary: "Run UI suite",
      detail: "All passed.",
      status: "done",
    };

    expect(sameSubagents([], [])).toBe(true);
    expect(sameSubagents([first, second], [{ ...first }, { ...second }])).toBe(true);
    expect(sameSubagents([first, second], [second, first])).toBe(false);
    expect(sameSubagents([first], [first, second])).toBe(false);
    expect(sameSubagents([first, second], [first])).toBe(false);
    expect(sameSubagents([first], [{ ...first, id: "sub-other" }])).toBe(false);
    expect(sameSubagents([first], [{ ...first, name: "Auditor" }])).toBe(false);
    expect(sameSubagents([first], [{ ...first, summary: "Different summary" }])).toBe(false);
    expect(sameSubagents([first], [{ ...first, detail: "Different detail" }])).toBe(false);
    expect(sameSubagents([first], [{ ...first, status: "done" }])).toBe(false);
  });
});
