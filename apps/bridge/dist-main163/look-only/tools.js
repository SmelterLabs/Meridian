/**
 * What a reviewer may do: read the files of the task's copy, search them, and look at its changes and history.
 * A reviewer has no shell, because no list of safe commands stays complete. These tools take its place, and
 * Meridian runs them itself: nothing in them writes, starts a program the repository names, or leaves the copy.
 */
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { runGit } from "../sessions/git-runner.js";
export const LOOK_ONLY_SERVER = "meridian";
/** Pictures, fonts and media: files with nothing in them to read as text. Any other file is read as text,
 *  because a repository can mark any file of its own as binary. */
export const MEDIA_EXTENSIONS = [
    "png", "jpg", "jpeg", "gif", "webp", "avif", "ico", "icns", "bmp", "woff", "woff2", "ttf", "otf", "eot", "mp3", "mp4", "webm", "ogg", "wav", "mov",
];
export const NO_MEDIA_PATHS = MEDIA_EXTENSIONS.map((ext) => `:(top,glob,icase,exclude)**/*.${ext}`);
/**
 * The most one answer holds. A CLI hands a longer one to its model as a file, and a reviewer has no tool that
 * opens it: OpenCode past 2,000 lines or 50 KiB, Claude Code past 50,000 characters. The note that says where
 * the answer was cut has to fit below those as well.
 */
const MAX_OUTPUT_BYTES = 48_000;
const MAX_OUTPUT_LINES = 1_900;
/** What a tool tells Claude Code about the length of its answers, so that none is kept from the model. */
export const MAX_ANSWER_CHARS = 100_000;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
/** A request that cannot be answered, said so that the model can correct it. */
export class LookError extends Error {
}
const text = (description) => ({ type: "string", description });
const number = (description) => ({ type: "integer", minimum: 1, description });
const flag = (description) => ({ type: "boolean", description });
/** Which lines of an answer to show. An answer that was cut says the line to go on from. */
const RANGE = {
    start_line: number("First line of the answer to show, from 1. An answer that was cut names the line to go on from."),
    end_line: number("Last line of the answer to show."),
};
const PATHS = { type: "array", items: { type: "string" }, maxItems: 50, description: "Only these files or folders, relative to the repository root." };
function string(input, name, required = false) {
    const value = input[name];
    if (value === undefined || value === null || value === "") {
        if (required)
            throw new LookError(`${name} is required.`);
        return "";
    }
    if (typeof value !== "string" || value.length > 4096 || value.includes("\0"))
        throw new LookError(`${name} must be a short text.`);
    return value;
}
function count(input, name, fallback, most) {
    const value = input[name];
    if (value === undefined || value === null)
        return fallback;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1)
        throw new LookError(`${name} must be a whole number from 1.`);
    return Math.min(value, most);
}
/** A commit, branch, tag or range, never an option. */
function revision(input, name, fallback = "") {
    const value = string(input, name) || fallback;
    if (value && !/^[A-Za-z0-9_][A-Za-z0-9_./~^@{}+-]*$/.test(value))
        throw new LookError(`${name} is not a commit, branch or range.`);
    return value;
}
/** A path inside the copy, written with forward slashes. Not in Git's own folder, whose files hold settings and
 *  addresses that are not the task's work. */
function inside(folder, given) {
    // A CLI can write a full path as a location, with a slash before the drive: `/C:/copy/file`.
    const named = given.replace(/^[\\/](?=[A-Za-z]:[\\/])/, "");
    // A network share or a device (`\\server\share`, `\\?\C:\`, `\\.\`) is never the copy, however it is spelled.
    const rel = /^[\\/]{2}/.test(named) ? "//" : (isAbsolute(named) ? relative(folder, named) : named).replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
    const parts = rel.split("/");
    if (isAbsolute(rel) || parts.some((part) => part === ".." || /^\.git$/i.test(part) || /^git~\d$/i.test(part) || part.includes(":"))) {
        throw new LookError(`${given} is outside the task's copy.`);
    }
    return rel === "." ? "" : rel;
}
/** The same path with every link followed: a link in the repository can point anywhere. */
async function realFile(folder, rel) {
    const path = join(folder, rel);
    let real;
    try {
        real = await realpath(path);
    }
    catch {
        throw new LookError(`${rel} does not exist.`);
    }
    const at = relative(await realpath(folder), real).replace(/\\/g, "/");
    if (isAbsolute(at) || at.split("/").some((part) => part === ".." || /^\.git$/i.test(part)))
        throw new LookError(`${rel} is a link that leaves the task's copy.`);
    return real;
}
const MEDIA_FILE = new RegExp(String.raw `\.(?:${MEDIA_EXTENSIONS.join("|")})$`, "i");
/**
 * A text file of the copy that a reviewer may read: named inside the copy and outside Git's own folder, still
 * inside with every link followed, an ordinary file, not too large, and not a picture, font or media file.
 * `read_file` reads through it, and so does a reviewer's own file reader (`isCopyRead` in `tool-access.ts`),
 * so that a CLI's reader reaches exactly what `read_file` reaches.
 */
export async function readableFile(folder, given) {
    const rel = inside(folder, given);
    const real = await realFile(folder, rel);
    const info = await stat(real);
    if (!info.isFile())
        throw new LookError(`${rel || "."} is not a file. Use list_files for a folder.`);
    if (MEDIA_FILE.test(rel) || MEDIA_FILE.test(real))
        throw new LookError(`${rel} is a picture, font or media file, with no text to read.`);
    if (info.size > MAX_FILE_BYTES)
        throw new LookError(`${rel} is too large to read (${info.size} bytes).`);
    return { rel, real };
}
/**
 * The same check for a CLI's own reader, which is answered before it reads: a path of the copy where nothing
 * exists passes too, so that the CLI says "not found" itself. A model asks for several files at once, some by
 * guess, and Antigravity drops the whole batch when one of them is refused. Absence has to be established:
 * only "no such file" counts, and any other failure to look (no access, a read error, a file where a folder
 * was named) is a refusal. The nearest thing that does exist must be a folder, still inside the copy with
 * every link followed, so nothing outside is reached through it. `look` is `lstat`, replaced in tests.
 */
export async function readableOrAbsent(folder, given, look = lstat) {
    const rel = inside(folder, given);
    for (let at = rel;; at = at.slice(0, Math.max(0, at.lastIndexOf("/")))) {
        // `lstat` sees a link whose target is gone: that is something, and `readableFile` refuses it.
        const absent = at !== "" && await look(join(folder, at)).then(() => false, (error) => {
            if (error?.code === "ENOENT")
                return true;
            throw new LookError(`${rel} could not be looked at.`);
        });
        if (absent)
            continue;
        if (at === rel) {
            await readableFile(folder, given);
            return;
        }
        if (!(await stat(await realFile(folder, at))).isDirectory())
            throw new LookError(`${rel} is below a file, not a folder.`);
        return;
    }
}
function paths(folder, input) {
    const given = input.paths;
    if (given === undefined || given === null)
        return [];
    if (!Array.isArray(given) || given.length > 50 || given.some((path) => typeof path !== "string" || path.length > 4096))
        throw new LookError("paths must be a list of up to 50 paths.");
    const named = given.map((path) => inside(folder, path)).filter(Boolean);
    return named.length ? ["--", ...named.map((path) => `:(top,literal)${path}`)] : [];
}
/**
 * An answer short enough to be handed over whole. A long one is cut after a whole line, never inside a letter,
 * and says how much is missing and the line to ask for next, which the tool that gave the answer takes as
 * `start_line`. `first` is the number of the answer's first line and `total` how many lines the whole has.
 */
function clip(output, first = 1, total) {
    if (!output)
        return "(nothing)";
    // `read` is how much of the text fits: whole letters only.
    let end = new TextEncoder().encodeInto(output, new Uint8Array(MAX_OUTPUT_BYTES)).read;
    for (let at = -1, lines = 0; lines < MAX_OUTPUT_LINES; lines++) {
        at = output.indexOf("\n", at + 1);
        if (at < 0 || at >= end)
            break;
        if (lines === MAX_OUTPUT_LINES - 1)
            end = at + 1;
    }
    if (end >= output.length)
        return output;
    const line = output.lastIndexOf("\n", end - 1) + 1;
    // A single line longer than an answer: there is no next line to ask for.
    if (line === 0)
        return `${output.slice(0, end)}\n[Cut here: ${output.length - end} more characters of one long line, which cannot be shown whole.]`;
    const kept = output.slice(0, line);
    const last = first + kept.split("\n").length - 2;
    const lines = total ?? first + output.split("\n").length - (output.endsWith("\n") ? 2 : 1);
    return `${kept}[Cut here: ${output.length - line} more characters. This answer stops after line ${last} of ${lines}; ask again with start_line ${last + 1} for the rest.]`;
}
/** The lines of an answer that were asked for (`RANGE`), cut to what one answer holds. Whatever is taken out
 *  of an answer is taken out before this: a cut first would drop what comes late, and the note with it. */
function lined(output, input) {
    const lines = output.split("\n");
    if (lines.at(-1) === "")
        lines.pop();
    if (!lines.length)
        return "(nothing)";
    const start = count(input, "start_line", 1, Number.MAX_SAFE_INTEGER);
    if (start > lines.length)
        throw new LookError(`The answer has ${lines.length} lines.`);
    const end = Math.min(count(input, "end_line", lines.length, Number.MAX_SAFE_INTEGER), lines.length);
    return clip(lines.slice(start - 1, end).join("\n"), start, lines.length);
}
/** Git's whole answer, before any of it is left out. */
async function whole(git, folder, args) {
    const done = await git(args, folder, 60_000);
    // `git grep` and `git diff --exit-code` answer 1 for "nothing found".
    if (done.code !== 0 && !(args[0] === "grep" && done.code === 1 && !done.stderr)) {
        throw new LookError(done.stderr.trim().split("\n").at(-1)?.slice(0, 300) || "Git could not answer that.");
    }
    return done.stdout.replaceAll("\0", "\uFFFD");
}
const answer = async (git, folder, args, input) => lined(await whole(git, folder, args), input);
const DIFF = ["--no-ext-diff", "--no-textconv", "--no-color"];
export const LOOK_ONLY_TOOLS = [
    {
        name: "read_file",
        description: "Read a text file of the task's copy, with line numbers. Give a range for a long file.",
        inputSchema: {
            type: "object", additionalProperties: false, required: ["path"],
            properties: { path: text("Path relative to the repository root."), start_line: number("First line, from 1."), end_line: number("Last line.") },
        },
        run: async (folder, input) => {
            const { rel, real } = await readableFile(folder, string(input, "path", true));
            const lines = (await readFile(real, "utf8")).replaceAll("\0", "\uFFFD").split(/\r?\n/);
            const start = count(input, "start_line", 1, Number.MAX_SAFE_INTEGER);
            const end = Math.min(count(input, "end_line", lines.length, Number.MAX_SAFE_INTEGER), lines.length);
            if (start > lines.length)
                throw new LookError(`${rel} has ${lines.length} lines.`);
            return clip(lines.slice(start - 1, end).map((line, at) => `${start + at}\t${line}`).join("\n"), start, lines.length);
        },
    },
    {
        name: "list_files",
        description: "List the files of the task's copy that Git knows or does not ignore, below a folder or by pattern (such as src/**/*.test.ts).",
        inputSchema: { type: "object", additionalProperties: false, properties: { path: text("Folder relative to the repository root."), pattern: text("Glob pattern relative to the repository root."), ...RANGE } },
        run: async (folder, input, git) => {
            const under = inside(folder, string(input, "path"));
            const pattern = string(input, "pattern");
            const spec = [...(under ? [`:(top,literal)${under}`] : []), ...(pattern ? [`:(top,glob)${inside(folder, pattern)}`] : [])];
            // Two path rules would add up, so a pattern below a folder is matched on its own.
            const listed = await whole(git, folder, ["ls-files", "--cached", "--others", "--exclude-standard", "--", ...(pattern ? spec.slice(-1) : spec)]);
            return lined(under && pattern ? listed.split("\n").filter((line) => line.startsWith(`${under}/`)).join("\n") : listed, input);
        },
    },
    {
        name: "search_text",
        description: "Search the files of the task's copy for a regular expression (extended syntax), or for exact text. Answers with file, line number and line.",
        inputSchema: {
            type: "object", additionalProperties: false, required: ["pattern"],
            properties: { pattern: text("What to look for."), exact: flag("Take the pattern as exact text."), ignore_case: flag("Ignore capitals."), context: number("Lines of context around each match."), paths: PATHS, ...RANGE },
        },
        run: (folder, input, git) => answer(git, folder, [
            "grep", "-n", "--text", "--no-color", "--untracked", "--no-textconv", input.exact === true ? "-F" : "-E", ...(input.ignore_case === true ? ["-i"] : []),
            ...(input.context === undefined ? [] : [`-C${count(input, "context", 1, 20)}`]), "-e", string(input, "pattern", true),
            ...(paths(folder, input).length ? paths(folder, input) : ["--", ":(top)"]), ...NO_MEDIA_PATHS,
        ], input),
    },
    {
        name: "git_diff",
        description: "Show changes: between two commits, from one commit to the task's current one, or for a range such as main...HEAD.",
        inputSchema: {
            type: "object", additionalProperties: false, required: ["from"],
            properties: { from: text("A commit, a branch or a range."), to: text("The commit to compare with. Not with a range."), stat: flag("Only the list of files with their sizes."), context: number("Lines of context."), paths: PATHS, ...RANGE },
        },
        run: (folder, input, git) => {
            const from = revision(input, "from");
            if (!from)
                throw new LookError("from is required.");
            const to = revision(input, "to", from.includes("..") ? "" : "HEAD");
            return answer(git, folder, [
                "diff", ...DIFF, ...(input.stat === true ? ["--stat"] : ["--text"]), ...(input.context === undefined ? [] : [`-U${count(input, "context", 3, 200)}`]),
                "--end-of-options", from, ...(to ? [to] : []), ...paths(folder, input),
            ], input);
        },
    },
    {
        name: "git_log",
        description: "List commits, newest first.",
        inputSchema: {
            type: "object", additionalProperties: false,
            properties: { range: text("A branch, commit or range. The task's branch when left out."), max: number("How many, up to 200."), patch: flag("With each commit's changes."), paths: PATHS, ...RANGE },
        },
        run: (folder, input, git) => answer(git, folder, [
            "log", ...DIFF, `--max-count=${count(input, "max", 20, 200)}`, "--date=iso", ...(input.patch === true ? ["-p"] : ["--stat"]),
            "--end-of-options", revision(input, "range", "HEAD"), ...paths(folder, input),
        ], input),
    },
    {
        name: "git_show",
        description: "Show one commit with its changes, or a file as it was at a commit.",
        inputSchema: {
            type: "object", additionalProperties: false, required: ["commit"],
            properties: { commit: text("A commit, branch or tag."), path: text("A file, to show it as it was then."), ...RANGE },
        },
        run: async (folder, input, git) => {
            const commit = revision(input, "commit");
            if (!commit || commit.includes(".."))
                throw new LookError("commit must name one commit.");
            const path = inside(folder, string(input, "path"));
            if (path)
                return answer(git, folder, ["cat-file", "blob", `${commit}:${path}`], input);
            return answer(git, folder, ["show", ...DIFF, "--stat", "--patch", "--end-of-options", commit], input);
        },
    },
    {
        name: "git_blame",
        description: "Say which commit last changed each line of a file.",
        inputSchema: {
            type: "object", additionalProperties: false, required: ["path"],
            properties: { path: text("Path relative to the repository root."), start_line: number("First line, from 1."), end_line: number("Last line.") },
        },
        run: async (folder, input, git) => {
            const path = inside(folder, string(input, "path", true));
            const start = count(input, "start_line", 1, Number.MAX_SAFE_INTEGER);
            // Its lines are the file's own, so a cut answer goes on from the file's line.
            return clip(await whole(git, folder, ["blame", "--date=short", `-L${start},+${Math.max(1, Math.min(400, count(input, "end_line", start + 199, Number.MAX_SAFE_INTEGER) - start + 1))}`, "HEAD", "--", path]), start);
        },
    },
];
/** Runs one of the tools. A refusal is an answer like any other, so the model can try something else. */
export async function runLookOnlyTool(folder, name, input, git = runGit) {
    const tool = LOOK_ONLY_TOOLS.find((entry) => entry.name === name);
    if (!tool)
        return { text: `There is no tool named ${name.slice(0, 100)}.`, failed: true };
    try {
        const given = input && typeof input === "object" && !Array.isArray(input) ? input : {};
        return { text: await tool.run(folder, given, git), failed: false };
    }
    catch (error) {
        return { text: error instanceof LookError ? error.message : "That could not be read.", failed: true };
    }
}
//# sourceMappingURL=tools.js.map