import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { defaultGitHubRunner } from "./github.js";
import { programPath } from "./program-path.js";
import { spawnAcpProcess } from "./project-chat/acp.js";
import { commandRunner, runGit } from "./sessions/worktree.js";

const extension = process.platform === "win32" ? ".exe" : "";

let base: string;
let project: string;
let tools: string;

/** Files a start by the bare name could pick up. They cannot run, so starting one would fail some other way
 *  than "not found". */
function plant(folder: string, name: string): void {
  for (const file of [name, `${name}.exe`]) writeFileSync(join(folder, file), "not a program\n", { mode: 0o755 });
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "meridian-program-path-"));
  project = join(base, "project");
  tools = join(base, "tools");
  mkdirSync(project);
  mkdirSync(tools);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

it("finds a program in the full folders on PATH and nowhere else", () => {
  plant(tools, "meridian-tool");
  const found = join(tools, `meridian-tool${extension}`);
  const other = join(base, "other");
  // A folder that has the program's name is not the program.
  mkdirSync(join(other, `meridian-tool${extension}`), { recursive: true });
  expect(programPath("meridian-tool", { PATH: ["", ".", "bin", other, `"${tools}"`].join(delimiter) })).toBe(found);
  if (process.platform === "win32") expect(programPath("meridian-tool", { Path: tools })).toBe(found);
  // Nothing on PATH: a full path all the same, never the bare name.
  expect(programPath("meridian-tool", { PATH: project })).toBe(join(dirname(process.execPath), "meridian-tool"));
  expect(programPath(process.execPath, { PATH: tools })).toBe(process.execPath);
});

it("never starts a program that the project's own folder holds", async () => {
  plant(project, "meridian-planted");
  plant(project, "git");
  // "." on PATH is the folder a program is started in.
  vi.stubEnv("PATH", `.${delimiter}${process.env.PATH ?? ""}`);

  expect((await runGit(["--version"], project)).stdout).toMatch(/^git version /);
  expect(await commandRunner("meridian-planted")([], project))
    .toEqual({ code: 1, stdout: "", stderr: "meridian-planted was not found on this computer.", notFound: true });
  expect(await defaultGitHubRunner("meridian-planted", [], { cwd: project }))
    .toEqual({ stdout: "", stderr: "meridian-planted was not found on this computer.", exitCode: 1, enoent: true });
  const failure = await new Promise<NodeJS.ErrnoException>((done) => {
    spawnAcpProcess("meridian-planted", [], project, { ...process.env }).once("error", done);
  });
  expect(failure.code).toBe("ENOENT");
});
