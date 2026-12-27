import type { ProjectChatMessage } from "../../../../shared/contracts/project-chat";

export type SubagentStatus = "running" | "done" | "error" | "interrupted";

export interface LiveSubagent {
  id: string;
  name: string;
  summary: string;
  detail: string;
  status: SubagentStatus;
}

const EXACT_SUBAGENT_TOOLS = new Set([
  "agent",
  "task",
  "subagent",
  "sub-agent",
  "sub_agent",
  "delegate",
  "invoke_subagent",
  "spawn_agent",
  "spawn_subagent",
  "run_subagent",
  "delegate_task",
  "launch_subagent",
  "start_subagent",
  "create_subagent",
]);

const SUBAGENT_TOOL_PATTERN = /^(?:(?:invoke|spawn|run|launch|create|start|call)[-_]?(?:sub)?agent|sub[-_]?agent(?:[-_].+)?|delegate(?:[-_](?:task|agent|subagent))?)$/i;
const STRICT_SUBAGENT_MCP_PATTERN = /^(?:(?:invoke|spawn|run|launch|create|start|call)[-_]?(?:sub)?agent|delegate[-_](?:task|agent|subagent))$/i;

const NON_SUBAGENT_TOOLS = new Set([
  "bash",
  "shell",
  "sh",
  "cmd",
  "powershell",
  "run_command",
  "read",
  "read_file",
  "view_file",
  "edit",
  "edit_file",
  "multiedit",
  "write",
  "write_file",
  "grep",
  "glob",
  "find",
  "search",
  "search_web",
  "list_dir",
]);

function matchesSubagentName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (!lower || NON_SUBAGENT_TOOLS.has(lower)) return false;
  return EXACT_SUBAGENT_TOOLS.has(lower) || SUBAGENT_TOOL_PATTERN.test(lower);
}

/** True when a tool message's title represents a subagent invocation across Claude, Codex, or ACP harnesses. */
export function isSubagentTool(title: string | undefined): boolean {
  const raw = (title ?? "").trim();
  if (!raw) return false;
  const colon = raw.indexOf(":");
  const toolName = (colon > 0 ? raw.slice(0, colon) : raw).trim();
  if (matchesSubagentName(toolName)) return true;
  if (colon > 0 && !NON_SUBAGENT_TOOLS.has(toolName.toLowerCase())) {
    const rest = raw.slice(colon + 1).trim();
    const subTool = rest.split(/[\s:]+/)[0] ?? "";
    if (STRICT_SUBAGENT_MCP_PATTERN.test(subTool)) return true;
  }
  return false;
}

function defaultToolLabel(toolName: string): string {
  const lower = toolName.trim().toLowerCase();
  if (lower === "agent" || lower === "spawn_agent") return "Agent";
  if (lower === "task") return "Task";
  if (lower.startsWith("delegate")) return "Delegate";
  if (lower.includes("subagent") || lower.includes("sub_agent") || lower.includes("sub-agent")) return "Subagent";
  return toolName.trim() || "Subagent";
}

function trimSnippet(raw: string, max = 160): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length <= max) return collapsed;
  return `${collapsed.slice(0, max - 1).trimEnd()}…`;
}

function firstMeaningfulLine(text: string): string {
  for (const rawLine of text.split(/\r?\n/)) {
    const cleaned = rawLine.replace(/^\s*(?:[#>*`-]+|\d+\.)\s*/, "").trim();
    if (cleaned) return trimSnippet(cleaned);
  }
  return "";
}

function parseSubagentHeading(title: string | undefined, text: string): { name: string; summary: string; detail: string } {
  const raw = (title ?? "").trim();
  const colon = raw.indexOf(":");
  const toolName = (colon > 0 ? raw.slice(0, colon) : raw).trim();
  const rest = colon > 0 ? raw.slice(colon + 1).trim() : "";
  const fallbackName = defaultToolLabel(toolName);
  const trimmedText = text.trim();

  let name = fallbackName;
  let titleSummary = "";

  if (rest) {
    const sepMatch = rest.match(/^(.+?)\s+(?:—|–|-)\s+([\s\S]+)$/);
    if (sepMatch && sepMatch[1]!.trim().length <= 44) {
      name = sepMatch[1]!.trim();
      titleSummary = trimSnippet(sepMatch[2]!);
    } else if (rest.length <= 42 && !/[.?!]/.test(rest)) {
      name = rest;
    } else {
      titleSummary = trimSnippet(rest);
    }
  }

  const summary = titleSummary || firstMeaningfulLine(trimmedText);
  const detail = trimmedText || (rest && rest !== name ? rest : "");
  return { name, summary, detail };
}

function resolveStatus(rawStatus: string | undefined, turnActive: boolean, interruptedAfter: boolean): SubagentStatus {
  const normalized = (rawStatus ?? "").trim().toLowerCase();
  if (normalized === "failed" || normalized === "error") return "error";
  if (normalized === "interrupted" || normalized === "cancelled" || normalized === "canceled") return "interrupted";
  if (normalized === "completed" || normalized === "done" || normalized === "success") return "done";
  if (turnActive) return "running";
  return interruptedAfter ? "interrupted" : "done";
}

/**
 * Extracts live and recent subagent invocations from a conversation transcript.
 * Running subagents are ordered first (most recent first), followed by completed/errored ones (most recent first).
 */
export function extractSubagents(
  messages: readonly ProjectChatMessage[],
  turnActive: boolean,
): LiveSubagent[] {
  const running: LiveSubagent[] = [];
  const finished: LiveSubagent[] = [];
  let sawInterruptedNotice = false;

  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (msg.role === "notice" && msg.status === "interrupted") {
      sawInterruptedNotice = true;
      continue;
    }
    if (msg.role !== "tool" || !isSubagentTool(msg.title)) continue;
    const status = resolveStatus(msg.status, turnActive, sawInterruptedNotice);
    const { name, summary, detail } = parseSubagentHeading(msg.title, msg.text);
    const item: LiveSubagent = { id: msg.id, name, summary, detail, status };
    if (status === "running") running.push(item);
    else finished.push(item);
  }

  return [...running, ...finished];
}

/** Whether two lists show the same subagents, in the same order. */
export function sameSubagents(a: readonly LiveSubagent[], b: readonly LiveSubagent[]): boolean {
  return a.length === b.length && a.every((item, index) => {
    const other = b[index]!;
    return item.id === other.id && item.name === other.name && item.summary === other.summary
      && item.detail === other.detail && item.status === other.status;
  });
}
