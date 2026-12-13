import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DEFAULT_CLAUDE_MODEL } from "./model-defaults-policy.js";
import type { ModelFleetSnapshot } from "./model-fleet-types.js";
import { patchProjectSettings, projectEffort, projectModel, readProjectSettings } from "./project-settings.js";
import { RegistryWriter } from "./registry-writer.js";
import { createSessionWorktree } from "./sessions/worktree.js";

let dir: string;
let path: string;
const accounts = { getAccounts: async () => [] };

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "project-settings-"));
  path = join(dir, "projects.json");
  await writeFile(path, JSON.stringify([{ key: "sample", folder: dir, pinned: true, extension: { keep: true } }]));
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

it("uses live models and efforts, falling back within the CLI if a model disappears", async () => {
  const primary = { model: "current", effort: "medium" };
  const live = ["current", "new"].map(id => ({ id, label: id, efforts: ["medium", "high"] }));
  const fleet = {
    defaults: { codex: primary },
    harnesses: { codex: { models: live } },
  } as unknown as ModelFleetSnapshot;
  const models = [{ id: "claude:" + DEFAULT_CLAUDE_MODEL, label: "Claude" },
    ...live.map(m => ({ id: "codex:" + m.id, label: m.label }))];
  const writer = new RegistryWriter(path);
  const patch = (task: unknown) => patchProjectSettings(writer, "sample", { task }, accounts, { snapshot: async () => fleet });
  await patch({ cli: "codex" });
  const inherited = (await readProjectSettings(path, "sample")).task;
  expect(projectModel(inherited, models, fleet)).toBe("codex:current");
  expect(projectEffort(inherited, "codex:current", fleet)).toBe("medium");
  await expect(patch({ model: "codex:new", effort: "max" })).rejects.toThrow("Effort");
  const { task } = await patch({ model: "codex:new", effort: "high" });
  expect(projectModel(task, models, fleet)).toBe("codex:new");
  expect(projectEffort(task, "codex:new", fleet)).toBe("high");
  expect(projectEffort({ effort: "high" }, "codex:new", fleet)).toBe("high");
  expect(projectEffort(task, models[0]!.id, fleet)).toBeUndefined();
  expect(projectModel(task, models.slice(0, 2), fleet)).toBe("codex:current");
  expect((await patch({ model: null, effort: null })).task).toEqual(inherited);
  expect(projectModel((await patch(null)).task, models, fleet)).toBe(models[0]!.id);
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual([{ key: "sample", folder: dir, pinned: true, extension: { keep: true } }]);
});

it("leaves the previous overrides intact when atomic replacement fails", async () => {
  await patchProjectSettings(new RegistryWriter(path), "sample", { reviewLane: "standard" }, accounts);
  const before = await readFile(path, "utf8");
  const writer = new RegistryWriter(path, { rename: async () => { throw new Error("disk full"); } });
  await expect(patchProjectSettings(writer, "sample", { reviewLane: "fast" }, accounts)).rejects.toThrow("disk full");
  expect(await readFile(path, "utf8")).toBe(before);
  expect((await readdir(dir)).sort()).toEqual(["projects.json", "projects.json.bak"]);
});

it("refuses an unknown base without creating a worktree from HEAD", async () => {
  const refs: string[] = [];
  const place = { root: dir, branch: "task/example", folder: join(dir, "copy") };
  await expect(createSessionWorktree(place, async args => {
    refs.push(args.at(-1)!);
    return { code: 1, stdout: "", stderr: "" };
  }, "release")).rejects.toThrow("Cannot find base branch release");
  expect(refs).toEqual(["refs/remotes/origin/release^{commit}", "refs/heads/release^{commit}"]);
});
