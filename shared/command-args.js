/**
 * Command-line arguments typed into one field, for the start and stop commands
 * of a local model. Either a JSON array of strings, or a plain line where
 * whitespace separates arguments, single or double quotes group them and a
 * backslash before a double quote inside double quotes escapes it (the Windows
 * rule: backslashes elsewhere are kept, so paths need no escaping).
 * The result is passed to the program as it is: no shell ever reads it.
 */

/** Throws an Error with a sentence for the user when the text cannot be read. */
export function parseCommandArgs(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error('Arguments starting with "[" must be a JSON array of strings, or put the first one in quotes.');
    }
    if (!Array.isArray(parsed) || !parsed.every((arg) => typeof arg === "string")) {
      throw new Error("Arguments must be a JSON array of strings.");
    }
    return parsed;
  }
  const args = [];
  let current = "";
  let inToken = false;
  let quote = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote === null) {
      if (/\s/.test(ch)) {
        if (inToken) {
          args.push(current);
          current = "";
          inToken = false;
        }
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        inToken = true;
      } else {
        current += ch;
        inToken = true;
      }
    } else if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
    } else if (ch === "\\") {
      let slashes = 1;
      while (i + slashes < raw.length && raw[i + slashes] === "\\") slashes += 1;
      if (raw[i + slashes] === '"') {
        current += "\\".repeat(Math.floor(slashes / 2));
        if (slashes % 2 === 1) {
          current += '"';
          i += slashes;
        } else {
          i += slashes - 1;
        }
      } else {
        current += "\\".repeat(slashes);
        i += slashes - 1;
      }
    } else if (ch === '"') {
      quote = null;
    } else {
      current += ch;
    }
  }
  if (quote !== null) throw new Error("An argument has an opening quote and no closing one.");
  if (inToken) args.push(current);
  return args;
}

/** The arguments as one line that `parseCommandArgs` reads back to the same list. */
export function formatCommandArgs(args) {
  return args.map((arg) => {
    if (arg.length === 0) return '""';
    if (!/[\s"']/.test(arg) && !arg.startsWith("[")) return arg;
    const escaped = arg
      .replace(/(\\+)(")/g, (_, slashes) => slashes + slashes + '\\"')
      .replace(/(^|[^\\])"/g, '$1\\"')
      .replace(/(\\+)$/g, "$1$1");
    return `"${escaped}"`;
  }).join(" ");
}
