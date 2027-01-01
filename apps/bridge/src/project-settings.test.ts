import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DEFAULT_CLAUDE_MODEL } from "./model-defaults-policy.js";
import type { ModelFleetSnapshot } from "./model-fleet-types.js";
import { patchProjectSettings, projectEffort, projectModel, readProjectSettings } from "./project-settings.js";
import { RegistryWriter } from "./registry-writer.js";
import { createSessionWorktree } from "./sessions/worktree.js";
import { terminalShells } from "./terminal-shells.js";

let dir: string;
let path: string;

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
  const patch = (task: unknown) => patchProjectSettings(writer, "sample", { task }, { snapshot: async () => fleet });
  await patch({ cli: "codex" });
  const inherited = (await readProjectSettings(path, "sample")).task;
  expect(projectModel(inherited, models, fleet)).toBe("codex:current");
  expect(projectEffort(inherited, "codex:current", fleet)).toBe("medium");
  await expect(patch({ model: "codex:new", effort: "max" })).rejects.toThrow("Effort");
  const { task } = await patch({ model: "codex:new", effort: "high" });
  expect(projectModel(task, models, fleet)).toBe("codex:new");
  expect(projectEffort(task, "codex:new", fleet)).toBe("high");
  expect(projectEffort({ effort: "high" }, "codex:new", fleet)).toBeUndefined();
  expect(projectEffort({ effort: "high" }, models[0]!.id, fleet)).toBe("high");
  expect(projectEffort(task, models[0]!.id, fleet)).toBeUndefined();
  expect(projectModel(task, models.slice(0, 2), fleet)).toBe("codex:current");
  expect((await patch({ model: null, effort: null })).task).toEqual(inherited);
  expect(projectModel((await patch(null)).task, models, fleet)).toBe(models[0]!.id);
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual([{ key: "sample", folder: dir, pinned: true, extension: { keep: true } }]);
});

it.each(terminalShells)("round-trips the %s shell ID and restores Command Prompt by inheritance", async terminalShell => {
  const writer = new RegistryWriter(path);
  await patchProjectSettings(writer, "sample", { terminalShell });
  expect(await readProjectSettings(path, "sample")).toEqual({ terminalShell });
  await patchProjectSettings(writer, "sample", { terminalShell: null });
  expect(await readProjectSettings(path, "sample")).toEqual({});
});

it("leaves the previous overrides intact when atomic replacement fails", async () => {
  await patchProjectSettings(new RegistryWriter(path), "sample", { reviewLane: "standard" });
  const before = await readFile(path, "utf8");
  const writer = new RegistryWriter(path, { rename: async () => { throw new Error("disk full"); } });
  await expect(patchProjectSettings(writer, "sample", { reviewLane: "fast" })).rejects.toThrow("disk full");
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
  expect(refs).toEqual(["refs/heads/release^{commit}", "refs/remotes/origin/release^{commit}"]);
});

it.each([true, false])("pins the named local base before the remote cache (local exists: %s)", async local => {
  const place = { root: dir, branch: "task/example", folder: join(dir, "copy") };
  const base = await createSessionWorktree(place, async args => {
    if (args[0] === "worktree") {
      expect(args.at(-1)).toBe(local ? "local-tip" : "cached-tip");
      return { code: 0, stdout: "", stderr: "" };
    }
    const remote = args.at(-1) === "refs/remotes/origin/release^{commit}";
    return { code: remote || local ? 0 : 1, stdout: remote ? "cached-tip" : "local-tip", stderr: "" };
  }, "release");
  expect(base).toBe(local ? "local-tip" : "cached-tip");
});

it("saves a project's automation overrides per key and inherits again on null", async () => {
  const writer = new RegistryWriter(path);
  const patch = (automation: unknown) => patchProjectSettings(writer, "sample", { automation });
  expect(await readProjectSettings(path, "sample")).toEqual({});
  expect((await patch({ autoReview: "on", autoSendFindings: "blockers_and_warnings" })).automation)
    .toEqual({ autoReview: "on", autoSendFindings: "blockers_and_warnings" });
  expect((await patch({ autoReview: null, holdDeepLane: "off" })).automation)
    .toEqual({ autoSendFindings: "blockers_and_warnings", holdDeepLane: "off" });
  expect(await readProjectSettings(path, "sample")).toEqual({ automation: { autoSendFindings: "blockers_and_warnings", holdDeepLane: "off" } });
  await expect(patch({ autoMerge: "yes" })).rejects.toThrow("autoMerge must be one of");
  await expect(patch({ autoDeploy: "on" })).rejects.toThrow("Unknown automation setting");
  await expect(patch("on")).rejects.toThrow("Expected a settings object");
  expect((await patch({ autoSendFindings: null, holdDeepLane: null })).automation).toBeUndefined();
  await patch({ autoMerge: "on" });
  expect(await patchProjectSettings(writer, "sample", { automation: null })).toEqual({});
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual([{ key: "sample", folder: dir, pinned: true, extension: { keep: true } }]);
});

it("lets a project allow a merge without checks, and take that back", async () => {
  const writer = new RegistryWriter(path);
  const patch = (automation: unknown) => patchProjectSettings(writer, "sample", { automation });
  expect((await patch({ mergeWithoutChecks: "on" })).automation).toEqual({ mergeWithoutChecks: "on" });
  expect((await readProjectSettings(path, "sample")).automation).toEqual({ mergeWithoutChecks: "on" });
  expect((await patch({ mergeWithoutChecks: null })).automation).toBeUndefined();
});

it("reads a damaged automation override as its safe value, so it cannot inherit on from the install", async () => {
  const write = (project_settings: unknown) => writeFile(path, JSON.stringify([{ key: "sample", folder: dir, project_settings }]));
  await write({ reviewLane: "deep", automation: { autoMerge: true, autoReview: "on", holdUiChanges: "sometimes", extra: 1 } });
  expect(await readProjectSettings(path, "sample")).toEqual({
    reviewLane: "deep", automation: { autoMerge: "off", autoReview: "on", holdUiChanges: "on" },
  });
  await write({ automation: "on" });
  expect((await readProjectSettings(path, "sample")).automation).toEqual({
    autoReview: "off", autoSendFindings: "off", autoResolveConflicts: "off", autoMerge: "off", autoStartDrafts: "off", holdUiChanges: "on", holdDeepLane: "on", mergeWithoutChecks: "off",
  });
  // The next write stores what was read.
  expect((await patchProjectSettings(new RegistryWriter(path), "sample", { automation: { autoReview: "on" } })).automation)
    .toMatchObject({ autoReview: "on", autoMerge: "off", holdUiChanges: "on" });
});

it("recovers valid preferences independently and lets a patch repair malformed storage", async () => {
  const row = { key: "sample", folder: dir, project_settings: {
    unknown: 1, reviewLane: "deep", task: 123, projectChat: { cli: "bogus" }, gateCommand: ["invalid"],
    accounts: { claude: "claude_work", codex: false }, terminalShell: "unlisted.exe",
  } };
  await writeFile(path, JSON.stringify([row]));
  const valid = { reviewLane: "deep" };
  expect(await readProjectSettings(path, "sample")).toEqual(valid);
  const writer = new RegistryWriter(path);
  await expect(patchProjectSettings(writer, "sample", { reviewLane: "bad" })).rejects.toThrow("Invalid review lane");
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual([row]);
  expect(await patchProjectSettings(writer, "sample", { task: { cli: "codex" } }))
    .toEqual({ ...valid, task: { cli: "codex" } });
});

it.each([
  ["a well-formed pin", { claude: "claude_work" }],
  ["a pin to an account that is gone", { claude: "removed", codex: "also-removed" }],
  ["a damaged value", "claude_work"],
  ["a damaged entry", { claude: false, unknown: 7 }],
])("ignores a project account saved by an earlier version (%s) and drops it at the next write", async (_name, saved) => {
  const row = { key: "sample", folder: dir, project_settings: { reviewLane: "deep", accounts: saved } };
  await writeFile(path, JSON.stringify([row]));
  expect(await readProjectSettings(path, "sample")).toEqual({ reviewLane: "deep" });
  // Reading never rewrites the row.
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual([row]);
  const writer = new RegistryWriter(path);
  expect(await patchProjectSettings(writer, "sample", { gateCommand: "pnpm test" })).toEqual({ reviewLane: "deep", gateCommand: "pnpm test" });
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual([
    { key: "sample", folder: dir, project_settings: { reviewLane: "deep", gateCommand: "pnpm test" } },
  ]);
});

it("accepts and drops the retired key from a page loaded before the change, saving the rest", async () => {
  await writeFile(path, JSON.stringify([{ key: "sample", folder: dir, project_settings: { accounts: { claude: "claude_work" } } }]));
  const writer = new RegistryWriter(path);
  expect(await patchProjectSettings(writer, "sample", { accounts: { claude: "claude_personal" }, reviewLane: "fast" }))
    .toEqual({ reviewLane: "fast" });
  expect(await patchProjectSettings(writer, "sample", { accounts: null, reviewLane: null })).toEqual({});
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual([{ key: "sample", folder: dir }]);
});
