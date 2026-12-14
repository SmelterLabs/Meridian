import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ProjectChatMessage } from "../../../../shared/contracts/project-chat.js";

/** Maximum UTF-8 size of the evidence appended to one request. */
export const PROJECT_CONTEXT_MAX_BYTES = 4096;

/** Read from the project's own folder, when they are there, before a task does anything else. */
export const BRIEFING_FILES = ["AGENTS.md", "CLAUDE.md", "TECHNICAL-GUIDE.md", "current-work.md", ".claude/current-work.md"];
/** Full paths of the named documents that exist in a project's own folder. */
export function existingGuides(root: string, names: readonly string[] = BRIEFING_FILES): string[] {
  return names.filter((name) => existsSync(join(root, name))).map((name) => join(root, name));
}

/** One line of whitespace-collapsed text, cut to `maxChars` with an ellipsis. */
export function compactExcerpt(text: string, maxChars: number): string {
  const collapsed = text.trim().replace(/\s+/g, " ");
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

/** The messages worth handing to a session that has not seen a conversation: what was said, without
 *  tool rows, model-switch dividers, reviewer exchanges or empty messages. */
export function handoffMessages<T extends ProjectChatMessage>(messages: readonly T[]): T[] {
  return messages.filter(
    (msg) => !(msg.role === "tool" || (msg.role === "notice" && (msg.status === "model" || msg.status?.startsWith("reviewer-"))) || !msg.text.trim()),
  );
}

/** Who said a handed-over message. */
export function speakerLabel(role: ProjectChatMessage["role"]): string {
  return role === "user" ? "User" : role === "assistant" ? "Assistant" : "Note";
}

/** The newest entries that fit a budget, oldest first. `format` renders one message and `measure` sizes it
 *  (characters by default). The newest entry is always kept, so a caller with a hard limit clamps the result. */
export function recentWithinBudget<T extends ProjectChatMessage>(
  messages: readonly T[],
  budget: number,
  format: (message: T) => string,
  measure: (entry: string) => number = (entry) => entry.length,
): string[] {
  const lines: string[] = [];
  let total = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const entry = format(messages[i]!);
    const size = measure(entry);
    if (total + size > budget && lines.length > 0) break;
    lines.push(entry);
    total += size;
  }
  return lines.reverse();
}

/** Cuts text to at most `maxBytes` of UTF-8 without splitting a character, ending a cut text with an ellipsis. */
export function clampUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  const ellipsis = "…";
  const room = maxBytes - Buffer.byteLength(ellipsis);
  if (room <= 0) return "";
  let bytes = 0;
  let out = "";
  for (const char of text) {
    const size = Buffer.byteLength(char);
    if (bytes + size > room) break;
    out += char;
    bytes += size;
  }
  return out.trimEnd() + ellipsis;
}

/** A quick task's opening message: the person's request first, then the brief it inherits. */
export function withProjectContext(prompt: string, context: string | undefined): string {
  return context ? `${prompt}\n\n${context}` : prompt;
}
