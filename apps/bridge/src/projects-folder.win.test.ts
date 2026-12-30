import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { LEGACY_PROJECTS_FOLDER, ProjectsFolderStore } from "./projects-folder.js";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "meridian-projects-folder-win-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("the projects folder setting (Windows)", () => {
  const home = () => join(root, "home");
  const store = () => new ProjectsFolderStore(join(root, "data"), { USERPROFILE: home() });

  describe("an install from before the setting", () => {
    it("with projects keeps the folder it always created them in", async () => {
      expect(store().keepEarlierFolder(true)).toBe(true);
      expect(store().get()).toEqual({ folder: LEGACY_PROJECTS_FOLDER, defaultFolder: join(home(), "Projects"), saved: true });
      expect(JSON.parse(await readFile(join(root, "data", "projects-folder.json"), "utf8"))).toEqual({ projectsFolder: LEGACY_PROJECTS_FOLDER });
    });
  });
});
