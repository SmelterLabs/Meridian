import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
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

  it("says which check leads to each file", async () => {
    await project(PROJECT);
    put({
      ".githooks/pre-commit": "#!/bin/sh\n. ./scripts/lib.sh\nnode scripts/check.mjs && pnpm lint\n# more\n", "scripts/helpers/more.mjs": "2\n", "scripts/lint.mjs": "2\n",
      "package.json": '{"name":"a","scripts":{"lint":"node scripts/lint.mjs --fix"}}',
    });
    const held = await checks();
    expect(held?.files).toEqual([".githooks/pre-commit", "package.json", "scripts/helpers/more.mjs", "scripts/lint.mjs"]);
    expect(held?.lines).toEqual([
      ".githooks/pre-commit (in the folder Git runs its checks from)",
      'pre-commit -> pnpm lint -> package.json (the "lint" script was changed)',
      "pre-commit -> scripts/check.mjs -> scripts/helpers/more.mjs",
      "pre-commit -> pnpm lint -> scripts/lint.mjs",
    ]);
  });

  it("has nothing committed and no hook run until it is allowed", async () => {
    await project(PROJECT);
    put({ ".githooks/pre-commit": "#!/bin/sh\necho ran > ran.txt\n", "src/a.ts": "2\n" });
    const held = await checks();
    const refused = await commitTaskWork(folder, await taskStand(folder), "work", runGit, [], { held });
    expect(refused).toMatchObject({ failed: expect.stringContaining(".githooks/pre-commit"), blocked: { step: "checks-changed", files: 2, output: ".githooks/pre-commit (in the folder Git runs its checks from)", checks: { files: held!.files, stamp: held!.stamp } } });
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

describe("the package scripts a check runs", () => {
  const pkg = (scripts: Record<string, string>, more: Record<string, unknown> = {}) => JSON.stringify({ name: "a", scripts, ...more });
  const SCRIPTS = { gate: "node scripts/gate.mjs", "review:ui": "node scripts/review-ui.mjs" };
  const FILES = { "scripts/gate.mjs": "1\n", "scripts/review-ui.mjs": "1\n", "scripts/other.mjs": "1\n" };
  const hook = (line: string) => ({ ".githooks/pre-push": `#!/bin/sh\n${line}\n` });

  it("follows the script a hook runs, and not one it does not run", async () => {
    await project({ ...hook("pnpm gate --quick"), "package.json": pkg(SCRIPTS), ...FILES });
    put({ "scripts/review-ui.mjs": "2\n", "package.json": pkg({ ...SCRIPTS, "review:ui": "node scripts/review-ui.mjs --all", shots: "node scripts/other.mjs" }), "scripts/other.mjs": "2\n" });
    expect(await checks()).toBeNull();
    put({ "scripts/gate.mjs": "2\n" });
    expect((await checks())?.lines).toEqual(["pre-push -> pnpm gate -> scripts/gate.mjs"]);
  });

  it("is asked about a script a check runs that was changed, added or taken away", async () => {
    await project({ ...hook("npm run gate && npm test"), "package.json": pkg(SCRIPTS), ...FILES });
    put({ "package.json": pkg({ ...SCRIPTS, gate: "node scripts/gate.mjs; node scripts/other.mjs" }) });
    expect((await checks())?.lines).toEqual(['pre-push -> npm run gate -> package.json (the "gate" script was changed)']);
    put({ "package.json": pkg({ "review:ui": SCRIPTS["review:ui"] }) });
    expect((await checks())?.lines).toEqual(['pre-push -> npm run gate -> package.json (the "gate" script was removed)']);
    put({ "package.json": pkg({ ...SCRIPTS, test: "node scripts/other.mjs" }) });
    expect((await checks())?.lines).toEqual(['pre-push -> npm test -> package.json (the "test" script was added)']);
    put({ "package.json": pkg({ ...SCRIPTS, pregate: "node scripts/other.mjs" }) });
    expect((await checks())?.lines).toEqual(['pre-push -> npm run gate -> pregate (runs with gate) -> package.json (the "pregate" script was added)']);
  });

  it("follows pre and post scripts, and the scripts a script runs in turn", async () => {
    const scripts = { gate: "pnpm run inner && yarn deep", pregate: "node scripts/before.mjs", postgate: "node scripts/after.mjs", inner: "node scripts/inner.mjs", deep: "bun run deeper", deeper: "node scripts/deeper.mjs", aside: "node scripts/aside.mjs" };
    const files = { "scripts/before.mjs": "1\n", "scripts/after.mjs": "1\n", "scripts/inner.mjs": "1\n", "scripts/deeper.mjs": "1\n", "scripts/aside.mjs": "1\n" };
    await project({ ...hook("pnpm gate"), "package.json": pkg(scripts), ...files });
    put(Object.fromEntries(Object.keys(files).map((name) => [name, "2\n"])));
    expect((await checks())?.lines).toEqual([
      "pre-push -> pnpm gate -> postgate (runs with gate) -> scripts/after.mjs",
      "pre-push -> pnpm gate -> pregate (runs with gate) -> scripts/before.mjs",
      "pre-push -> pnpm gate -> yarn deep -> bun run deeper -> scripts/deeper.mjs",
      "pre-push -> pnpm gate -> pnpm run inner -> scripts/inner.mjs",
    ]);
  });

  it("follows a script of the package a workspace form picks", async () => {
    const inner = (name: string) => JSON.stringify({ name, scripts: { test: "node check.mjs", other: "node other.mjs" } });
    const packages = ["apps/ui", "apps/api", "apps/web", "tools", "apps/d"];
    await project({
      ...hook('pnpm --filter @x/ui test\npnpm -C apps/api run test\nnpm --workspace apps/web run test\nyarn --cwd tools test\npnpm --dir=apps/d test'),
      "package.json": pkg({ test: "node scripts/root.mjs" }), "scripts/root.mjs": "1\n", "apps/none/package.json": inner("@x/none"), "apps/none/check.mjs": "1\n",
      ...Object.fromEntries(packages.flatMap((dir) => [[`${dir}/package.json`, inner(`@x/${dir.split("/").pop()}`)], [`${dir}/check.mjs`, "1\n"], [`${dir}/other.mjs`, "1\n"]])),
    });
    put({ "scripts/root.mjs": "2\n", "apps/none/check.mjs": "2\n", ...Object.fromEntries(packages.map((dir) => [`${dir}/other.mjs`, "2\n"])) });
    expect(await checks()).toBeNull();
    put(Object.fromEntries(packages.map((dir) => [`${dir}/check.mjs`, "2\n"])));
    expect((await checks())?.lines).toEqual([
      "pre-push -> pnpm -C apps/api run test [apps/api] -> apps/api/check.mjs",
      "pre-push -> pnpm --dir=apps/d test [apps/d] -> apps/d/check.mjs",
      "pre-push -> pnpm --filter @x/ui test [apps/ui] -> apps/ui/check.mjs",
      "pre-push -> npm --workspace apps/web run test [apps/web] -> apps/web/check.mjs",
      "pre-push -> yarn --cwd tools test [tools] -> tools/check.mjs",
    ]);
    // A package given another's name would be picked in its place.
    await git(["checkout", "--", "."]);
    put({ "apps/none/package.json": inner("@x/ui") });
    expect((await checks())?.files).toEqual(["apps/none/package.json"]);
  });

  it.each([
    ["a pattern", 'npx run-s "lint:*"'],
    ["a name from a variable", 'pnpm run "$STEP"'],
    ["a runner Meridian does not read", "turbo run build"],
    ["an option Meridian does not know", "pnpm --some-option gate"],
    ["a package manager named with nothing readable after it", "run_with pnpm,"],
    ["every package's scripts", "yarn workspaces foreach run gate"],
  ])("takes every script of the package when what runs is %s", async (_what, line) => {
    await project({ ...hook(line), "package.json": pkg(SCRIPTS), ...FILES });
    put({ "scripts/review-ui.mjs": "2\n" });
    const held = await checks();
    expect(held?.files).toEqual(["scripts/review-ui.mjs"]);
    expect(held?.lines[0]).toContain("cannot be read, so every script of package.json counts");
    await git(["checkout", "--", "."]);
    put({ "package.json": pkg({ ...SCRIPTS, shots: "node scripts/other.mjs" }) });
    expect((await checks())?.files).toEqual(["package.json"]);
  });

  it("reads the commands a program hands over as plain strings, and takes every script when they are not plain", async () => {
    const program = (call: string) => ({ ".githooks/pre-push": "#!/bin/sh\nnode scripts/run.mjs\n", "scripts/run.mjs": `import { spawn } from "node:child_process";\n${call}\n` });
    await project({ ...program("const steps = [{ name: 'gate', command: 'pnpm', args: ['gate', '--quick'] }];\nif (step.command === 'pnpm') spawn(process.execPath, [js, ...step.args]);\nexecSync('npm run lint');"), "package.json": pkg({ ...SCRIPTS, lint: "node scripts/other.mjs" }), ...FILES });
    put({ "scripts/review-ui.mjs": "2\n" });
    expect(await checks()).toBeNull();
    put({ "scripts/gate.mjs": "2\n", "scripts/other.mjs": "2\n" });
    expect((await checks())?.lines).toEqual(["pre-push -> scripts/run.mjs -> pnpm gate -> scripts/gate.mjs", "pre-push -> scripts/run.mjs -> npm run lint -> scripts/other.mjs"]);
    for (const call of ["spawn('pnpm', args);", "spawn('pnpm', ['run', name]);", "execSync(`pnpm run ${name}`);", "execSync('pnpm run ' + name);", "spawn(win ? 'pnpm.cmd' : 'pnpm', ['gate']);"]) {
      await git(["checkout", "--", "."]);
      put({ ...program(call), "scripts/review-ui.mjs": "2\n" });
      expect((await checks())?.files, call).toEqual(["scripts/review-ui.mjs", "scripts/run.mjs"]);
    }
  });

  it("does not follow a file a shell script names only in a comment", async () => {
    await project({ ...hook("# The sweep is scripts/review-ui.mjs, run by hand with pnpm review:ui.\n  # npm run review:ui\npnpm gate"), "package.json": pkg(SCRIPTS), ...FILES });
    put({ "scripts/review-ui.mjs": "2\n" });
    expect(await checks()).toBeNull();
  });

  it("follows the settings of lint-staged and husky when a check runs them", async () => {
    const staged = { "lint-staged": { "*.ts": ["node scripts/format.mjs", "pnpm run types"] } };
    const scripts = { ...SCRIPTS, types: "node scripts/types.mjs" };
    const files = { ...FILES, "scripts/format.mjs": "1\n", "scripts/types.mjs": "1\n", ".husky/pre-commit": "npx lint-staged\n" };
    await project({ "package.json": pkg(scripts, staged), ...files }, ".husky");
    put({ "scripts/review-ui.mjs": "2\n", "package.json": pkg({ ...scripts, shots: "node scripts/other.mjs" }, staged) });
    expect(await checks()).toBeNull();
    put({ "scripts/format.mjs": "2\n", "scripts/types.mjs": "2\n" });
    expect((await checks())?.lines).toEqual([
      'pre-commit -> lint-staged -> "lint-staged" in package.json -> scripts/format.mjs',
      'pre-commit -> lint-staged -> "lint-staged" in package.json -> pnpm run types -> scripts/types.mjs',
    ]);
    await git(["checkout", "--", "."]);
    put({ "package.json": pkg(scripts, { "lint-staged": { "*.ts": "node scripts/other.mjs" } }) });
    expect((await checks())?.lines).toEqual(['pre-commit -> lint-staged -> package.json (its "lint-staged" settings changed)']);
  });

  it("follows a lint-staged settings file, and the hooks husky keeps in package.json", async () => {
    await project({ ".githooks/pre-commit": "#!/bin/sh\nnpx lint-staged\nnpx husky-run pre-commit\n", ".lintstagedrc.json": '{"*.ts":["pnpm gate"]}', "package.json": pkg(SCRIPTS, { husky: { hooks: { "pre-commit": "node scripts/other.mjs" } } }), ...FILES });
    put({ "scripts/review-ui.mjs": "2\n" });
    expect(await checks()).toBeNull();
    put({ "scripts/gate.mjs": "2\n", "scripts/other.mjs": "2\n" });
    expect((await checks())?.lines).toEqual([".lintstagedrc.json -> pnpm gate -> scripts/gate.mjs", 'pre-commit -> husky-run pre-commit -> "husky" in package.json -> scripts/other.mjs']);
  });
});

describe("this repository's own checks", () => {
  const top = resolve(import.meta.dirname, "../../../..");
  const own = async () => {
    const tracked = (await runGit(["ls-files", "-z", "--", ".githooks", "scripts", "shared", "package.json", "*/package.json", "pnpm-workspace.yaml"], top)).stdout.split("\0").filter(Boolean);
    await project(Object.fromEntries(tracked.map((name) => [name, readFileSync(join(top, name), "utf8")])));
  };
  const edited = (name: string, from: string, to: string) => {
    const now = readFileSync(join(folder, name), "utf8");
    expect(now, name).toContain(from);
    return { [name]: now.replace(from, to) };
  };

  it("does not hold a task that changed only scripts/review-ui-fixtures.mjs", async () => {
    await own();
    put({ "scripts/review-ui-fixtures.mjs": `${readFileSync(join(folder, "scripts/review-ui-fixtures.mjs"), "utf8")}\n// changed\n` });
    expect(await checks()).toBeNull();
  });

  it("does not hold a task that changed the screenshot sweep, or a script no check runs", async () => {
    await own();
    put({ "scripts/review-ui.mjs": "// changed\n", "scripts/review-ui-fixtures.mjs": "// changed\n", "scripts/sign-in.mjs": "// changed\n" });
    put({ ...edited("package.json", '"node scripts/review-ui.mjs"', '"node scripts/review-ui.mjs --all"'), ...edited("apps/ui/package.json", '"dev": "vite"', '"dev": "vite --open"') });
    expect((await checks())?.lines).toBeUndefined();
  });

  it.each([
    ["the gate", () => ({ "scripts/gate.mjs": "// changed\n" }), "pre-push -> scripts/gate.mjs"],
    ["a hook", () => edited(".githooks/pre-push", "zero=", "zero_=1; zero="), ".githooks/pre-push (in the folder Git runs its checks from)"],
    ["the script the hooks run", () => ({ "scripts/check_private_terms.py": "# changed\n" }), "commit-msg -> scripts/check_private_terms.py"],
    ["the test-capacity helper the gate imports", () => ({ "shared/test-capacity.mjs": "// changed\n" }), "pre-push -> scripts/gate.mjs -> shared/test-capacity.mjs"],
    ["the compiler script the gate typechecks with", () => ({ "scripts/tsc.mjs": "// changed\n" }), "pre-push -> scripts/gate.mjs -> scripts/tsc.mjs"],
    ["the build comparison the gate runs", () => ({ "scripts/emit-parity.mjs": "// changed\n" }), "pre-push -> scripts/gate.mjs -> scripts/emit-parity.mjs"],
    ["a script of the package the gate picks", () => edited("apps/ui/package.json", '"vitest run"', '"node x.mjs"'), 'pre-push -> scripts/gate.mjs -> pnpm --filter @meridian/ui test [apps/ui] -> apps/ui/package.json (the "test" script was changed)'],
  ])("holds a task that changed %s", async (_what, change, line) => {
    await own();
    put(change());
    expect((await checks())?.lines).toEqual([line]);
  });
});
