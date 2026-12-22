import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { removeTestDirectory } from "../tests/workspace-fixtures.js";

import { afterEach, describe, expect, it } from "vitest";

import {
  MERIDIAN_FILE,
  OPENCODE_SEED_PATH,
  INCLUDE_FILE,
  meridianOpencodeSeedPath,
  parseTaskConfig,
  parseTaskIncludes,
  prepareTask,
  readOpencodeSeed,
  resolveIncludePath,
} from "./prepare-task.js";

/* ------------------------------------------------------------------ */
/*  Helpers                                                           */
/* ------------------------------------------------------------------ */

const SEED_CONTENT = '{"schema":"https://opencode.ai/config.json","model":"example-local/qwen9.9-11b"}';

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
    });
  });
});

describe("prepareTask (opencode fallback)", () => {
  async function writeProjectSeed(
    projectFolder: string,
    content = SEED_CONTENT,
  ): Promise<string> {
    const seedPath = resolve(projectFolder, OPENCODE_SEED_PATH);
    await mkdir(dirname(seedPath), { recursive: true });
    await writeFile(seedPath, content, "utf8");
    return seedPath;
  }

  async function withUnrelatedCwd<T>(fn: () => Promise<T>): Promise<T> {
    const elsewhere = await makeDir("task-seed-cwd-");
    const prev = process.cwd();
    process.chdir(elsewhere);
    try {
      return await fn();
    } finally {
      process.chdir(prev);
    }
  }

  it("reads the seed from projectFolder even when process cwd is elsewhere", async () => {
    const main = await makeDir("task-seed-main-");
    const task = await makeDir("task-seed-task-");
    await writeProjectSeed(main);

    const report = await withUnrelatedCwd(() =>
      prepareTask({
        projectFolder: main,
        taskFolder: task,
        harness: "opencode",
      }),
    );

    expect(report.copied).toEqual(["opencode.json"]);
    expect(await readFile(join(task, "opencode.json"), "utf8")).toBe(SEED_CONTENT);
  });

  it("seeds opencode.json from the shared seed when the main checkout lacks one", async () => {
    const main = await makeDir("task-seed-main-");
    const task = await makeDir("task-seed-task-");
    await writeProjectSeed(main);

    const report = await prepareTask({
      projectFolder: main,
      taskFolder: task,
      harness: "opencode",
    });

    expect(report.copied).toEqual(["opencode.json"]);
    expect(await readFile(join(task, "opencode.json"), "utf8")).toBe(SEED_CONTENT);
  });

  it("does not seed for a non-opencode harness", async () => {
    const main = await makeDir("task-seed-main-");
    const task = await makeDir("task-seed-task-");
    await writeProjectSeed(main);

    const report = await prepareTask({
      projectFolder: main,
      taskFolder: task,
      harness: "claude",
    });

    expect(report.copied).toEqual([]);
    expect(existsSync(join(task, "opencode.json"))).toBe(false);
  });

  it("does not overwrite an opencode.json the task already has", async () => {
    const main = await makeDir("task-seed-main-");
    const task = await makeDir("task-seed-task-");
    await writeProjectSeed(main);
    await writeFile(join(task, "opencode.json"), '{"task":true}', "utf8");

    const report = await prepareTask({
      projectFolder: main,
      taskFolder: task,
      harness: "opencode",
    });

    expect(report.copied).toEqual([]);
    expect(await readFile(join(task, "opencode.json"), "utf8")).toBe(
      '{"task":true}',
    );
  });

  it("does not seed when the project root already has opencode.json", async () => {
    const main = await makeDir("task-seed-main-");
    const task = await makeDir("task-seed-task-");
    await writeProjectSeed(main);
    await writeFile(join(main, "opencode.json"), '{"main":true}', "utf8");

    const report = await prepareTask({
      projectFolder: main,
      taskFolder: task,
      harness: "opencode",
    });

    expect(report.copied).toEqual([]);
    expect(existsSync(join(task, "opencode.json"))).toBe(false);
  });

  it("copies the main checkout opencode.json via .seatinclude instead of seeding", async () => {
    const main = await makeDir("task-seed-main-");
    const task = await makeDir("task-seed-task-");
    await writeProjectSeed(main);
    await writeFile(join(main, "opencode.json"), '{"main":true}', "utf8");
    await writeFile(join(main, INCLUDE_FILE), "opencode.json\n", "utf8");

    const report = await prepareTask({
      projectFolder: main,
      taskFolder: task,
      harness: "opencode",
    });

    expect(report.copied).toEqual(["opencode.json"]);
    expect(await readFile(join(task, "opencode.json"), "utf8")).toBe(
      '{"main":true}',
    );
  });

  it("falls back to Meridian's own seed when the project has none", async () => {
    const main = await makeDir("task-seed-main-");
    const task = await makeDir("task-seed-task-");
    const expected = await readFile(meridianOpencodeSeedPath(), "utf8");

    const report = await prepareTask({
      projectFolder: main,
      taskFolder: task,
      harness: "opencode",
    });

    expect(report.copied).toEqual(["opencode.json"]);
    expect(await readFile(join(task, "opencode.json"), "utf8")).toBe(expected);
  });

  it("skips silently when neither the project nor Meridian has a seed", async () => {
    const main = await makeDir("task-seed-main-");
    const task = await makeDir("task-seed-task-");
    const emptyRoot = await makeDir("task-seed-meridian-");
    const missingMeridianSeed = resolve(emptyRoot, OPENCODE_SEED_PATH);

    const report = await prepareTask({
      projectFolder: main,
      taskFolder: task,
      harness: "opencode",
      meridianSeedPath: missingMeridianSeed,
    });

    expect(report.errors).toEqual([]);
    expect(report.copied).toEqual([]);
    expect(existsSync(join(task, "opencode.json"))).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/*  readOpencodeSeed                                                   */
/* ------------------------------------------------------------------ */

describe("readOpencodeSeed", () => {
  it("prefers the project's own seed over Meridian's", async () => {
    const project = await makeDir("seed-resolve-proj-");
    const seedPath = resolve(project, OPENCODE_SEED_PATH);
    await mkdir(dirname(seedPath), { recursive: true });
    await writeFile(seedPath, SEED_CONTENT, "utf8");

    expect(await readOpencodeSeed(project)).toBe(SEED_CONTENT);
  });

  it("falls back to Meridian's file when the project has none", async () => {
    const project = await makeDir("seed-resolve-proj-");

    expect(await readOpencodeSeed(project)).toBe(
      await readFile(meridianOpencodeSeedPath(), "utf8"),
    );
  });

  it("returns null when neither candidate exists", async () => {
    const project = await makeDir("seed-resolve-proj-");
    const emptyRoot = await makeDir("seed-resolve-empty-");

    expect(
      await readOpencodeSeed(
        project,
        resolve(emptyRoot, OPENCODE_SEED_PATH),
      ),
    ).toBe(null);
  });
});
