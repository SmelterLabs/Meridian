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
    expect((await use("read_file", { path: "ignored.txt" })).text).toMatch(/\[Cut here: 10002 more characters\./);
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
  expect((by[2]!.result as { tools: unknown[] }).tools).toHaveLength(7);
  expect(by[3]).toMatchObject({ error: { code: -32601 } });
  expect(by[4]).toMatchObject({ result: { isError: false, content: [{ type: "text", text: "1\tone" }] } });
  expect(by[5]).toMatchObject({ result: { isError: true } });
});
