export type RecentSession = {
  id: string;
  mtime_ms: number;
  preview: string;
};

export type RecentSessionRow = RecentSession & {
  age: string;
};

export function formatSessionAge(mtimeMs: number, nowMs: number = Date.now()): string {
  const elapsedMs = Math.max(0, nowMs - mtimeMs);
  const minutes = Math.floor(elapsedMs / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/**
 * The Runtime sends the first 80 characters of a conversation's first message. Messages that start
 * with a harness wrapper (`<relay from="coordinator" session=... >`, `<local-command-caveat>`,
 * `<command-name>`) or a pasted file path showed as raw markup in the rail. Turn those into a short
 * readable label; ordinary text passes through unchanged.
 */
export function readableSessionPreview(preview: string): string {
  const text = preview.trim();
  if (text === "") return "";
  const relay = /^<relay\b[^>]*?\bfrom="([^"]*)"/i.exec(text);
  if (relay) {
    const inner = text.includes(">") ? text.slice(text.indexOf(">") + 1).replace(/<\/relay>.*$/is, "").trim() : "";
    const source = relay[1] || "another session";
    return inner ? `Relayed from ${source}: ${inner}` : `Relayed from ${source}`;
  }
  const tag = /^<([a-z][\w-]*)\b[^>]*>?/i.exec(text);
  if (tag) {
    const rest = text.slice(tag[0].length).replace(/<\/?[a-z][\w-]*\b[^>]*>?/gi, " ").replace(/\s+/g, " ").trim();
    if (tag[1].toLowerCase() === "local-command-caveat") return "Local command";
    const name = tag[1].replace(/[-_]+/g, " ");
    const label = name.charAt(0).toUpperCase() + name.slice(1);
    return rest && !/^</.test(rest) ? `${label}: ${rest}` : label;
  }
  const attached = /^@"([^"]*)"?\s*(.*)$/s.exec(text);
  if (attached) {
    const file = attached[1].split(/[\\/]/).filter(Boolean).pop() ?? "";
    const rest = attached[2].trim();
    const label = file && attached[1].endsWith(file) && text.indexOf('"', 2) > 0 ? `Attached ${file}` : "Attached file";
    return rest ? `${label}: ${rest}` : label;
  }
  return text;
}

export function recentSessionRows(
  sessions: RecentSession[],
  liveSessionIds: Iterable<string>,
  nowMs: number = Date.now(),
): RecentSessionRow[] {
  const live = new Set(liveSessionIds);
  return sessions
    .filter((session) => !live.has(session.id))
    .slice(0, 5)
    .map((session) => ({
      ...session,
      preview: readableSessionPreview(session.preview),
      age: formatSessionAge(session.mtime_ms, nowMs),
    }));
}
