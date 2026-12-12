/** The draft title, live worktree name and missing-title fallback all use the same short preview. */
export function taskPreview(prompt, fallback) {
  const firstLine = prompt.trim().split(/\r?\n/, 1)[0] || fallback;
  const line = firstLine.trim();
  return line.length > 72 ? `${line.slice(0, 71).trimEnd()}…` : line;
}
