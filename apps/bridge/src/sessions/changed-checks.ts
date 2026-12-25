/**
 * The project's own commit and push checks (its Git hooks), when a task has changed them.
 *
 * Meridian commits a task's work with the person's rights, and Git then runs the hooks as they stand in the
 * task's copy. A tool that has to ask before every command could write its command into a hook instead. So
 * when a task changed a check, the commit waits for the person.
 *
 * A check is every file in the folder Git takes its hooks from, every script those files name, and the ones
 * those name in turn. Of a `package.json`, only the scripts a check runs belong to it (`check-commands.ts`
 * reads which), with their pre and post scripts and what those run; where that cannot be read, every script
 * of that package does. What a test runner finds by itself is not followed: a check that runs the project's
 * tests also runs the tests a task wrote, as it does for anybody who commits.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, posix, relative, resolve } from "node:path";
import { commandsIn, type Packages } from "./check-commands.js";
import type { GitRunner } from "./git-runner.js";

export interface ChangedChecks {
  /** The changed files, relative to the copy. */
  files: string[];
  /** One line for each of `files`, in the same order: the check that leads to it, step by step. */
  lines: string[];
  /** Stands for exactly these files as they are now. Allowing them allows nothing else. */
  stamp: string;
}

const SCRIPT = /\.(?:sh|bash|zsh|ps1|psm1|bat|cmd|[cm]?[jt]s|py|rb|pl|php|lua)$/i;
/** Settings files of hook runners, which a hook need not name. */
const RUNNER_FILES = [
  ".pre-commit-config.yaml", "lefthook.yml", "lefthook.yaml", ".lefthook.yml", ".lefthook.yaml", ".lintstagedrc", ".lintstagedrc.json", ".lintstagedrc.yaml",
  ".lintstagedrc.yml", ".lintstagedrc.js", ".lintstagedrc.mjs", ".lintstagedrc.cjs", "lint-staged.config.js", "lint-staged.config.mjs", "lint-staged.config.cjs",
];
/** Where husky kept its hooks before it had a folder of them. */
const HUSKY_FILES = [".huskyrc", ".huskyrc.json", ".huskyrc.js", ".huskyrc.cjs", "husky.config.js", "husky.config.cjs"];
/** Text in a programming language: a command there is a string or a list of strings, not a line. */
const PROGRAM = /\.(?:[cm]?[jt]sx?|py|rb|pl|php|lua)$/i;
const PROGRAM_HOOK = /^#!.*\b(?:node|deno|bun|tsx|python[\d.]*|ruby|perl|php|lua)\b/;
const PACKAGE_FILE = /(?:^|\/)package\.json$/;
/** How many steps are followed before everything the task changed counts as a check. */
const MAX_STEPS = 4000;
const MAX_BYTES = 512 * 1024;

const slash = (path: string) => path.replace(/\\/g, "/");

function text(path: string): string | null {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile()) return stat.isSymbolicLink() ? "(a link)" : null;
    return stat.size > MAX_BYTES ? "" : readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function filesIn(folder: string, depth = 0): string[] {
  let entries;
  try { entries = readdirSync(folder, { withFileTypes: true }); } catch { return []; }
  return entries.flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return depth < 3 ? filesIn(path, depth + 1) : [];
    return entry.name.endsWith(".sample") ? [] : [path];
  });
}

type Json = Record<string, unknown>;

function parsedAny(source: string): unknown {
  try { return JSON.parse(source) as unknown; } catch { return undefined; }
}

/** A `package.json` as an object, or null when it is not one. */
function parsed(source: string): Json | null {
  const value = parsedAny(source);
  return value && typeof value === "object" && !Array.isArray(value) ? value as Json : null;
}

function scriptsOf(json: Json): Json {
  return json.scripts && typeof json.scripts === "object" && !Array.isArray(json.scripts) ? json.scripts as Json : {};
}

/** Every string in a settings value, names included: a command can be either. */
function strings(value: unknown, depth = 0): string[] {
  if (typeof value === "string") return [value];
  if (!value || typeof value !== "object" || depth > 8) return [];
  return Array.isArray(value) ? value.flatMap((item) => strings(item, depth + 1)) : Object.entries(value).flatMap(([key, item]) => [key, ...strings(item, depth + 1)]);
}

/** The scripts of the copy that a file names, by their path from the copy's top or from the file's own folder.
 *  `known` has the copy's files by their path and by that path in small letters: Windows opens either. */
function named(known: ReadonlyMap<string, string>, from: string, source: string): string[] {
  const found = new Set<string>();
  const find = (path: string) => known.get(path) ?? known.get(path.toLowerCase());
  // A path that begins with a variable (`$root/scripts/x`) is tried from the copy's top.
  for (const token of new Set(source.replaceAll("\\", "/").replace(/\$\{?\w+\}?\//g, " /").match(/[\w@.+~/-]+/g))) {
    const bare = token.replace(/^(?:\.\/)+/, "").replace(/^\/+/, "").replace(/[./]+$/, "");
    if (bare.length > 1000 || !/[./]/.test(bare)) continue;
    for (const candidate of [posix.normalize(bare), posix.normalize(posix.join(posix.dirname(from), token.startsWith("/") ? bare : token.replace(/[./]+$/, "")))]) {
      for (const path of SCRIPT.test(candidate) || RUNNER_FILES.includes(candidate) || HUSKY_FILES.includes(candidate) ? [candidate] : [`${candidate}.js`, `${candidate}.mjs`, `${candidate}.ts`, `${candidate}.sh`, `${candidate}.py`]) {
        const real = find(path);
        if (real && !real.includes("node_modules/")) found.add(real);
      }
    }
  }
  return [...found];
}

interface HooksPlace { hooks: string; inCopy: string; own: boolean }

/** The folder Git takes its hooks from, and whether it is one of the copy's own files. */
async function hooksPlace(folder: string, git: GitRunner): Promise<HooksPlace | null> {
  const where = await git(["rev-parse", "--git-path", "hooks"], folder);
  if (where.code !== 0 || !where.stdout.trim()) return null;
  const hooks = resolve(folder, where.stdout.split(/\r?\n/)[0]!.trim());
  const inCopy = slash(relative(folder, hooks));
  return { hooks, inCopy, own: !isAbsolute(inCopy) && !/^(?:\.\.|\.git)(?:\/|$)/.test(inCopy) };
}

function outsideStamp({ hooks, own }: HooksPlace): string {
  const files = own ? [] : filesIn(hooks);
  if (!files.length) return "";
  const hash = createHash("sha256");
  for (const path of files.sort()) hash.update(`${path}\0${text(path) ?? ""}\0`);
  return hash.digest("hex");
}

/** What Git's hooks are when they are not among the copy's files, so that no commit shows a change to them: the
 *  repository's own hooks folder, or one a setting names. "" when there are none. */
export async function outsideHooks(folder: string, git: GitRunner): Promise<string> {
  const place = await hooksPlace(folder, git);
  return place ? outsideStamp(place) : "";
}

/** One thing a check leads to, with the way there (`trail`) for the notice. */
type Step =
  /** A file. `cwd` is the folder its commands run in, from the copy's top; null when that is not known. */
  | { file: string; path: string; cwd: string | null; trail: string[]; why?: string }
  /** One script of the package in `dir`. */
  | { script: string; dir: string; trail: string[] }
  /** Every script of the package in `all`. */
  | { all: string; trail: string[] }
  /** The settings a tool keeps in the `package.json` of `dir`. */
  | { key: "lint-staged" | "husky"; dir: string; trail: string[] };

/** What the checks reach in one `package.json`, each with the way there. */
interface Reached { names: Map<string, string[]>; all?: string[]; keys: Map<string, string[]> }

const packageFile = (dir: string) => (dir ? `${dir}/package.json` : "package.json");
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * The checks a task changed, or null when it changed none (or the project has none). `base` is the commit the
 * task started from; `newer` finds the branch it goes into as it is now, asked only when something differs,
 * because a check that came in with a merge of that branch is the project's and not the task's. `start` is
 * what `outsideHooks` said when the task was made.
 */
export async function changedChecks(
  { root, folder }: { root: string; folder: string }, base: string, git: GitRunner, newer: () => Promise<string | null>, start?: string,
): Promise<ChangedChecks | null> {
  const place = await hooksPlace(folder, git);
  if (!place) return null;
  const { hooks, inCopy, own } = place;
  const present = filesIn(hooks);
  const outside = start === undefined ? "" : outsideStamp(place);
  const moved = start !== undefined && outside !== start;
  // Most projects have no checks at all, and this is asked at every commit and push.
  if (!present.length && !own && !moved) return null;

  const [changedRes, newRes] = await Promise.all([
    git(["diff", "--name-only", "--no-renames", "--ignore-submodules=dirty", "-z", base], folder, 60_000),
    git(["ls-files", "--others", "--exclude-standard", "-z"], folder, 60_000),
  ]);
  const listed = (text: string) => text.split("\0").filter(Boolean);
  const changedPaths = new Set([...listed(changedRes.stdout), ...listed(newRes.stdout)]);
  // Not known is not unchanged: when Git cannot say (the commit the task started from is gone), every check counts.
  const unknown = changedRes.code !== 0 || newRes.code !== 0;
  const changed = { has: (rel: string) => unknown || changedPaths.has(rel) };
  const known = new Map<string, string>();
  for (const path of [...listed((await git(["ls-files", "-z"], folder, 60_000)).stdout), ...changedPaths]) known.set(path.toLowerCase(), path).set(path, path);

  // Each changed check, with the way a hook leads to it.
  const flagged = new Map<string, string>();
  const flag = (rel: string, line: string) => { if (!flagged.has(rel)) flagged.set(rel, line); };
  const HOOK = "in the folder Git runs its checks from";
  // A check that was taken away is changed too.
  if (own) for (const path of changedPaths) if (path === inCopy || path.startsWith(`${inCopy}/`)) flag(path, `${path} (${HOOK})`);
  // Hooks Git ignores (a hook runner writes some) have no earlier version in Git: the project's own folder has it.
  if (own) for (const path of present) {
    const rel = slash(relative(folder, path));
    if (!changed.has(rel) && text(path) !== text(join(root, rel)) && (await git(["ls-files", "--error-unmatch", "--", `:(top,literal)${rel}`], folder)).code !== 0) {
      flag(rel, `${rel} (${HOOK}; Git does not track it, and it is not as the project folder has it)`);
    }
  }

  // The copy's packages, and what a check reaches in each.
  const packageDirs = new Set<string>();
  for (const path of new Set(known.values())) {
    if (PACKAGE_FILE.test(path) && !path.includes("node_modules/")) packageDirs.add(path.includes("/") ? posix.dirname(path) : "");
  }
  const read = new Map<string, { raw: string | null; json: Json | null }>();
  const packageNow = (dir: string) => {
    let got = read.get(dir);
    if (!got) {
      const raw = text(join(folder, packageFile(dir)));
      read.set(dir, got = { raw, json: raw === null ? {} : parsed(raw) });
    }
    return got;
  };
  const packages: Packages = {
    dirs: packageDirs,
    name: (dir) => { const name = packageNow(dir).json?.name; return typeof name === "string" ? name : undefined; },
  };
  const reached = new Map<string, Reached>();
  const reach = (dir: string) => reached.get(dir) ?? reached.set(dir, { names: new Map(), keys: new Map() }).get(dir)!;
  let byName = false;

  const queue: Step[] = present.map((path) => ({ file: own ? slash(relative(folder, path)) : "", path, cwd: "", trail: [slash(relative(hooks, path))], why: HOOK }));
  if (present.length) {
    for (const name of RUNNER_FILES) if (existsSync(join(folder, name))) queue.push({ file: name, path: join(folder, name), cwd: "", trail: [name], why: "settings of a tool that runs the checks" });
  }
  // Husky keeps the hooks a person writes beside the folder Git is told of.
  if (own && /(^|\/)\.husky\/_$/.test(inCopy)) {
    for (const path of filesIn(join(hooks, ".."))) {
      const rel = slash(relative(folder, path));
      queue.push({ file: rel, path, cwd: "", trail: [rel], why: "a husky check" });
    }
  }

  /** Follows what a piece of a check names and runs. `from` is the file it stands in, `cwd` where it runs;
   *  `commands` is the same text with only what can be a command left in. */
  const follow = (source: string, from: string, cwd: string | null, trail: string[], program: boolean, commands = source) => {
    const got = commandsIn(commands, program, cwd, packages);
    const at = got.moved ? null : cwd;
    byName ||= got.byName;
    const configs = got.configs.map((name) => known.get(posix.normalize(name)) ?? "").filter(Boolean);
    for (const next of [...named(known, from, source), ...configs]) queue.push({ file: next, path: join(folder, next), cwd: at, trail: [...trail, next] });
    for (const run of got.runs) {
      for (const dir of run.dirs ?? packageDirs) {
        const said = dir ? `${run.said} [${dir}]` : run.said;
        if (run.names === null) {
          queue.push({ all: dir, trail: [...trail, `${said} (which script it runs cannot be read, so every script of ${packageFile(dir)} counts)`] });
          continue;
        }
        for (const name of run.names) {
          queue.push({ script: name, dir, trail: [...trail, said] });
          for (const beside of [`pre${name}`, `post${name}`]) queue.push({ script: beside, dir, trail: [...trail, said, `${beside} (runs with ${name})`] });
        }
      }
    }
    for (const [key, said, files] of [["lint-staged", got.lintStaged, []], ["husky", got.husky, HUSKY_FILES]] as const) {
      if (!said) continue;
      for (const dir of packageDirs) queue.push({ key, dir, trail: [...trail, said] });
      for (const name of files) if (known.has(name)) queue.push({ file: name, path: join(folder, name), cwd: at, trail: [...trail, said, name] });
    }
  };

  const seen = new Set<string>();
  let steps = 0;
  while (queue.length && steps < MAX_STEPS) {
    const step = queue.shift()!;
    const id = "file" in step ? `f\0${step.file || step.path}\0${step.cwd}` : "script" in step ? `s\0${step.dir}\0${step.script}` : "all" in step ? `a\0${step.all}` : `k\0${step.dir}\0${step.key}`;
    if (seen.has(id)) continue;
    seen.add(id);
    steps++;
    if ("file" in step) {
      const source = text(step.path);
      if (source === null) continue;
      const rel = step.file;
      if (rel && changed.has(rel) && !PACKAGE_FILE.test(rel)) flag(rel, step.why && step.trail.length === 1 ? `${rel} (${step.why})` : step.trail.join(" -> "));
      const program = PROGRAM.test(step.path) || PROGRAM_HOOK.test(source);
      const json = /^\s*[{[]/.test(source) ? parsedAny(source) : undefined;
      // A line of a shell script that starts with # is a comment: nothing in it is run.
      const run = program || /\.(?:bat|cmd)$/i.test(step.path) ? source : source.replace(/^[ \t]*#(?!!).*$/gm, "");
      follow(run, rel || "x", step.cwd, step.trail, program, json === undefined ? run : strings(json).join("\n"));
      continue;
    }
    const dir = "all" in step ? step.all : step.dir;
    const { raw, json } = packageNow(dir);
    if ("all" in step) {
      reach(dir).all ??= step.trail;
      if (!json) follow(raw ?? "", packageFile(dir), dir, step.trail, false);
      else for (const value of [...Object.values(scriptsOf(json)), ...strings(json["lint-staged"])]) if (typeof value === "string") follow(value, packageFile(dir), dir, step.trail, false);
      continue;
    }
    // A package whose scripts cannot be told apart by a plain name is taken whole.
    if (!json || Object.keys(scriptsOf(json)).some((name) => /[\s"'`]/.test(name))) {
      if (raw !== null) queue.push({ all: dir, trail: [...step.trail, `${packageFile(dir)} (its scripts cannot be told apart)`] });
      continue;
    }
    if ("key" in step) {
      const trail = [...step.trail, `"${step.key}" in ${packageFile(dir)}`];
      if (!reach(dir).keys.has(step.key)) reach(dir).keys.set(step.key, trail);
      for (const value of strings(json[step.key])) follow(value, packageFile(dir), dir, trail, false);
      continue;
    }
    if (!reach(dir).names.has(step.script)) reach(dir).names.set(step.script, step.trail);
    const value = scriptsOf(json)[step.script];
    const server = packageFile(dir).replace(/package\.json$/, "server.js");
    if (typeof value === "string") follow(value, packageFile(dir), dir, step.trail, false);
    // Without a start script, the package managers run this file.
    else if (step.script === "start" && known.has(server)) queue.push({ file: server, path: join(folder, server), cwd: dir, trail: [...step.trail, server] });
  }
  // More than is followed is not nothing: then every script the task changed counts.
  if (queue.length) {
    for (const path of changedPaths) if (SCRIPT.test(path) || PACKAGE_FILE.test(path)) flag(path, `${path} (the checks lead to more files than Meridian follows, so every changed script counts)`);
  }

  // A package.json counts when something a check reaches in it is not as it was.
  for (const dir of packageDirs) {
    const rel = packageFile(dir);
    const got = reached.get(dir);
    if (!changed.has(rel) || (!got && !byName)) continue;
    const earlier = await git(["cat-file", "blob", `${base}:${rel}`], folder);
    const before = earlier.code === 0 ? parsed(earlier.stdout) : {};
    const { raw, json } = packageNow(dir);
    if (byName && before && json && !same(before.name, json.name)) flag(rel, `${rel} (the package's name changed, and a check picks packages by name)`);
    if (!got) continue;
    let why: [string[], string] | null = null;
    if (!before || !json) {
      if ((earlier.code === 0 ? earlier.stdout : null) !== raw) why = [got.all ?? [...got.names.values(), ...got.keys.values()][0] ?? [], "changed, and it cannot be read"];
    } else {
      const [was, is] = [scriptsOf(before), scriptsOf(json)];
      if (got.all && !same([was, before["lint-staged"]], [is, json["lint-staged"]])) why = [got.all, "its scripts changed"];
      for (const [name, trail] of got.names) {
        const [a, b] = [Object.hasOwn(was, name) ? was[name] : undefined, Object.hasOwn(is, name) ? is[name] : undefined];
        if (!why && !same(a, b)) why = [trail, `the "${name}" script was ${a === undefined ? "added" : b === undefined ? "removed" : "changed"}`];
      }
      for (const [key, trail] of got.keys) if (!why && !same(before[key], json[key])) why = [trail.slice(0, -1), `its "${key}" settings changed`];
    }
    if (why) flag(rel, [...why[0], `${rel} (${why[1]})`].join(" -> "));
  }

  if (!flagged.size && !moved) return null;
  const now = await newer().catch(() => null);
  if (now) {
    for (const rel of [...flagged.keys()]) {
      const there = await git(["rev-parse", "--verify", "--quiet", `${now}:${rel}`], folder);
      const here = existsSync(join(folder, rel)) ? await git(["hash-object", "--path", rel, "--", rel], folder) : null;
      if (here ? here.code === 0 && there.stdout.trim() === here.stdout.trim() : there.code !== 0) flagged.delete(rel);
    }
  }
  if (!flagged.size && !moved) return null;
  const files = [...flagged.keys()].sort();
  const hash = createHash("sha256").update(`${hooks}\n${outside}\n`);
  for (const rel of files) hash.update(`${rel}\0${text(join(folder, rel)) ?? "(gone)"}\0`);
  const elsewhere = moved ? [`Git's hooks, now taken from ${hooks}`] : [];
  return { files: [...elsewhere, ...files], lines: [...elsewhere, ...files.map((rel) => flagged.get(rel)!)], stamp: hash.digest("hex") };
}
