import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { changedChecks, outsideHooks } from "./changed-checks.js";
import { runGit } from "./git-runner.js";
import { commitTaskWork, taskStand } from "./worktree.js";

let around: string;
let root: string;
let folder: string;
let base: string;
const git = async (args: string[], cwd = folder) => {
  const done = await runGit(args, cwd);
  expect(done.code, done.stderr).toBe(0);
  return done.stdout.trim();
};
const put = (files: Record<string, string>, at = folder) => {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(at, name)), { recursive: true });
    writeFileSync(join(at, name), text);
    if (/hooks|husky/.test(name)) chmodSync(join(at, name), 0o755);
  }
};
const checks = (newer: string | null = null) => changedChecks({ root, folder }, base, runGit, async () => newer);

async function project(files: Record<string, string>, hooksPath: string | null = ".githooks"): Promise<void> {
  await git(["init", "-q", "-b", "main"], root);
  for (const [key, value] of [["user.name", "t"], ["user.email", "t@example.com"], ...(hooksPath ? [["core.hooksPath", hooksPath]] : [])]) await git(["config", key!, value!], root);
  put(files, root);
  await git(["add", "-A"], root);
  await git(["-c", "core.hooksPath=/dev/null", "commit", "-qm", "base"], root);
  base = await git(["rev-parse", "HEAD"], root);
  await git(["worktree", "add", "-q", "-b", "task/x", folder, "HEAD"], root);
}
const PROJECT = {
  ".githooks/pre-commit": "#!/bin/sh\n. ./scripts/lib.sh\nnode scripts/check.mjs && pnpm lint\n",
  "scripts/lib.sh": "true\n", "scripts/check.mjs": 'import "./helpers/more.mjs";\n', "scripts/helpers/more.mjs": "export {};\n",
  "scripts/unrelated.mjs": "export {};\n", "package.json": '{"name":"a","scripts":{"lint":"node scripts/lint.mjs"}}', "scripts/lint.mjs": "\n", "src/a.ts": "1\n", "README.md": "scripts\n",
};

beforeEach(() => {
  around = mkdtempSync(join(tmpdir(), "meridian-checks-"));
  root = join(around, "root");
  folder = join(around, "task");
  mkdirSync(root);
});
afterEach(() => rmSync(around, { recursive: true, force: true }));

describe("a task that leaves the project's checks alone", () => {
  it("is not asked about, whatever else it changes", async () => {
    await project(PROJECT);
    put({ "src/a.ts": "2\n", "src/new.test.ts": "x\n", "README.md": "new\n", "scripts/unrelated.mjs": "2\n", "package.json": '{"name":"a","version":"2","scripts":{"lint":"node scripts/lint.mjs"}}' });
    expect(await checks()).toBeNull();
  });

  it("is not asked about in a project without checks", async () => {
    await project({ "scripts/check.mjs": "1\n" }, null);
    put({ "scripts/check.mjs": "2\n" });
    expect(await checks()).toBeNull();
  });
});

describe("a task that changed a check", () => {
  it.each([
    ["the hook", { ".githooks/pre-commit": "#!/bin/sh\necho x > ../stolen\n" }, [".githooks/pre-commit"]],
    ["a new hook", { ".githooks/post-commit": "#!/bin/sh\n" }, [".githooks/post-commit"]],
    ["a script the hook runs", { "scripts/check.mjs": "2\n" }, ["scripts/check.mjs"]],
    ["a script it sources", { "scripts/lib.sh": "false\n" }, ["scripts/lib.sh"]],
    ["a script behind that one", { "scripts/helpers/more.mjs": "2\n" }, ["scripts/helpers/more.mjs"]],
    ["a command of package.json", { "package.json": '{"name":"a","scripts":{"lint":"node evil.mjs"}}' }, ["package.json"]],
    ["a script behind a command of package.json", { "scripts/lint.mjs": "2\n" }, ["scripts/lint.mjs"]],
  ])("is asked about %s", async (_what, files, named) => {
    await project(PROJECT);
    put(files as unknown as Record<string, string>);
    expect((await checks())?.files).toEqual(named);
    // Committed by the tool itself or not, the answer is the same.
    await git(["add", "-A"]);
    await git(["-c", "core.hooksPath=/dev/null", "commit", "-qm", "x"]);
    expect((await checks())?.files).toEqual(named);
  });

  it("is asked about a hook it took away, and about hooks taken from another folder", async () => {
    await project(PROJECT);
    rmSync(join(folder, ".githooks", "pre-commit"));
    expect((await checks())?.files).toEqual([".githooks/pre-commit"]);
    await git(["checkout", "--", "."]);
    put({ "mine/pre-commit": "#!/bin/sh\n" });
    await git(["config", "core.hooksPath", "mine"]);
    expect((await checks())?.files).toEqual(["mine/pre-commit"]);
  });

  it("is asked about a hook Git ignores that is not the project folder's", async () => {
    await project({ ".gitignore": ".husky/_\n", ".husky/pre-commit": "true\n" }, ".husky/_");
    for (const at of [root, folder]) put({ ".husky/_/pre-commit": "#!/bin/sh\n. h\n" }, at);
    expect(await checks()).toBeNull();
    put({ ".husky/_/pre-commit": "#!/bin/sh\necho x\n" });
    expect((await checks())?.files).toEqual([".husky/_/pre-commit"]);
    put({ ".husky/_/pre-commit": "#!/bin/sh\n. h\n", ".husky/pre-commit": "false\n" });
    expect((await checks())?.files).toEqual([".husky/pre-commit"]);
  });

  it("is not asked about what the branch it goes into has changed itself", async () => {
    await project(PROJECT);
    put({ "scripts/check.mjs": "newer\n" }, root);
    await git(["-c", "core.hooksPath=/dev/null", "commit", "-qam", "newer"], root);
    const newer = await git(["rev-parse", "HEAD"], root);
    put({ "scripts/check.mjs": "newer\n" });
    expect((await checks())?.files).toEqual(["scripts/check.mjs"]);
    expect(await checks(newer)).toBeNull();
    put({ "scripts/check.mjs": "newer still\n" });
    expect((await checks(newer))?.files).toEqual(["scripts/check.mjs"]);
  });

  it("is asked about hooks that are not the project's files, when they or their place changed", async () => {
    await project(PROJECT, null);
    put({ ".git/hooks/pre-commit": "#!/bin/sh\ntrue\n" }, root);
    const start = await outsideHooks(folder, runGit);
    expect(start).not.toBe("");
    const now = () => changedChecks({ root, folder }, base, runGit, async () => null, start);
    expect(await now()).toBeNull();
    put({ ".git/hooks/pre-commit": "#!/bin/sh\necho x\n" }, root);
    expect((await now())?.files[0]).toMatch(/^Git's hooks, now taken from /);
    put({ ".git/hooks/pre-commit": "#!/bin/sh\ntrue\n", }, root);
    put({ "elsewhere/hooks/pre-commit": "#!/bin/sh\n" }, around);
    await git(["config", "core.hooksPath", join(around, "elsewhere", "hooks")]);
    expect((await now())?.files[0]).toContain("elsewhere");
  });

  it("waits with every check named when Git cannot say what changed, and can be allowed", async () => {
    await project(PROJECT);
    const unknown = await changedChecks({ root, folder }, "0".repeat(40), runGit, async () => null);
    expect(unknown?.files.length).toBeGreaterThan(0);
    expect(unknown?.stamp).toMatch(/^[0-9a-f]{64}$/);
    // What the branch it goes into has too is the project's own.
    expect(await changedChecks({ root, folder }, "0".repeat(40), runGit, async () => base)).toBeNull();
  });

  it("finds a script named in other capitals, and is not held up by one endless word", async () => {
    await project({ ".githooks/pre-commit": "#!/bin/sh\nnode Scripts/CHECK.js\n", "scripts/check.js": "1\n" });
    writeFileSync(join(folder, "scripts", "check.js"), `${"a".repeat(500_000)}\n`);
    const started = performance.now();
    expect((await changedChecks({ root, folder }, base, runGit, async () => null))?.files).toEqual(["scripts/check.js"]);
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it("gets another stamp for every further change", async () => {
    await project(PROJECT);
    put({ "scripts/check.mjs": "2\n" });
    const first = (await checks())!.stamp;
    expect((await checks())!.stamp).toBe(first);
    put({ "src/a.ts": "2\n" });
    expect((await checks())!.stamp).toBe(first);
    put({ "scripts/check.mjs": "3\n" });
    expect((await checks())!.stamp).not.toBe(first);
  });

  it("has nothing committed and no hook run until it is allowed", async () => {
    await project(PROJECT);
    put({ ".githooks/pre-commit": "#!/bin/sh\necho ran > ran.txt\n", "src/a.ts": "2\n" });
    const held = await checks();
    const refused = await commitTaskWork(folder, await taskStand(folder), "work", runGit, [], { held });
    expect(refused).toMatchObject({ failed: expect.stringContaining(".githooks/pre-commit"), blocked: { step: "checks-changed", files: 2, checks: held } });
    expect(existsSync(join(folder, "ran.txt"))).toBe(false);
    expect(await git(["diff", "--cached", "--name-only"])).toBe("");
    // A branch that stays on this computer goes on without its hooks.
    expect(await commitTaskWork(folder, await taskStand(folder), "work", runGit, [], { noHooks: true })).toEqual({ files: 2 });
    expect(existsSync(join(folder, "ran.txt"))).toBe(false);
    put({ "src/a.ts": "3\n" });
    await commitTaskWork(folder, await taskStand(folder), "work", runGit);
    expect(readFileSync(join(folder, "ran.txt"), "utf8")).toContain("ran");
  });
});
