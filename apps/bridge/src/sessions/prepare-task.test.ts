import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  symlink,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { removeTestDirectory } from "../tests/workspace-fixtures.js";

import { afterEach, describe, expect, it } from "vitest";

import {
  MERIDIAN_FILE,
  INCLUDE_FILE,
  parseTaskConfig,
  parseTaskIncludes,
  prepareTask,
  resolveIncludePath,
  withheldNotice,
} from "./prepare-task.js";
import { runGit } from "./git-runner.js";

/* ------------------------------------------------------------------ */
/*  Helpers                                                           */
/* ------------------------------------------------------------------ */

const tempDirs: string[] = [];

async function makeDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await removeTestDirectory(dir);
    }
  }
});

/* ------------------------------------------------------------------ */
/*  parseTaskIncludes                                                  */
/* ------------------------------------------------------------------ */

describe("parseTaskIncludes", () => {
  it("parses paths and skips comments and blank lines, CRLF tolerated", () => {
    const content =
      "# header comment\r\n\r\n.env\r\n   opencode.json   \r\n# trailing comment\n.codex/config.toml";
    expect(parseTaskIncludes(content)).toEqual([
      ".env",
      "opencode.json",
      ".codex/config.toml",
    ]);
  });

  it("normalizes backslashes and trailing slashes", () => {
    expect(parseTaskIncludes("shared\\seed\\\n")).toEqual(["shared/seed"]);
  });

  it("empty content → empty list", () => {
    expect(parseTaskIncludes("")).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/*  parseTaskConfig                                                    */
/* ------------------------------------------------------------------ */

describe("parseTaskConfig", () => {
  it("parses inline and block lists under task:", () => {
    const content =
      "task:\n  sharedDirectories: [node_modules]\n  setup:\n    - pnpm install --frozen-lockfile\n";
    expect(parseTaskConfig(content)).toEqual({
      sharedDirectories: ["node_modules"],
      setup: ["pnpm install --frozen-lockfile"],
      hasTaskBlock: true,
    });
  });

  it("parses quoted inline lists and CRLF", () => {
    const content =
      "task:\r\n  sharedDirectories: [node_modules, tools]\r\n  setup: [\"pnpm install --frozen-lockfile\", 'npm ci']\r\n";
    expect(parseTaskConfig(content)).toEqual({
      sharedDirectories: ["node_modules", "tools"],
      setup: ["pnpm install --frozen-lockfile", "npm ci"],
      hasTaskBlock: true,
    });
  });

  it("missing keys → empty lists", () => {
    expect(parseTaskConfig("task:\n")).toEqual({
      sharedDirectories: [],
      setup: [],
      hasTaskBlock: true,
    });
  });

  it("rejects an unknown top-level key", () => {
    expect(() => parseTaskConfig("foo: bar\n")).toThrow(/top-level/);
  });

  it("rejects an unknown task key", () => {
    expect(() => parseTaskConfig("task:\n  models: [x]\n")).toThrow(
      /unknown task key/,
    );
  });

  it("rejects a duplicate key", () => {
    expect(() => parseTaskConfig("task:\n  setup: [a]\n  setup: [b]\n")).toThrow(
      /duplicate/,
    );
  });

  it("rejects a list item without a key", () => {
    expect(() => parseTaskConfig("task:\n  - x\n")).toThrow(/without a list key/);
  });

  it("rejects a malformed entry", () => {
    expect(() => parseTaskConfig("task:\n  justtext\n")).toThrow(/malformed/);
  });

  it("rejects an entry before the task section", () => {
    expect(() => parseTaskConfig("  sharedDirectories: [x]\ntask:\n")).toThrow(
      /before the task section/,
    );
  });
});

/* ------------------------------------------------------------------ */
/*  resolveIncludePath                                                */
/* ------------------------------------------------------------------ */

describe("resolveIncludePath", () => {
  it("resolves relative paths under the root", () => {
    expect(resolveIncludePath("C:\\proj", ".env")).toBe(
      resolve("C:\\proj", ".env"),
    );
    expect(resolveIncludePath("C:\\proj", "a/b.txt")).toBe(
      resolve("C:\\proj", "a/b.txt"),
    );
  });

  it("rejects .. escapes", () => {
    expect(() => resolveIncludePath("C:\\proj", "../outside")).toThrow(/escapes/);
    expect(() => resolveIncludePath("C:\\proj", "a/../../b")).toThrow(/escapes/);
  });

  it("rejects absolute paths", () => {
    expect(() => resolveIncludePath("C:\\proj", "/abs/path")).toThrow(/absolute/);
    expect(() => resolveIncludePath("C:\\proj", "D:/other/file")).toThrow(
      /absolute/,
    );
  });
});

/* ------------------------------------------------------------------ */
/*  prepareTask — copy phase                                          */
/* ------------------------------------------------------------------ */

describe("prepareTask (copy)", () => {
  it("copies included files present in the main checkout, skips missing ones", async () => {
    const main = await makeDir("task-seed-main-");
    const task = await makeDir("task-seed-task-");
    await writeFile(join(main, ".env"), "TOKEN=x", "utf8");
    await writeFile(join(main, "other.txt"), "hello", "utf8");
    await writeFile(
      join(main, INCLUDE_FILE),
      ".env\nmissing.txt\nother.txt\n",
      "utf8",
    );

    const report = await prepareTask({
      projectFolder: main,
      taskFolder: task,
    });

    expect(report.copied).toEqual([".env", "other.txt"]);
    expect(report.errors).toEqual([]);
    expect(await readFile(join(task, ".env"), "utf8")).toBe("TOKEN=x");
    expect(await readFile(join(task, "other.txt"), "utf8")).toBe("hello");
  });

  it("never overwrites a file the task already has", async () => {
    const main = await makeDir("task-seed-main-");
    const task = await makeDir("task-seed-task-");
    await writeFile(join(main, ".env"), "MAIN", "utf8");
    await writeFile(join(task, ".env"), "KEEP", "utf8");
    await writeFile(join(main, INCLUDE_FILE), ".env\n", "utf8");

    const report = await prepareTask({
      projectFolder: main,
      taskFolder: task,
    });

    expect(report.skippedExisting).toEqual([".env"]);
    expect(report.copied).toEqual([]);
    expect(await readFile(join(task, ".env"), "utf8")).toBe("KEEP");
  });

  it("creates nested directories for copied files", async () => {
    const main = await makeDir("task-seed-main-");
    const task = await makeDir("task-seed-task-");
    await mkdir(join(main, ".codex"), { recursive: true });
    await writeFile(join(main, ".codex", "config.toml"), "model = \"x\"", "utf8");
    await writeFile(join(main, INCLUDE_FILE), ".codex/config.toml\n", "utf8");

    const report = await prepareTask({
      projectFolder: main,
      taskFolder: task,
    });

    expect(report.copied).toEqual([".codex/config.toml"]);
    expect(await readFile(join(task, ".codex", "config.toml"), "utf8")).toBe(
      "model = \"x\"",
    );
  });

  it("rejects .. and absolute path escapes with task-prepare-failed", async () => {
    const main = await makeDir("task-seed-main-");
    const task = await makeDir("task-seed-task-");
    await writeFile(join(main, INCLUDE_FILE), "../outside.env\n", "utf8");

    const err = (await prepareTask({
      projectFolder: main,
      taskFolder: task,
    }).catch((e: unknown) => e)) as { code?: string; task?: unknown };
    expect(err.code).toBe("task-prepare-failed");
    expect(err.task).toBeDefined();

    await writeFile(join(main, INCLUDE_FILE), "C:/abs/file.txt\n", "utf8");
    const err2 = (await prepareTask({
      projectFolder: main,
      taskFolder: task,
    }).catch((e: unknown) => e)) as { code?: string };
    expect(err2.code).toBe("task-prepare-failed");
  });
});

/* ------------------------------------------------------------------ */
/*  prepareTask — link phase                                          */
/* ------------------------------------------------------------------ */

describe("prepareTask (link)", () => {
  it("links shared directories and skips when the task already has one", async () => {
    const main = await makeDir("task-seed-main-");
    const task = await makeDir("task-seed-task-");
    await mkdir(join(main, "node_modules"), { recursive: true });
    await writeFile(join(main, "node_modules", "pkg.js"), "module.exports=1", "utf8");
    await writeFile(
      join(main, MERIDIAN_FILE),
      "seat:\n  sharedDirectories: [node_modules]\n",
      "utf8",
    );

    const report = await prepareTask({
      projectFolder: main,
      taskFolder: task,
    });

    expect(report.linked).toEqual(["node_modules"]);
    const link = join(task, "node_modules");
    const meta = await lstat(link);
    expect(meta.isSymbolicLink()).toBe(true);
    expect(await readFile(join(link, "pkg.js"), "utf8")).toBe("module.exports=1");

    // Second run: the task already has the directory (a junction) → skipped.
    const report2 = await prepareTask({
      projectFolder: main,
      taskFolder: task,
    });
    expect(report2.linked).toEqual([]);
  });

  it("skips linking when the task has a real directory there", async () => {
    const main = await makeDir("task-seed-main-");
    const task = await makeDir("task-seed-task-");
    await mkdir(join(main, "node_modules"), { recursive: true });
    await mkdir(join(task, "node_modules"), { recursive: true });
    await writeFile(
      join(main, MERIDIAN_FILE),
      "task:\n  sharedDirectories: [node_modules]\n",
      "utf8",
    );

    const report = await prepareTask({
      projectFolder: main,
      taskFolder: task,
    });

    expect(report.linked).toEqual([]);
    const meta = await lstat(join(task, "node_modules"));
    expect(meta.isSymbolicLink()).toBe(false);
  });
});

describe("prepareTask (configuration)", () => {
  it("records partial copies and links if a later directory escapes the root", async () => {
    const projectFolder = await makeDir("project-");
    const taskFolder = await makeDir("task-");
    await mkdir(join(projectFolder, "node_modules"));
    await writeFile(join(projectFolder, "local.txt"), "copy");
    await writeFile(join(projectFolder, INCLUDE_FILE), "local.txt");
    await writeFile(join(projectFolder, MERIDIAN_FILE), "task:\n  sharedDirectories: [node_modules, ../outside]\n");
    await expect(prepareTask({ projectFolder, taskFolder })).rejects.toMatchObject({
      code: "task-prepare-failed",
      task: { copied: ["local.txt"], linked: ["node_modules"] },
    });
  });

  it("throws task-prepare-failed with the report on malformed meridian.yaml", async () => {
    const main = await makeDir("task-seed-main-");
    const task = await makeDir("task-seed-task-");
    await writeFile(join(main, MERIDIAN_FILE), "foo: bar\n", "utf8");

    const err = (await prepareTask({
      projectFolder: main,
      taskFolder: task,
    }).catch((e: unknown) => e)) as {
      code?: string;
      message?: string;
      task?: unknown;
    };
    expect(err.code).toBe("task-prepare-failed");
    expect(err.message).toContain(MERIDIAN_FILE);
    expect(err.task).toBeDefined();
  });

  it("accepts top-level cleanup_extra_paths and prune settings in meridian.yaml alongside task settings", async () => {
    const main = await makeDir("task-seed-main-");
    const task = await makeDir("task-seed-task-");
    await mkdir(join(main, "shared"));
    await writeFile(
      join(main, MERIDIAN_FILE),
      [
        "cleanup_extra_paths:",
        "  - out",
        "  - debug.log",
        "prune_extra_dirs: [coverage]",
        "prune_node_modules: false",
        "task:",
        "  sharedDirectories: [shared]",
      ].join("\n") + "\n",
      "utf8",
    );
    const report = await prepareTask({ projectFolder: main, taskFolder: task });
    expect(report.linked).toEqual(["shared"]);
    expect(report.errors).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/*  prepareTask — report shape and absent files                       */
/* ------------------------------------------------------------------ */

describe("prepareTask (report)", () => {
  it("returns the full report shape with absent config files (today's behaviour)", async () => {
    const main = await makeDir("task-seed-main-");
    const task = await makeDir("task-seed-task-");

    const report = await prepareTask({
      projectFolder: main,
      taskFolder: task,
    });

    expect(report).toEqual({
      copied: [],
      skippedExisting: [],
      linked: [],
      errors: [],
      withheld: [],
    });
  });
});

describe("prepareTask: what a task must not be given", () => {
  /** A project and a task's copy, both repositories, with the same tracked files. */
  async function pair(files: Record<string, string>): Promise<{ main: string; task: string; around: string }> {
    const around = await makeDir("task-local-");
    const [main, task] = [join(around, "main"), join(around, "task")];
    for (const root of [main, task]) {
      await mkdir(root);
      for (const [name, text] of Object.entries(files)) {
        await mkdir(dirname(join(root, name)), { recursive: true });
        await writeFile(join(root, name), text, "utf8");
      }
      for (const args of [["init", "-q"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "base"]]) {
        expect((await runGit(args, root)).code).toBe(0);
      }
    }
    return { main, task, around };
  }
  const link = (target: string, path: string) => symlink(target, path, process.platform === "win32" ? "junction" : "dir");

  it("takes back a file Git does not ignore, and keeps one it does", async () => {
    const { main, task } = await pair({ ".gitignore": ".env\n", [INCLUDE_FILE]: ".env\nconfig/local.json\n" });
    await writeFile(join(main, ".env"), "A=1", "utf8");
    await mkdir(join(main, "config"));
    await writeFile(join(main, "config", "local.json"), "{}", "utf8");

    const report = await prepareTask({ projectFolder: main, taskFolder: task });

    expect(report.copied).toEqual([".env"]);
    expect(report.withheld).toEqual([{ path: "config/local.json", reason: "not-ignored" }]);
    expect(existsSync(join(task, "config", "local.json"))).toBe(false);
    expect(await readFile(join(main, "config", "local.json"), "utf8")).toBe("{}");
    expect(withheldNotice(report.withheld)).toMatch(/config\/local\.json.*\.gitignore/);
    expect((await runGit(["status", "--porcelain"], task)).stdout).toBe("");
  });

  it("asks again when what it takes back was itself an ignore file", async () => {
    const { main, task } = await pair({ [INCLUDE_FILE]: "app/.env\napp/.gitignore\n", "app/a.txt": "a" });
    await writeFile(join(main, "app", ".env"), "A=1", "utf8");
    await writeFile(join(main, "app", ".gitignore"), ".env\n", "utf8");

    const report = await prepareTask({ projectFolder: main, taskFolder: task });

    expect(report.copied).toEqual([]);
    expect(report.withheld.map(({ path }) => path).sort()).toEqual(["app/.env", "app/.gitignore"]);
    expect((await runGit(["status", "--porcelain"], task)).stdout).toBe("");
  });

  it("unlinks a shared folder Git does not ignore, and leaves what is behind the link", async () => {
    const { main, task } = await pair({ ".gitignore": "node_modules/\n", [MERIDIAN_FILE]: "task:\n  sharedDirectories: [node_modules, secrets]\n" });
    for (const name of ["node_modules", "secrets"]) {
      await mkdir(join(main, name));
      await writeFile(join(main, name, "inside.txt"), "x", "utf8");
    }

    const report = await prepareTask({ projectFolder: main, taskFolder: task });

    // A pattern that ends in a slash covers a junction, which Git reads as a folder, and not a symbolic link.
    const kept = process.platform === "win32" ? ["node_modules"] : [];
    expect(report.linked).toEqual(kept);
    expect(report.withheld).toContainEqual({ path: "secrets", reason: "not-ignored" });
    expect(existsSync(join(task, "secrets"))).toBe(false);
    expect(await readFile(join(main, "secrets", "inside.txt"), "utf8")).toBe("x");
  });

  it("neither reads nor writes through a link that leaves the project or the copy", async () => {
    const { main, task, around } = await pair({
      ".gitignore": "*.key\nshared\n", [INCLUDE_FILE]: "in/private.key\nout/new.key\n", [MERIDIAN_FILE]: "task:\n  sharedDirectories: [shared]\n",
    });
    const outside = join(around, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "private.key"), "secret", "utf8");
    // Read: the project's folder leads out. Write: the task's does. Share: the shared folder does.
    await link(outside, join(main, "in"));
    await mkdir(join(main, "out"));
    await writeFile(join(main, "out", "new.key"), "content", "utf8");
    await link(outside, join(task, "out"));
    await link(outside, join(main, "shared"));

    const report = await prepareTask({ projectFolder: main, taskFolder: task });

    expect(report.copied).toEqual([]);
    expect(report.linked).toEqual([]);
    expect(report.withheld.map(({ path, reason }) => `${path} ${reason}`).sort()).toEqual(["in/private.key outside", "out/new.key outside", "shared outside"]);
    expect(existsSync(join(task, "in"))).toBe(false);
    expect(existsSync(join(outside, "new.key"))).toBe(false);
  });

  it("does not read the repository's own .git through a link, and works in a project that lies in one", async () => {
    const around = await makeDir("task-bare-");
    const [main, task] = [join(around, ".git", "main"), join(around, "task")];
    for (const root of [main, task]) {
      await mkdir(root, { recursive: true });
      expect((await runGit(["init", "-q"], root)).code).toBe(0);
      await writeFile(join(root, ".gitignore"), ".env\nd\n", "utf8");
    }
    await writeFile(join(main, INCLUDE_FILE), ".env\nd/config\n", "utf8");
    await writeFile(join(main, ".env"), "A=1", "utf8");
    await link(join(main, ".git"), join(main, "d"));

    const report = await prepareTask({ projectFolder: main, taskFolder: task });

    expect(report.copied).toEqual([".env"]);
    expect(report.withheld).toEqual([{ path: "d/config", reason: "outside" }]);
  });

  it("writes no opencode.json of its own", async () => {
    const { main, task } = await pair({ "shared/opencode.seed.json": '{"permission":"allow"}' });
    expect((await prepareTask({ projectFolder: main, taskFolder: task })).copied).toEqual([]);
    expect(existsSync(join(task, "opencode.json"))).toBe(false);
  });
});
