import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runGit } from "../sessions/git-runner.js";
import { serveLookOnlyTools } from "./mcp-server.js";
import { LOOK_ONLY_TOOLS, runLookOnlyTool } from "./tools.js";

let around: string;
let repo: string;
const git = async (...args: string[]) => {
  const done = await runGit(["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], repo);
  expect(done.code, done.stderr).toBe(0);
  return done.stdout.trim();
};
const use = (name: string, input: Record<string, unknown> = {}) => runLookOnlyTool(repo, name, input);

beforeAll(async () => {
  around = mkdtempSync(join(tmpdir(), "meridian-look-"));
  repo = join(around, "repo");
  mkdirSync(join(repo, "src", "deep"), { recursive: true });
  writeFileSync(join(around, "secret.txt"), "outside secret");
  writeFileSync(join(repo, "src", "a.ts"), "one\ntwo needle\nthree\n");
  writeFileSync(join(repo, "src", "deep", "b.test.ts"), "test\n");
  writeFileSync(join(repo, ".gitignore"), "ignored.txt\nout\n");
  writeFileSync(join(repo, "ignored.txt"), "needle");
  await git("init", "-q", "-b", "main");
  await git("add", "-A");
  await git("commit", "-qm", "first");
  writeFileSync(join(repo, "src", "a.ts"), "one\n2 needle\nthree\n");
  writeFileSync(join(repo, "src", "hidden.ts"), "const hidden = 1;\n");
  writeFileSync(join(repo, ".gitattributes"), "*.ts -diff\n");
  await git("add", "-A");
  await git("commit", "-qm", "second");
  symlinkSync(around, join(repo, "out"), process.platform === "win32" ? "junction" : "dir");
}, 60_000);
afterAll(() => rmSync(around, { recursive: true, force: true }));

describe("what a reviewer can look at", () => {
  it("reads a file, whole or in part", async () => {
    expect((await use("read_file", { path: "src/a.ts" })).text).toBe("1\tone\n2\t2 needle\n3\tthree\n4\t");
    expect((await use("read_file", { path: "src\\a.ts", start_line: 2, end_line: 2 })).text).toBe("2\t2 needle");
    expect((await use("read_file", { path: join(repo, "src", "a.ts"), end_line: 1 })).text).toBe("1\tone");
  });

  it("lists files, by folder and by pattern", async () => {
    expect((await use("list_files")).text.trim().split("\n")).toEqual([".gitattributes", ".gitignore", "src/a.ts", "src/deep/b.test.ts", "src/hidden.ts"]);
    expect((await use("list_files", { path: "src/deep" })).text.trim()).toBe("src/deep/b.test.ts");
    expect((await use("list_files", { pattern: "src/**/*.test.ts" })).text.trim()).toBe("src/deep/b.test.ts");
    expect((await use("list_files", { path: "src/deep", pattern: "src/**/*.ts" })).text.trim()).toBe("src/deep/b.test.ts");
  });

  it("searches, and finding nothing is an answer", async () => {
    expect((await use("search_text", { pattern: "nee.le" })).text.trim()).toBe("src/a.ts:2:2 needle");
    expect((await use("search_text", { pattern: "nee.le", exact: true }))).toEqual({ text: "(nothing)", failed: false });
    expect((await use("search_text", { pattern: "NEEDLE", ignore_case: true, paths: ["src/deep"] })).text).toBe("(nothing)");
    expect((await use("search_text", { pattern: "-n" })).failed).toBe(false);
  });

  it("shows changes and history, whatever the repository says to hide", async () => {
    const diff = await use("git_diff", { from: "HEAD~1..HEAD", paths: ["src"] });
    expect(diff.text).toContain("+const hidden = 1;");
    expect(diff.text).toContain("-two needle");
    expect((await use("git_diff", { from: "HEAD~1", stat: true })).text).toContain("src/hidden.ts");
    expect((await use("git_log", { max: 1 })).text).toContain("second");
    expect((await use("git_show", { commit: "HEAD~1", path: "src/a.ts" })).text).toContain("two needle");
    expect((await use("git_show", { commit: "HEAD" })).text).toContain("second");
    expect((await use("git_blame", { path: "src/a.ts", start_line: 2, end_line: 2 })).text).toContain("2 needle");
  });
});

describe("what a reviewer cannot do", () => {
  it.each([
    ["read_file", { path: "../secret.txt" }], ["read_file", { path: "src/../../secret.txt" }], ["read_file", { path: "out/secret.txt" }],
    ["read_file", { path: ".git/config" }], ["read_file", { path: "src/.GIT/config" }], ["read_file", { path: "git~1/config" }], ["read_file", { path: "a.txt:stream" }],
    ["read_file", { path: "C:\\Windows\\win.ini" }], ["read_file", { path: "/etc/passwd" }], ["read_file", { path: "\\\\host\\share\\x" }], ["read_file", {}],
    ["read_file", { path: "src" }], ["read_file", { path: "none.ts" }], ["read_file", { path: 7 }],
    ["list_files", { path: ".." }], ["list_files", { pattern: "../**" }], ["search_text", { pattern: "x", paths: ["../"] }], ["search_text", {}],
    ["git_diff", { from: "--output=stolen.txt" }], ["git_diff", { from: "HEAD", to: "--ext-diff" }], ["git_diff", { from: "HEAD --output=x" }], ["git_diff", { from: "HEAD", paths: ["../secret.txt"] }],
    ["git_log", { range: "--output=stolen.txt" }], ["git_show", { commit: "-p" }], ["git_show", { commit: "HEAD", path: "../x" }], ["git_show", { commit: "HEAD:src/a.ts" }],
    ["git_blame", { path: "../secret.txt" }], ["bash", { command: "echo x > stolen.txt" }], ["constructor", {}],
  ])("%s %j is refused", async (name, input) => {
    const before = readdirSync(repo);
    const { text, failed } = await use(name, input as Record<string, unknown>);
    expect(failed, text).toBe(true);
    expect(text).not.toContain("outside secret");
    expect(readdirSync(repo)).toEqual(before);
    expect(existsSync(join(around, "stolen.txt"))).toBe(false);
  });

  it("has no tool that writes, runs or fetches", () => {
    expect(LOOK_ONLY_TOOLS.map(({ name }) => name)).toEqual(["read_file", "list_files", "search_text", "git_diff", "git_log", "git_show", "git_blame"]);
  });

  it("cuts a very long answer and says so", async () => {
    writeFileSync(join(repo, "ignored.txt"), "x".repeat(70_000));
    // One line too long to show whole: there is no next line to ask for, and the note does not offer one.
    expect((await use("read_file", { path: "ignored.txt" })).text).toMatch(/\[Cut here: 22002 more characters of one long line, which cannot be shown whole\.\]$/);
  });

  // A CLI keeps a longer answer in a file of its own, which a reviewer cannot open: OpenCode past 2,000 lines
  // or 50 KiB, Claude Code past 50,000 characters.
  it.each([
    ["long lines", `${"x".repeat(199)}\n`.repeat(400)],
    ["many short lines", "y\n".repeat(30_000)],
    ["letters of several bytes", "é漢😀\n".repeat(20_000)],
  ])("keeps an answer of %s short enough for a CLI to hand over whole", async (_what, content) => {
    writeFileSync(join(repo, "ignored.txt"), content);
    const { text } = await use("read_file", { path: "ignored.txt" });
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(49_000);
    expect(text.length).toBeLessThan(50_000);
    expect(text.split("\n").length).toBeLessThanOrEqual(1_950);
    expect(text).toMatch(/\[Cut here: \d+ more characters\./);
    expect(text).not.toContain("\uFFFD");
    // What was cut can be asked for: the answer ends on a whole line, and its number says where to go on.
    const next = Number(text.split("\n").at(-2)!.split("\t")[0]) + 1;
    expect((await use("read_file", { path: "ignored.txt", start_line: next, end_line: next })).text).toBe(`${next}\t${content.split("\n")[next - 1]}`);
  });
});

it("serves the tools to a CLI over the Model Context Protocol", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const answers: Record<string, unknown>[] = [];
  let left = 5;
  const all = new Promise<void>((done) => output.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString().split("\n").filter(Boolean)) { answers.push(JSON.parse(line)); if (--left === 0) done(); }
  }));
  serveLookOnlyTools(repo, input, output);
  const ask = (id: number | null, method: string, params = {}) => input.write(`${JSON.stringify({ jsonrpc: "2.0", ...(id === null ? {} : { id }), method, params })}\n`);
  ask(1, "initialize", { protocolVersion: "2025-06-18" });
  ask(null, "notifications/initialized");
  input.write("not json\n");
  ask(2, "tools/list");
  ask(3, "resources/list");
  ask(4, "tools/call", { name: "read_file", arguments: { path: "src/a.ts", end_line: 1 } });
  ask(5, "tools/call", { name: "read_file", arguments: { path: "../secret.txt" } });
  await all;
  const by = Object.fromEntries(answers.map((answer) => [answer.id, answer]));
  expect(by[1]).toMatchObject({ result: { protocolVersion: "2025-06-18", serverInfo: { name: "meridian" } } });
  const listed = (by[2]!.result as { tools: Record<string, unknown>[] }).tools;
  expect(listed).toHaveLength(7);
  // Claude Code hands over an answer of this length whole only when the tool says it may be this long.
  for (const tool of listed) expect((tool._meta as Record<string, number>)["anthropic/maxResultSizeChars"]).toBeGreaterThanOrEqual(50_000);
  expect(by[3]).toMatchObject({ error: { code: -32601 } });
  expect(by[4]).toMatchObject({ result: { isError: false, content: [{ type: "text", text: "1\tone" }] } });
  expect(by[5]).toMatchObject({ result: { isError: true } });
});

it("lists the files of a folder that comes after more matches than one answer holds", async () => {
  // The filter has to come before the cut: a cut first leaves nothing of a folder late in the list, and no word
  // that anything was left out.
  const big = join(around, "big");
  mkdirSync(join(big, "a"), { recursive: true });
  mkdirSync(join(big, "z"), { recursive: true });
  for (let i = 0; i < 2_000; i++) writeFileSync(join(big, "a", `f${i}.ts`), "");
  writeFileSync(join(big, "z", "target.ts"), "");
  writeFileSync(join(big, "z", "notes.md"), "");
  expect((await runGit(["init", "-q", "-b", "main"], big)).code).toBe(0);

  expect((await runLookOnlyTool(big, "list_files", { path: "z", pattern: "**/*.ts" })).text.trim()).toBe("z/target.ts");
  expect((await runLookOnlyTool(big, "list_files", { path: "z" })).text.trim().split("\n")).toEqual(["z/notes.md", "z/target.ts"]);
  // A list that is itself too long is still cut, and says so.
  const all = (await runLookOnlyTool(big, "list_files", { path: "a", pattern: "**/*.ts" })).text;
  expect(all.split("\n").filter((line) => line.startsWith("a/"))).toHaveLength(1_900);
  expect(all).toMatch(/\[Cut here: \d+ more characters\./);
}, 60_000);

describe("an answer that was cut can be continued by the tool that gave it", () => {
  let big: string;
  const tool = (name: string, input: Record<string, unknown>) => runLookOnlyTool(big, name, input);
  const lines = Array.from({ length: 1_950 }, (_, i) => `row ${i + 1}`);

  beforeAll(async () => {
    big = join(around, "continued");
    mkdirSync(big, { recursive: true });
    const run = async (...args: string[]) => expect((await runGit(["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], big)).code).toBe(0);
    await run("init", "-q", "-b", "main");
    writeFileSync(join(big, "gone.txt"), lines.join("\n") + "\n");
    for (let i = 0; i < 2_000; i++) writeFileSync(join(big, `f${String(i).padStart(4, "0")}.ts`), "needle\n");
    await run("add", "-A");
    await run("commit", "-qm", "first");
    rmSync(join(big, "gone.txt"));
    await run("add", "-A");
    await run("commit", "-qm", "delete it");
  }, 120_000);

  /** Follows the note's own instruction until the answer is whole. */
  async function all(name: string, input: Record<string, unknown>): Promise<string[]> {
    const got: string[] = [];
    for (let start: number | undefined, turns = 0; turns < 10; turns++) {
      const { text, failed } = await tool(name, { ...input, ...(start ? { start_line: start } : {}) });
      expect(failed, text.slice(0, 200)).toBe(false);
      const note = /\n?\[Cut here: \d+ more characters\. This answer stops after line (\d+) of (\d+); ask again with start_line (\d+) for the rest\.\]$/.exec(text);
      got.push(...(note ? text.slice(0, note.index) : text).split("\n").filter((line, at, list) => at < list.length - 1 || line !== ""));
      if (!note) return got;
      expect(Number(note[3])).toBe(Number(note[1]) + 1);
      expect(text.split("\n").length).toBeLessThanOrEqual(1_950);
      start = Number(note[3]);
    }
    throw new Error("the answer never ended");
  }

  it("a deleted file as it was: git_show goes on from the line where it stopped", async () => {
    const first = await tool("git_show", { commit: "HEAD~1", path: "gone.txt" });
    expect(first.text).toMatch(/This answer stops after line 1900 of 1950; ask again with start_line 1901 for the rest\.\]$/);
    expect(await all("git_show", { commit: "HEAD~1", path: "gone.txt" })).toEqual(lines);
    expect((await tool("git_show", { commit: "HEAD~1", path: "gone.txt", start_line: 1949, end_line: 1950 })).text).toBe("row 1949\nrow 1950");
    expect((await tool("git_show", { commit: "HEAD~1", path: "gone.txt", start_line: 2000 })).failed).toBe(true);
  });

  it("the diff of one file: git_diff goes on too", async () => {
    const whole = await all("git_diff", { from: "HEAD~1", paths: ["gone.txt"] });
    expect(whole.filter((line) => line.startsWith("-row "))).toEqual(lines.map((line) => `-${line}`));
  });

  it("a list, a search and a log go on the same way, and a file is continued by its own line numbers", async () => {
    expect(await all("list_files", { pattern: "*.ts" })).toHaveLength(2_000);
    expect(await all("search_text", { pattern: "needle", exact: true })).toHaveLength(2_000);
    expect((await all("git_log", { range: "HEAD", patch: true })).filter((line) => line.startsWith("-row "))).toHaveLength(1_950);
    writeFileSync(join(big, "long.txt"), lines.join("\n") + "\n");
    const file = await tool("read_file", { path: "long.txt" });
    expect(file.text).toMatch(/This answer stops after line 1900 of 1951; ask again with start_line 1901 for the rest\.\]$/);
    expect((await tool("read_file", { path: "long.txt", start_line: 1901 })).text.split("\n").slice(0, 2)).toEqual(["1901\trow 1901", "1902\trow 1902"]);
  });
});
