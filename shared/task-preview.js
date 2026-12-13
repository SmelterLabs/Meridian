/** Only this complete dependency message certifies readiness. Other messages may include manual checks. */
export const DRAFT_READY = "Ready to start";

/** The draft title, live worktree name and missing-title fallback all use the same short preview. */
export function taskPreview(prompt, fallback) {
  const firstLine = prompt.trim().split(/\r?\n/, 1)[0] || fallback;
  const line = firstLine.trim();
  return line.length > 72 ? `${line.slice(0, 71).trimEnd()}…` : line;
}

export function parseTaskStep(title) {
  const match = /^(.+?)\s+((\d+)([a-z]?)\/\d+):\s+(.+)$/i.exec(title.trim());
  if (!match) return null;
  return {
    name: match[1], label: match[2], number: Number(match[3]), letter: match[4].toLowerCase(),
    description: match[5],
  };
}
