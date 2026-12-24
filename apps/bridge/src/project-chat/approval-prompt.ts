/**
 * What an approval card shows. A person answers for exactly what is on it, so it carries the request as the
 * tool sent it, field by field, and says by name whatever it had to leave out.
 */
import { isDeepStrictEqual } from "node:util";
import type { ProjectChatPermissionDetail } from "../../../../shared/contracts/project-chat.js";

type Fields = Record<string, unknown>;
export interface ApprovalPrompt { title: string; details: ProjectChatPermissionDetail[] }

/** As long as the longest single argument Linux accepts (Windows accepts a quarter of it), so a command is
 *  shown whole. The limits only keep one request from outgrowing the chat's stream. */
const MAX_COMMAND = 128 * 1024;
const MAX_FIELD = 32 * 1024;
const MAX_FIELDS = 40;

/** Characters that change how the text around them reads without being seen: controls, zero-width characters
 *  and the marks that reverse the writing direction. Shown by number, so a command cannot look like another. */
const UNSEEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

function depthOf(json: string): number {
  let depth = 0;
  let most = 0;
  for (const char of json) {
    if (char === "{" || char === "[") most = Math.max(most, ++depth);
    else if (char === "}" || char === "]") depth--;
  }
  return most;
}

function readable(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    const flat = JSON.stringify(value) ?? String(value);
    // Indented only when that stays small: the indent of deep nesting grows with its square.
    return flat.length <= MAX_FIELD && depthOf(flat) <= 12 ? JSON.stringify(value, null, 2) : flat;
  } catch {
    return "This part of the request is nested too deeply to show.";
  }
}

export function permissionDetail(label: string, value: unknown, limit = MAX_COMMAND): ProjectChatPermissionDetail {
  const text = readable(value).replace(/\r\n/g, "\n");
  const omitted = text.length - limit;
  const shown = (omitted > 0 ? text.slice(0, limit) : text)
    .replace(UNSEEN, (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`);
  return omitted > 0 ? { label, text: shown, omitted } : { label, text: shown };
}

const LABELS: Record<string, string> = {
  command: "Command", CommandLine: "Command", url: "Address", file_path: "File", filePath: "File", filepath: "File", path: "Path", cwd: "Folder",
  old_string: "Replaces", new_string: "With", content: "Content", diff: "Change", prompt: "Prompt", description: "The tool's description",
};
/** Read first: what decides the answer. */
const FIRST = ["command", "CommandLine", "url", "file_path", "filePath", "filepath", "path"];

const empty = (value: unknown) => value === undefined || value === null || value === "";

/** One entry for each field of a tool's input. */
export function inputDetails(input: Fields): ProjectChatPermissionDetail[] {
  const names = Object.keys(input).filter((name) => !empty(input[name]));
  const ordered = [...FIRST.filter((name) => names.includes(name)), ...names.filter((name) => !FIRST.includes(name))];
  const label = (name: string) => (Object.hasOwn(LABELS, name) ? LABELS[name]! : name.slice(0, 200));
  const details = ordered.slice(0, MAX_FIELDS).map((name) =>
    permissionDetail(label(name), input[name], /^command(?:line)?$/i.test(name) ? MAX_COMMAND : MAX_FIELD));
  const rest = ordered.slice(MAX_FIELDS);
  if (rest.length) details.push(permissionDetail(`Not shown: ${rest.length} more fields of this request`, rest.join("\n"), MAX_FIELD));
  return details;
}

/** The card for a tool that sends its name and its input. */
export function toolApproval(toolName: string, input: Fields): ApprovalPrompt {
  const details = inputDetails(input);
  return {
    title: `Asks to use ${toolName}`,
    details: details.length ? details : [permissionDetail("Request", "The tool sent no details of what it will do.")],
  };
}

/** What a request is for, when its title is only a path or a command. */
const VERBS: Record<string, string> = {
  edit: "Asks to change a file", delete: "Asks to delete a file", move: "Asks to move a file", execute: "Asks to run", fetch: "Asks to open an address",
};

/** One file of a request's `locations`, when it says nothing but where that file is. */
function placeOf(value: unknown): string | null {
  const place = value as Fields | null;
  if (typeof place !== "object" || place === null || typeof place.path !== "string") return null;
  return Object.keys(place).every((name) => name === "path" || (name === "line" && typeof place.line === "number")) ? place.path : null;
}

/** The files and the one change a request names, as text. What does not have the plain shape stays as it was sent. */
function filesAndChange(toolCall: Fields, given: ReadonlySet<unknown>): Array<[label: string, value: unknown]> {
  const { locations, content } = toolCall;
  const places = Array.isArray(locations) ? locations.map(placeOf) : [];
  const files = places.length && places.every((path) => path !== null) ? [...new Set(places)] : null;
  const out: Array<[string, unknown]> = [];
  if (files) { if (!files.every((path) => given.has(path))) out.push([files.length > 1 ? "Files" : "File", files.join("\n")]); }
  else out.push(["Files", locations]);

  const change = Array.isArray(content) && content.length === 1 ? content[0] as Fields | null : null;
  const plain = change?.type === "diff" && typeof change.path === "string" && typeof change.newText === "string"
    && (empty(change.oldText) || typeof change.oldText === "string")
    && Object.keys(change).every((name) => ["type", "path", "newText", "oldText", "_meta"].includes(name));
  if (!plain) return [...out, ["What it shows", content]];
  if (!given.has(change.path) && !files?.includes(change.path as string)) out.push(["Changes the file", change.path]);
  if (!given.has(change.oldText)) out.push(["Replaces", change.oldText]);
  // An empty text is a file being emptied, which the person has to be told.
  if (!given.has(change.newText)) out.push(["With", change.newText === "" ? "(nothing: the file is emptied)" : change.newText]);
  return out;
}

/** The card for an Agent Client Protocol request: its title, its input, and the files and changes it names. */
export function acpApproval(toolCall: Fields): ApprovalPrompt {
  const title = typeof toolCall.title === "string" && toolCall.title.trim() ? toolCall.title.trim() : "Permission requested";
  const details: ProjectChatPermissionDetail[] = [];
  // A title is one line of the card. A longer one is shown whole below it.
  const short = title.length <= 200 && !title.includes("\n");
  let whole = false;
  const known = new Set(["title", "toolCallId", "kind", "status", "sessionUpdate", "_meta", "locations", "content"]);
  // What the input says already is not said again by the fields around it.
  const given = new Set<unknown>();
  for (const name of ["rawInput", "args"]) {
    const value = toolCall[name];
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    known.add(name);
    // A CLI can send the same input under both names, and it is shown once.
    if (name === "args" && isDeepStrictEqual(value, toolCall.rawInput)) continue;
    const said = inputDetails(value as Fields);
    details.push(...said);
    whole ||= said.some(({ text }) => text === permissionDetail("", title).text);
    // Only what was shown whole counts as said.
    for (const text of Object.values(value)) if (typeof text === "string" && text.length <= MAX_FIELD) given.add(text);
  }
  if (!short && !whole) details.unshift(permissionDetail("Request", title));
  for (const [label, value] of filesAndChange(toolCall, given)) {
    if (!empty(value) && !(Array.isArray(value) && value.length === 0)) details.push(permissionDetail(label, value, MAX_FIELD));
  }
  const rest = Object.fromEntries(Object.entries(toolCall).filter(([name, value]) =>
    !known.has(name) && !empty(value) && !(Array.isArray(value) && value.length === 0)));
  for (const detail of inputDetails(rest)) details.push({ ...detail, label: detail.label === "name" ? "Tool" : detail.label });
  if (!details.length) details.push(permissionDetail("Request", "The tool sent only the title above."));
  const shown = short ? title.replace(UNSEEN, "") : `${title.split("\n")[0]!.slice(0, 160)}…`;
  const verb = typeof toolCall.kind === "string" && Object.hasOwn(VERBS, toolCall.kind) ? VERBS[toolCall.kind]! : "";
  return { title: verb ? `${verb}: ${shown}` : shown, details };
}
