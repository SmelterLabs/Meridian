import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  MAX_PROOF_SHOTS, MAX_PROOF_SHOT_BYTES, MAX_PROOF_TOTAL_BYTES, VISUAL_PROOF_DIR_NAME, VisualProofStore,
  ensureVisualProofDropDir, shotCaption, visualProofDropDir, visualProofTaskDir,
} from "./visual-proof.js";

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG = Buffer.concat([SIGNATURE, Buffer.from("pixels")]);
const png = (bytes: number): Buffer => Buffer.concat([SIGNATURE, Buffer.alloc(bytes - SIGNATURE.length)]);

let dataDir: string;
let store: VisualProofStore;
let logged: string[];
let at: string;

/** What the task's session does: saves files into its drop folder. */
function drop(files: Record<string, Buffer | string>, session = "task-1"): string {
  const dir = ensureVisualProofDropDir(dataDir, "alpha", session)!;
  for (const [name, data] of Object.entries(files)) writeFileSync(join(dir, name), data);
  return dir;
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "meridian-proof-"));
  logged = [];
  at = "2026-12-12T10:00:00.000Z";
  store = new VisualProofStore(dataDir, { now: () => new Date(at), log: (line) => logged.push(line) });
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

it("reads a file name as a caption", () => {
  expect(shotCaption("01-sidebar-hover.png")).toBe("Sidebar hover");
  expect(shotCaption("settings_updates.png")).toBe("Settings updates");
  expect(shotCaption("3.png")).toBe("3.png");
});

it("gives each task a drop folder of its own under the Bridge's data folder", () => {
  const dir = ensureVisualProofDropDir(dataDir, "alpha", "task-1")!;
  expect(dir).toBe(visualProofDropDir(dataDir, "alpha", "task-1"));
  expect(dir).toBe(join(visualProofTaskDir(dataDir, "alpha", "task-1"), "inbox"));
  expect(dir.startsWith(join(dataDir, VISUAL_PROOF_DIR_NAME))).toBe(true);
  expect(existsSync(dir)).toBe(true);
  expect(visualProofDropDir(dataDir, "alpha", "task-2")).not.toBe(dir);
  expect(visualProofDropDir(dataDir, "beta", "task-1")).not.toBe(dir);
  expect(store.dropDir("alpha", "task-1")).toBe(dir);
});

it("has nothing for a task whose session saved nothing", () => {
  expect(store.read("alpha", "task-1")).toBeNull();
  expect(store.hasDropped("alpha", "task-1")).toBe(false);
  expect(store.ingest("alpha", "task-1", "abc1234")).toBe(0);
  ensureVisualProofDropDir(dataDir, "alpha", "task-1");
  expect(store.ingest("alpha", "task-1", "abc1234")).toBe(0);
  expect(store.read("alpha", "task-1")).toBeNull();
  expect(store.imagePath("alpha", "task-1", "01-a.png")).toBeNull();
});

it("takes in dropped screenshots, stamps them with the commit and empties the drop folder", () => {
  const inbox = drop({ "02-dialog-open.png": PNG, "01-sidebar-hover.png": PNG });
  expect(store.hasDropped("alpha", "task-1")).toBe(true);
  expect(store.ingest("alpha", "task-1", "abc1234def")).toBe(2);
  expect(store.read("alpha", "task-1")).toEqual({
    commitSha: "abc1234def",
    capturedAt: at,
    shots: [
      { name: "01-sidebar-hover.png", caption: "Sidebar hover", bytes: PNG.length },
      { name: "02-dialog-open.png", caption: "Dialog open", bytes: PNG.length },
    ],
  });
  // The folder stays for the session's next screenshots; what was in it is gone.
  expect(readdirSync(inbox)).toEqual([]);
  expect(store.hasDropped("alpha", "task-1")).toBe(false);
  const file = store.imagePath("alpha", "task-1", "01-sidebar-hover.png")!;
  expect(readFileSync(file).equals(PNG)).toBe(true);
  expect(logged.at(-1)).toContain("kept 2 screenshots");
});

it("keeps only files that are plainly named PNG images, and clears the rest away", () => {
  const inbox = drop({
    "01-good.png": PNG,
    "02-not-a-png.png": "<html>",
    "03-empty.png": "",
    "notes.txt": "hello",
    "-leading-dash.png": PNG,
    "has space.png": PNG,
    [`${"n".repeat(81)}.png`]: PNG,
  });
  mkdirSync(join(inbox, "04-folder.png"));
  expect(store.ingest("alpha", "task-1", "abc1234")).toBe(1);
  expect(store.read("alpha", "task-1")?.shots.map((shot) => shot.name)).toEqual(["01-good.png"]);
  expect(readdirSync(inbox)).toEqual([]);
  expect(store.imagePath("alpha", "task-1", "02-not-a-png.png")).toBeNull();
});

it("never follows a link out of the drop folder", () => {
  const outside = join(dataDir, "outside.png");
  writeFileSync(outside, PNG);
  const inbox = drop({});
  try {
    symlinkSync(outside, join(inbox, "01-link.png"), "file");
  } catch {
    return; // This account cannot create links; there is nothing to follow.
  }
  expect(store.ingest("alpha", "task-1", "abc1234")).toBe(0);
  expect(store.read("alpha", "task-1")).toBeNull();
  expect(existsSync(outside)).toBe(true);
});

it("stops at the count, per-file and total size limits", () => {
  const many: Record<string, Buffer> = {};
  for (let n = 1; n <= MAX_PROOF_SHOTS + 3; n++) many[`${String(n).padStart(2, "0")}-view.png`] = PNG;
  drop(many);
  expect(store.ingest("alpha", "task-1", "abc1234")).toBe(MAX_PROOF_SHOTS);
  expect(store.read("alpha", "task-1")?.shots.at(-1)?.name).toBe(`0${MAX_PROOF_SHOTS}-view.png`);

  drop({ "01-too-big.png": png(MAX_PROOF_SHOT_BYTES + 1), "02-fits.png": png(MAX_PROOF_SHOT_BYTES) }, "task-2");
  expect(store.ingest("alpha", "task-2", "abc1234")).toBe(1);
  expect(store.read("alpha", "task-2")?.shots.map((shot) => shot.name)).toEqual(["02-fits.png"]);

  const full = MAX_PROOF_TOTAL_BYTES / MAX_PROOF_SHOT_BYTES;
  const heavy: Record<string, Buffer> = {};
  for (let n = 1; n <= full; n++) heavy[`0${n}-full.png`] = png(MAX_PROOF_SHOT_BYTES);
  heavy["99-one-more.png"] = PNG;
  drop(heavy, "task-3");
  expect(store.ingest("alpha", "task-3", "abc1234")).toBe(full);
  expect(store.read("alpha", "task-3")?.shots.some((shot) => shot.name === "99-one-more.png")).toBe(false);
});

it("replaces the kept screenshots with a newer set, and keeps them when nothing new is usable", () => {
  drop({ "01-before.png": PNG });
  store.ingest("alpha", "task-1", "commit-1");
  const first = store.imagePath("alpha", "task-1", "01-before.png")!;

  // A later turn dropped nothing usable: the earlier screenshots stay, still naming their own commit.
  at = "2026-12-12T11:00:00.000Z";
  const inbox = drop({ "junk.png": "not a png" });
  expect(store.ingest("alpha", "task-1", "commit-2")).toBe(0);
  expect(store.read("alpha", "task-1")).toMatchObject({ commitSha: "commit-1", capturedAt: "2026-12-12T10:00:00.000Z" });
  expect(existsSync(first)).toBe(true);
  expect(readdirSync(inbox)).toEqual([]);

  drop({ "01-after.png": PNG });
  expect(store.ingest("alpha", "task-1", "commit-3")).toBe(1);
  expect(store.read("alpha", "task-1")).toMatchObject({ commitSha: "commit-3", capturedAt: at, shots: [{ name: "01-after.png" }] });
  expect(existsSync(first)).toBe(false);
  expect(store.imagePath("alpha", "task-1", "01-before.png")).toBeNull();
});

it("serves only screenshots the manifest names", () => {
  drop({ "01-a.png": PNG });
  store.ingest("alpha", "task-1", "abc1234");
  const kept = join(visualProofTaskDir(dataDir, "alpha", "task-1"), "kept");
  writeFileSync(join(kept, "02-stray.png"), PNG);
  expect(store.imagePath("alpha", "task-1", "02-stray.png")).toBeNull();
  expect(store.imagePath("alpha", "task-1", "../manifest.json")).toBeNull();
  expect(store.imagePath("alpha", "task-1", "manifest.json")).toBeNull();
  expect(store.imagePath("alpha", "task-2", "01-a.png")).toBeNull();
  writeFileSync(join(kept, "manifest.json"), "{ not json");
  expect(store.read("alpha", "task-1")).toBeNull();
  expect(store.imagePath("alpha", "task-1", "01-a.png")).toBeNull();
});

it("removes everything kept for a task, its drop folder included", () => {
  drop({ "01-a.png": PNG });
  store.ingest("alpha", "task-1", "abc1234");
  drop({ "02-b.png": PNG });
  drop({ "01-other.png": PNG }, "task-2");
  store.remove("alpha", "task-1");
  expect(existsSync(visualProofTaskDir(dataDir, "alpha", "task-1"))).toBe(false);
  expect(store.read("alpha", "task-1")).toBeNull();
  // A take-in that arrives after the close finds nothing and makes nothing.
  expect(store.ingest("alpha", "task-1", "abc1234")).toBe(0);
  expect(existsSync(visualProofTaskDir(dataDir, "alpha", "task-1"))).toBe(false);
  expect(store.hasDropped("alpha", "task-2")).toBe(true);
  store.remove("alpha", "task-1");
});
