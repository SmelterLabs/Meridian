/**
 * Which package scripts a piece of a commit check runs: `pnpm gate`, `npm run x`, `yarn x`, `bun run x`,
 * npm's short forms, `run-s a b`, `node --run x`, and the workspace forms (`-C dir`, `--filter x`).
 *
 * This decides what a task may change without a person looking first, so it never narrows by guessing.
 * Every mention of a package manager is either read as a whole command or counts as unreadable, and an
 * unreadable one stands for every script of the package it would run in (every package, when the folder
 * cannot be told either). A name built when the check runs, a pattern, an option this file does not know
 * and a runner it does not know are all unreadable.
 */
import { posix } from "node:path";

export interface ScriptRun {
  /** Package folders from the copy's top ("" is the top). Null when it cannot be told: every package. */
  dirs: string[] | null;
  /** Script names. Null when they cannot be told: every script of those packages. */
  names: string[] | null;
  /** The command as it is written, for the notice. */
  said: string;
}

export interface CommandsRead {
  runs: ScriptRun[];
  /** How lint-staged or husky is run, when it is: their settings then count as part of the check. */
  lintStaged: string | null;
  husky: string | null;
  /** Settings files named on a lint-staged command line. */
  configs: string[];
  /** A package was picked by its name, so a changed package name changes what runs. */
  byName: boolean;
  /** The text changes folder, so what it runs and names has no known folder. */
  moved: boolean;
}

/** The copy's packages: the folders that have a `package.json`, and each one's name. */
export interface Packages {
  dirs: ReadonlySet<string>;
  name(dir: string): string | undefined;
}

const MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const NAME_LISTS = new Set(["run-s", "run-p", "npm-run-all", "npm-run-all2"]);
/** Runners whose own settings decide what runs: not read, so every script of every package counts. */
const UNREAD = new Set(["turbo", "nx", "lerna", "wireit", "wsrun", "nps", "rushx"]);
const RUNNERS = /(?<![\w.-])(npm|pnpm|yarn|bun|run-s|run-p|npm-run-all2?|lint-staged|husky(?:-run)?|turbo|nx|lerna|wireit|wsrun|nps|rushx|node)(?:@[\w.^~-]+)?(?:\.(?:cmd|exe|ps1|[cm]?js))?(?![\w-]|\.(?:lockb?|json|ya?ml|toml|txt|md|log)(?![\w.-]))/gi;
/** A word that is not a plain name: a variable, a pattern, a list, anything put together when the check runs. */
const DYNAMIC = /[^\w@.:/+-]/;
/** A plain option or package specifier passed to an install command (no braces, commas, brackets, `$`, quotes, whitespace or escapes). */
const PLAIN_INSTALL_ARG = /^(?:--?[\w.-]+(?:=[\w@.:/^~+-]+)?|[\w@./^~+-][\w@.:/^~+-]*[\w@./^~+-]|[\w@./^~+-])$/;
const MOVES = /(?<![\w-])(?:cd|pushd|chdir|cwd|Set-Location|Push-Location)(?![\w-])/i;
const QUOTE = /["'`]/;
const BREAK = /[\n\r;&|()<>]/;

/** Scripts the managers run by themselves around an install, a publish or a version. */
const LIFECYCLE = [
  "preinstall", "install", "postinstall", "prepublish", "preprepare", "prepare", "postprepare", "prepublishOnly", "prepack", "postpack",
  "publish", "postpublish", "preversion", "version", "postversion", "dependencies", "pnpm:devPreinstall",
];
const INSTALLS = new Set([
  "install", "i", "add", "ci", "clean-install", "install-clean", "it", "cit", "install-test", "install-ci-test", "update", "up", "upgrade", "remove", "rm",
  "uninstall", "un", "link", "ln", "unlink", "rebuild", "rb", "import", "dedupe", "prune", "fetch", "publish", "pack", "version", "deploy", "patch-commit", "pm",
]);
const WITH_TEST = new Set(["it", "cit", "install-test", "install-ci-test"]);

const FOLDER_OPTIONS = new Set(["-C", "--dir", "--prefix", "--cwd"]);
const PICK_OPTIONS = new Set(["--filter", "-F", "--filter-prod", "--workspace"]);
const EVERY_OPTIONS = new Set(["-r", "--recursive", "--workspaces", "-ws", "--workspace-root"]);
const VALUE_OPTIONS = new Set([
  "--reporter", "--loglevel", "--workspace-concurrency", "--resume-from", "--test-pattern", "--changed-files-ignore-pattern", "--userconfig", "--registry",
  "--script-shell", "--cache", "--store-dir", "--node-options", "--env-file",
]);
const PLAIN_OPTIONS = new Set([
  "--if-present", "--silent", "-s", "--stream", "--parallel", "--no-bail", "--bail", "--aggregate-output", "--sequential", "--color", "--no-color", "--bun",
  "--quiet", "-q", "--verbose", "--offline", "--prefer-offline", "--frozen-lockfile", "--no-frozen-lockfile", "--ignore-scripts", "--include-workspace-root",
  "--report-summary", "--no-sort", "--reverse", "--use-stderr", "--production", "--prod", "--dev", "--force", "--yes", "-y", "--immutable", "--non-interactive",
  "--no-progress", "--ci", "--no-audit", "--no-fund",
]);

interface Invocation { runner: string; words: string[]; unreadable?: boolean }

/** Asking where a program is (`command -v pnpm`) runs nothing. */
const ASKED_WHERE = /(?:command\s+-[vV]|which|type|hash|where(?:\.exe)?)\s+["']?$/;

/** The words of a list of plain strings, as a program hands a command its arguments. "$" stands for anything
 *  that is not a plain string. `consumed` is the length read from `rest` when every word was plain and no
 *  stepped-over object field named another runner. */
function listWords(rest: string): { words: string[]; consumed: number; closed: boolean; canSkip: boolean } {
  const words: string[] = [];
  let left = rest;
  let inArray = false;
  let canSkip = true;
  for (let guard = 0; guard < 200; guard++) {
    left = left.replace(/^\s+/, "");
    if (!inArray) {
      const key = /^(?:[\w$]+|"[\w$]+"|'[\w$]+')\s*[:=]\s*/.exec(left);
      if (key) {
        const value = left.slice(key[0].length);
        if (/^["']?arg/i.test(key[0]) && value.startsWith("[")) {
          left = value.slice(1);
          inArray = true;
          continue;
        }
        // Another field of the same object: stepped over, while looking for the arguments.
        const other = /^(?:(["'`])(?:\\.|(?!\1)[^\\\n])*\1|[\w.$-]+|\[[^[\]]*\])\s*,/.exec(value);
        if (!other) return { words: [...words, "$"], consumed: 0, closed: false, canSkip: false };
        if (other[0].search(RUNNERS) >= 0) canSkip = false;
        left = value.slice(other[0].length);
        continue;
      }
      if (left.startsWith("[") && !words.length) {
        left = left.slice(1);
        inArray = true;
        continue;
      }
    }
    if (inArray && left.startsWith("]")) {
      return /^\]\s*[.+]/.test(left)
        ? { words: [...words, "$"], consumed: 0, closed: false, canSkip: false }
        : { words, consumed: rest.length - left.length + 1, closed: true, canSkip };
    }
    const literal = /^(["'`])((?:\\.|(?!\1)[^\\])*)\1/s.exec(left);
    if (!literal) return { words: [...words, "$"], consumed: 0, closed: false, canSkip: false };
    words.push(literal[2]!);
    left = left.slice(literal[0].length).replace(/^\s+/, "");
    if (left.startsWith(",")) {
      left = left.slice(1);
      continue;
    }
    if (inArray && left.startsWith("]")) continue;
    return !left || /^[)\]};]/.test(left)
      ? { words, consumed: rest.length - left.length, closed: true, canSkip }
      : { words: [...words, "$"], consumed: 0, closed: false, canSkip: false };
  }
  return { words: [...words, "$"], consumed: 0, closed: false, canSkip: false };
}

/** Whether a parsed package-manager command is an install/package-management subcommand whose positional
 *  arguments are package specifiers rather than commands it executes. */
function isInstallCommand(pm: string, words: string[]): boolean {
  let at = 0;
  for (let guard = 0; guard < 8 && at < words.length; guard++) {
    while (at < words.length) {
      const word = words[at]!;
      if (!word.startsWith("-") || word === "-") break;
      const split = word.indexOf("=");
      const option = split > 0 ? word.slice(0, split) : word;
      let took = 0;
      if (word === "--") took = 1;
      else if (FOLDER_OPTIONS.has(option) || PICK_OPTIONS.has(option) || (option === "-w" && pm === "npm") || VALUE_OPTIONS.has(option)) took = split > 0 ? 1 : 2;
      else if (EVERY_OPTIONS.has(option) || (option === "-w" && pm === "pnpm") || PLAIN_OPTIONS.has(option)) took = 1;
      if (!took) return false;
      at += took;
    }
    const word = words[at++];
    if (!word || DYNAMIC.test(word)) return false;
    if (pm === "yarn" && word === "workspace") { at++; continue; }
    if (pm === "pnpm" && (word === "recursive" || word === "multi" || word === "m")) continue;
    return INSTALLS.has(word);
  }
  return false;
}

/** The quote still open at `start` on the same line, and whether an enclosing backtick is open before `start`. */
function openQuoteAt(text: string, start: number, program: boolean): { open: string; inBacktick: boolean } {
  const prefix = text.slice(text.lastIndexOf("\n", start - 1) + 1, start);
  let open = "";
  let openIndex = -1;
  for (let at = 0; at < prefix.length; at++) {
    const char = prefix[at]!;
    if (char === "\\") at++;
    else if (open) { if (char === open) { open = ""; openIndex = -1; } }
    else if (QUOTE.test(char)) { open = char; openIndex = at; }
  }
  const inner = program && open ? prefix.slice(openIndex + 1) : prefix;
  let inBacktick = false;
  if (program && open === "`") {
    for (let at = 0; at < inner.length; at++) {
      if (inner[at] === "\\") {
        if (inner[at + 1] === "`") inBacktick = !inBacktick;
        at++;
      }
    }
  } else {
    for (let at = 0; at < inner.length; at++) {
      if (inner[at] === "\\") at++;
      else if (inner[at] === "`") inBacktick = !inBacktick;
    }
  }
  return { open, inBacktick };
}

/** How far into `line` (up to `span`) consecutive plain install options and package specifiers run. Stops at
 *  the first word that is not a plain option or package name (braces, commas, escaped newlines, variables,
 *  continuations, or anything past a closing quote), so normal scanning resumes from there. */
function installArgEnd(line: string, span: number, open: string, program: boolean): number {
  let limit = span;
  if (!program && open) {
    for (let at = 0; at < limit; at++) {
      if (line[at] === "\\") at++;
      else if (line[at] === open) { limit = at; break; }
    }
  }
  let pos = 0;
  let safeEnd = 0;
  while (pos < limit) {
    while (pos < limit && /[ \t]/.test(line[pos]!)) pos++;
    if (pos >= limit) break;
    const start = pos;
    while (pos < limit && !/\s/.test(line[pos]!)) pos++;
    const raw = line.slice(start, pos);
    const unquoted = !open && raw.length >= 2 && (raw[0] === "'" || raw[0] === '"') && raw.at(-1) === raw[0]
      ? raw.slice(1, -1)
      : raw;
    if (!PLAIN_INSTALL_ARG.test(unquoted)) break;
    safeEnd = pos;
  }
  return safeEnd;
}

/** Every place the text names a runner, with the words that follow it there. `program` is text in a
 *  programming language, where a command is a string or a list of strings; otherwise it is read as a shell does. */
function invocations(source: string, program: boolean): Invocation[] {
  const text = source.replace(/\\\r?\n/g, " ");
  const found: Invocation[] = [];
  let skipUntil = 0;
  for (const match of text.matchAll(RUNNERS)) {
    const runner = match[1]!.toLowerCase();
    const start = match.index;
    if (start < skipUntil) continue;
    const end = start + match[0].length;
    const before = text[start - 1] ?? "\n";
    const after = text[end] ?? "\n";
    // A folder of that name, not the program.
    if (after === "/" || after === "\\") continue;
    if (after === ":" && MANAGERS.has(runner)) {
      // `npm:name`, as concurrently takes it.
      found.push({ runner, words: ["run", /^[^\s"'`,;&|)\]]*/.exec(text.slice(end + 1))![0] || "*"] });
      continue;
    }
    if (!/[\s"'`;&|()<>=/\\]/.test(before)) {
      found.push({ runner, words: [], unreadable: true });
      continue;
    }
    const rest = text.slice(end);
    if (QUOTE.test(after)) {
      const list = /^.[ \t]*,/.exec(rest);
      if (list) {
        const parsed = listWords(rest.slice(list[0].length));
        found.push({ runner, words: parsed.words });
        if (
          MANAGERS.has(runner)
          && parsed.closed
          && parsed.canSkip
          && isInstallCommand(runner, parsed.words)
          && parsed.words.every((word) => PLAIN_INSTALL_ARG.test(word))
        ) {
          skipUntil = Math.max(skipUntil, end + list[0].length + parsed.consumed);
        }
        continue;
      }
      if (program) {
        // The name by itself, as a string. A file of that name is not the command. Compared with something, or
        // the last of a list written out in full, it runs nothing; anywhere else it is kept for later use, and
        // what it is then run with cannot be read here.
        if (/\.[cm]?js$/i.test(match[0])) continue;
        const compared = /[=!]==?\s*.$/.test(text.slice(Math.max(0, start - 8), start)) || /^.\s*[=!]==?/.test(rest);
        const closed = /^.\s*\](?!\s*[.+])/.test(rest);
        if (!compared && !closed) found.push({ runner, words: [], unreadable: true });
        continue;
      }
    } else if (!/\s/.test(after) && !BREAK.test(after)) {
      found.push({ runner, words: [], unreadable: true });
      continue;
    }
    let line = rest;
    let joined = false;
    const { open, inBacktick } = openQuoteAt(text, start, program);
    if (program && open) {
      // The string this stands in: its end is the end of the command.
      let close = 0;
      while (close < rest.length && rest[close] !== open && !(open !== "`" && rest[close] === "\n")) close += rest[close] === "\\" ? 2 : 1;
      line = rest.slice(0, close);
      joined = !/^.?[ \t]*(?:[,)\]};]|\r?\n|$)/.test(rest.slice(close));
    }
    const cut = line.search(/[\n\r;&|()<>`]/);
    const backtickCut = cut >= 0 && line[cut] === "`";
    const escapedBacktick = backtickCut && cut > 0 && line[cut - 1] === "\\";
    const closingBacktick = backtickCut && inBacktick && (program && open === "`" ? true : !escapedBacktick);
    const span = cut < 0 ? line.length : closingBacktick && program && open === "`" && escapedBacktick ? cut - 1 : cut;
    const words = line.slice(0, span).replace(/["'`]/g, "").split(/\s+/).filter(Boolean);
    // A name used as a variable in a program is not a command.
    if (program && !open && words[0] && /^[=+*/%<>!?:,.^]/.test(words[0])) continue;
    if (backtickCut && !closingBacktick) {
      if (words.length && cut > 0 && !/\s/.test(line[cut - 1]!)) words[words.length - 1] += "$";
      else words.push("$");
    }
    if (cut < 0 && joined) words.push("$");
    if (MANAGERS.has(runner) && (!words.length || MANAGERS.has(words[0]!.toLowerCase()))) {
      // A manager named with nothing to run: asked about, or kept in a variable and run from there.
      if (!ASKED_WHERE.test(text.slice(Math.max(0, start - 24), start))) found.push({ runner, words, unreadable: true });
      continue;
    }
    found.push({ runner, words });
    if (MANAGERS.has(runner) && (!program || open) && isInstallCommand(runner, words)) {
      skipUntil = Math.max(skipUntil, end + installArgEnd(line, span, open, program));
    }
  }
  return found;
}

/** Reads the package scripts `source` runs. `cwd` is the folder its commands run in, from the copy's top,
 *  or null when that is not known. */
export function commandsIn(source: string, program: boolean, cwd: string | null, packages: Packages): CommandsRead {
  const moved = MOVES.test(source);
  const here = moved ? null : cwd;
  const read: CommandsRead = { runs: [], lintStaged: null, husky: null, configs: [], byName: false, moved };

  /** The package a folder belongs to: the nearest one at or above it. */
  const packageAt = (dir: string): string | null => {
    for (let at = dir; ; at = at.includes("/") ? at.slice(0, at.lastIndexOf("/")) : "") {
      if (packages.dirs.has(at)) return at;
      if (!at) return null;
    }
  };
  const home = (): string[] | null => {
    if (here === null) return null;
    const own = packageAt(here);
    return own === null ? [] : [own];
  };
  const folder = (value: string | undefined): string[] | null => {
    if (here === null || !value || DYNAMIC.test(value.replaceAll("\\", "/")) || /^(?:\/|[A-Za-z]:)/.test(value)) return null;
    const at = posix.normalize(posix.join(here, value.replaceAll("\\", "/"))).replace(/\/$/, "");
    if (at.startsWith("..")) return null;
    const own = packageAt(at === "." ? "" : at);
    return own === null ? null : [own];
  };
  const pick = (value: string | undefined): string[] | null => {
    if (!value || DYNAMIC.test(value)) return null;
    const named = [...packages.dirs].filter((dir) => packages.name(dir) === value);
    if (named.length) {
      read.byName = true;
      return named;
    }
    // Not a name, so a folder: read from where the command runs, like any other path, and standing for every
    // package in it. Where the command runs is not known, neither is the folder.
    if (here === null || /^(?:\/|[A-Za-z]:)/.test(value)) return null;
    const at = posix.normalize(posix.join(here, value)).replace(/\/$/, "");
    if (at.startsWith("..")) return null;
    const inside = [...packages.dirs].filter((dir) => at === "." || dir === at || dir.startsWith(`${at}/`));
    return inside.length ? inside : null;
  };

  const manager = (pm: string, words: string[]): void => {
    // undefined: where the command stands. null: every package.
    let dirs: string[] | null | undefined;
    let at = 0;
    const said = () => [pm, ...words.slice(0, at)].join(" ").slice(0, 120);
    const where = () => (dirs === undefined ? home() : dirs);
    const add = (more: string[] | null) => { dirs = dirs === null || more === null ? null : [...new Set([...(dirs ?? []), ...more])]; };
    /** Takes the option at `index` when it says where the command runs. Returns how many words it took. */
    const place = (index: number): number => {
      const word = words[index]!;
      const split = word.indexOf("=");
      const option = split > 0 ? word.slice(0, split) : word;
      const value = split > 0 ? word.slice(split + 1) : words[index + 1];
      if (FOLDER_OPTIONS.has(option)) dirs = dirs === null ? null : folder(value);
      else if (PICK_OPTIONS.has(option) || (option === "-w" && pm === "npm")) add(pick(value));
      else if (EVERY_OPTIONS.has(option) || (option === "-w" && pm === "pnpm")) return (dirs = null, 1);
      else return 0;
      return split > 0 ? 1 : 2;
    };
    const run = (names: string[] | null, everywhere = false) => {
      const shown = said();
      // npm takes its own options wherever they stand, up to a `--`.
      if (pm === "npm") for (let index = at; index < words.length && words[index] !== "--"; index++) index += Math.max(place(index) - 1, 0);
      read.runs.push({ dirs: everywhere ? null : where(), names, said: shown });
    };
    const options = (): boolean => {
      while (at < words.length) {
        const word = words[at]!;
        if (!word.startsWith("-") || word === "-") return true;
        const took = word === "--" ? 1 : place(at) || (VALUE_OPTIONS.has(word) ? 2 : PLAIN_OPTIONS.has(word) || VALUE_OPTIONS.has(word.split("=")[0]!) ? 1 : 0);
        if (!took) return false;
        at += took;
      }
      return true;
    };
    // Asked for its version or its help, it runs nothing.
    if (words.some((word, index) => /^(?:--version|-v|--help|-h)$/.test(word) && !words.slice(0, index).some((earlier) => !earlier.startsWith("-")))) return;
    for (let guard = 0; guard < 8; guard++) {
      if (!options()) { at++; return void run(null); }
      const word = words[at++];
      if (word === undefined) return void run(null);
      if (DYNAMIC.test(word)) return void run(null);
      if (pm === "yarn" && word === "workspace") { add(pick(words[at++])); continue; }
      if (pm === "yarn" && word === "workspaces") { dirs = null; return void run(null); }
      if (pm === "pnpm" && (word === "recursive" || word === "multi" || word === "m")) { dirs = null; continue; }
      const short = pm === "npm" && word.length >= 2 && "run-script".startsWith(word);
      if (short || word === "run" || word === "run-script" || (pm === "npm" && (word === "rum" || word === "urn"))) {
        if (!options()) { at++; return void run(null); }
        const name = words[at++];
        if (name !== undefined) run(DYNAMIC.test(name) ? null : [name]);
        return;
      }
      const whole = (full: string, least: number) => (pm === "npm" ? word.length >= least && full.startsWith(word) : word === full);
      if (word === "t" || word === "tst" || whole("test", 1)) return void run(["test"]);
      if (whole("restart", 3)) return void run(["restart", "stop", "start"]);
      if (whole("start", 3)) return void run(["start"]);
      if (whole("stop", 3)) return void run(["stop"]);
      // npm runs a script only by the forms above, and by itself around an install. The others take any word as a script.
      if (pm !== "npm") run([word]);
      if (pm === "npm" || INSTALLS.has(word)) run(WITH_TEST.has(word) ? [...LIFECYCLE, "test"] : LIFECYCLE, true);
      return;
    }
    run(null);
  };

  for (const { runner, words, unreadable } of invocations(source, program)) {
    const said = [runner, ...words].join(" ").slice(0, 120);
    if (runner === "lint-staged") {
      read.lintStaged ??= said;
      words.forEach((word, at) => {
        const config = /^(?:-c|--config)(?:=(.+))?$/.exec(word);
        const value = config ? config[1] ?? words[at + 1] : undefined;
        if (value && !DYNAMIC.test(value)) read.configs.push(value);
      });
    } else if (runner.startsWith("husky")) {
      read.husky ??= said;
    } else if (runner === "node") {
      // Node runs a package script with `--run`.
      const at = words.findIndex((word) => word === "--run" || word.startsWith("--run="));
      if (at < 0) continue;
      const name = words[at]!.includes("=") ? words[at]!.slice(6) : words[at + 1];
      read.runs.push({ dirs: home(), names: !name || DYNAMIC.test(name) ? null : [name], said });
    } else if (UNREAD.has(runner)) {
      read.runs.push({ dirs: null, names: null, said });
    } else if (unreadable) {
      read.runs.push({ dirs: home(), names: null, said: runner });
      // `yarn` by itself installs.
      if (runner === "yarn") read.runs.push({ dirs: null, names: LIFECYCLE, said: runner });
    } else if (NAME_LISTS.has(runner)) {
      const names = words.filter((word) => !word.startsWith("-"));
      if (names.length) read.runs.push({ dirs: home(), names: names.some((name) => DYNAMIC.test(name)) ? null : names, said });
    } else {
      manager(runner, words);
    }
  }
  return read;
}
