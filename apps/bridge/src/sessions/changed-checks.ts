/**
 * The project's own commit and push checks (its Git hooks), when a task has changed them.
 *
 * Meridian commits a task's work with the person's rights, and Git then runs the hooks as they stand in the
 * task's copy. A tool that has to ask before every command could write its command into a hook instead. So
 * when a task changed a check, the commit waits for the person.
 *
 * A check is every file in the folder Git takes its hooks from, and every script those files name, and the
 * ones those name in turn. What a test runner finds by itself is not followed: a check that runs the
 * project's tests also runs the tests a task wrote, as it does for anybody who commits.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, posix, relative, resolve } from "node:path";
import type { GitRunner } from "./git-runner.js";

export interface ChangedChecks {
  /** The changed files, relative to the copy. */
  files: string[];
  /** Stands for exactly these files as they are now. Allowing them allows nothing else. */
  stamp: string;
}

const SCRIPT = /\.(?:sh|bash|zsh|ps1|psm1|bat|cmd|[cm]?[jt]s|py|rb|pl|php|lua)$/i;
/** Settings files of hook runners, which a hook need not name. */
const RUNNER_FILES = [
  ".pre-commit-config.yaml", "lefthook.yml", "lefthook.yaml", ".lefthook.yml", ".lefthook.yaml", ".lintstagedrc", ".lintstagedrc.json", ".lintstagedrc.yaml",
  ".lintstagedrc.yml", ".lintstagedrc.js", ".lintstagedrc.mjs", ".lintstagedrc.cjs", "lint-staged.config.js", "lint-staged.config.mjs", "lint-staged.config.cjs",
];
const MAX_FILES = 400;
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

/** The commands of a `package.json`, which is all of it a check can run. */
function packageScripts(source: string | null): string {
  try {
    const parsed = JSON.parse(source ?? "{}") as { scripts?: unknown; "lint-staged"?: unknown };
    return JSON.stringify([parsed.scripts ?? null, parsed["lint-staged"] ?? null]);
  } catch {
    return source ?? "";
  }
}

/** The scripts of the copy that a file names, by their path from the copy's top or from the file's own folder.
 *  `known` has the copy's files by their path and by that path in small letters: Windows opens either. */
function named(known: ReadonlyMap<string, string>, from: string, source: string): string[] {
  const found = new Set<string>();
  const find = (path: string) => known.get(path) ?? known.get(path.toLowerCase());
  for (const token of new Set(source.replaceAll("\\", "/").match(/[\w@.+~/-]+/g))) {
    const bare = token.replace(/^(?:\.\/)+/, "").replace(/^\/+/, "").replace(/[./]+$/, "");
    if (bare.length > 1000 || !/[./]/.test(bare)) continue;
    for (const candidate of [posix.normalize(bare), posix.normalize(posix.join(posix.dirname(from), token.startsWith("/") ? bare : token.replace(/[./]+$/, "")))]) {
      for (const path of SCRIPT.test(candidate) || RUNNER_FILES.includes(candidate) ? [candidate] : [`${candidate}.js`, `${candidate}.mjs`, `${candidate}.ts`, `${candidate}.sh`, `${candidate}.py`]) {
        const real = find(path);
        if (real && !real.includes("node_modules/")) found.add(real);
      }
    }
  }
  if (/\b(?:npm|npx|pnpm|yarn|bun|lint-staged|husky)\b/.test(source) && known.has("package.json")) found.add("package.json");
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

  const flagged = new Set<string>();
  // A check that was taken away is changed too.
  if (own) for (const path of changedPaths) if (path === inCopy || path.startsWith(`${inCopy}/`)) flagged.add(path);
  // Hooks Git ignores (a hook runner writes some) have no earlier version in Git: the project's own folder has it.
  if (own) for (const path of present) {
    const rel = slash(relative(folder, path));
    if (!changed.has(rel) && text(path) !== text(join(root, rel)) && (await git(["ls-files", "--error-unmatch", "--", `:(top,literal)${rel}`], folder)).code !== 0) flagged.add(rel);
  }

  const seen = new Set<string>();
  const queue: { rel: string; path: string }[] = present.map((path) => ({ rel: own ? slash(relative(folder, path)) : "", path }));
  if (present.length) for (const name of RUNNER_FILES) if (existsSync(join(folder, name))) queue.push({ rel: name, path: join(folder, name) });
  // Husky keeps the hooks a person writes beside the folder Git is told of.
  if (own && /(^|\/)\.husky\/_$/.test(inCopy)) for (const path of filesIn(join(hooks, ".."))) queue.push({ rel: slash(relative(folder, path)), path });
  while (queue.length && seen.size < MAX_FILES) {
    const { rel, path } = queue.shift()!;
    if (rel && seen.has(rel)) continue;
    if (rel) seen.add(rel);
    let source = text(path);
    if (source === null) continue;
    if (rel === "package.json") {
      source = packageScripts(source);
      const before = await git(["cat-file", "blob", `${base}:package.json`], folder);
      if (changed.has(rel) && source !== packageScripts(before.code === 0 ? before.stdout : null)) flagged.add(rel);
    } else if (rel && changed.has(rel)) {
      flagged.add(rel);
    }
    for (const next of named(known, rel || "x", source)) if (!seen.has(next)) queue.push({ rel: next, path: join(folder, next) });
  }

  if (!flagged.size && !moved) return null;
  const now = await newer().catch(() => null);
  if (now) {
    for (const rel of [...flagged]) {
      const there = await git(["rev-parse", "--verify", "--quiet", `${now}:${rel}`], folder);
      const here = existsSync(join(folder, rel)) ? await git(["hash-object", "--path", rel, "--", rel], folder) : null;
      if (here ? here.code === 0 && there.stdout.trim() === here.stdout.trim() : there.code !== 0) flagged.delete(rel);
    }
  }
  if (!flagged.size && !moved) return null;
  const files = [...flagged].sort();
  const hash = createHash("sha256").update(`${hooks}\n${outside}\n`);
  for (const rel of files) hash.update(`${rel}\0${text(join(folder, rel)) ?? "(gone)"}\0`);
  return { files: moved ? [`Git's hooks, now taken from ${hooks}`, ...files] : files, stamp: hash.digest("hex") };
}
