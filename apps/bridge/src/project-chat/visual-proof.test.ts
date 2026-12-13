import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { TaskPreviewStatus } from "../../../../shared/contracts/preview.js";
import { killTreeCommand } from "../bounded-spawn.js";
import type { PreviewChild } from "./preview.js";
import {
  MAX_PROOF_SHOTS, PROOF_ENV, VISUAL_PROOF_DIR_NAME, VisualProofRunner, shotCaption,
  type ProofPreview, type VisualProofRequest,
} from "./visual-proof.js";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("pixels")]);
const STOPPED: TaskPreviewStatus = {
  state: "stopped", url: null, port: null, command: null, commandSource: null, startedAt: null, detail: null, log: "",
};

class FakeChild extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  constructor(readonly pid: number) { super(); }
}

let dataDir: string;
let previews: Map<string, TaskPreviewStatus>;
let previewCalls: string[];
let runs: { command: string; cwd: string; env: NodeJS.ProcessEnv; child: FakeChild }[];
let killed: number[];
/** What the fake `review:ui` does once started. */
let harness: (run: { env: NodeJS.ProcessEnv; child: FakeChild }) => void;

const REQUEST: VisualProofRequest = {
  folder: "/copies/task-1", commitSha: "abc1234def", harnessCommand: "pnpm run review:ui",
  preview: { command: "pnpm run dev --port {port}", source: "package.json" },
};

function preview(): ProofPreview {
  return {
    status: (key) => previews.get(key) ?? STOPPED,
    start: async (key, request) => {
      previewCalls.push(`start ${request.cwd}`);
      const ready: TaskPreviewStatus = { ...STOPPED, state: "ready", url: "http://localhost:41000/", port: 41000 };
      previews.set(key, ready);
      return ready;
    },
    stop: async (key, reason) => {
      previewCalls.push(`stop ${reason}`);
      previews.delete(key);
      return STOPPED;
    },
  };
}

function runner(overrides: Partial<ConstructorParameters<typeof VisualProofRunner>[1]> = {}): VisualProofRunner {
  return new VisualProofRunner(dataDir, {
    preview: preview(),
    spawn: ({ command, cwd, env }) => {
      const child = new FakeChild(9_000 + runs.length);
      const run = { command, cwd, env, child };
      runs.push(run);
      queueMicrotask(() => harness(run));
      return child as unknown as PreviewChild;
    },
    killTree: async (pid) => {
      killed.push(pid);
      runs.find((run) => run.child.pid === pid)?.child.emit("exit", null);
    },
    now: () => new Date("2026-01-15T12:00:00.000Z"),
    pollMs: 1,
    ...overrides,
  });
}

function write(env: NodeJS.ProcessEnv, name: string, data: Buffer = PNG): void {
  writeFileSync(join(env[PROOF_ENV.screenshotDir]!, name), data);
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "meridian-proof-test-"));
  previews = new Map();
  previewCalls = [];
  runs = [];
  killed = [];
  harness = ({ env, child }) => {
    write(env, "02-narrow.png");
    write(env, "01-order-summary.png");
    child.emit("exit", 0);
  };
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

it("serves the copy, runs review:ui with the contract's environment and keeps its screenshots as files", async () => {
  const proof = runner();
  proof.request("task", REQUEST);
  expect(proof.isCapturing("task")).toBe(true);
  await proof.idle();

  expect(runs).toHaveLength(1);
  expect(runs[0]).toMatchObject({ command: "pnpm run review:ui", cwd: "/copies/task-1" });
  const env = runs[0]!.env;
  expect(env[PROOF_ENV.url]).toBe("http://localhost:41000/");
  expect(env[PROOF_ENV.headless]).toBe("1");
  // The harness is handed the Bridge's own resolved process-tree killer, never a bare name.
  expect(env[PROOF_ENV.killTree]).toBe(killTreeCommand());
  // The capture's preview is its own and is torn down with it.
  expect(previewCalls).toEqual(["start /copies/task-1", "stop capture"]);
  expect(existsSync(env[PROOF_ENV.screenshotDir]!)).toBe(false);

  expect(proof.isCapturing("task")).toBe(false);
  expect(proof.read("task")).toEqual({
    commitSha: "abc1234def", capturedAt: "2026-01-15T12:00:00.000Z", ok: true, detail: null, log: "",
    shots: [
      { name: "01-order-summary.png", caption: "Order summary", bytes: PNG.length },
      { name: "02-narrow.png", caption: "Narrow", bytes: PNG.length },
    ],
  });
  const file = proof.imagePath("task", "01-order-summary.png");
  expect(file && readFileSync(file).equals(PNG)).toBe(true);
  // Only references are kept: the manifest names the files and holds no image data.
  const folder = join(dataDir, VISUAL_PROOF_DIR_NAME, readdirSync(join(dataDir, VISUAL_PROOF_DIR_NAME))[0]!);
  expect(readdirSync(folder).sort()).toEqual(["01-order-summary.png", "02-narrow.png", "manifest.json"]);
  expect(readFileSync(join(folder, "manifest.json"), "utf8")).not.toContain("base64");
  expect(proof.imagePath("task", "../manifest.json")).toBeNull();
  expect(proof.imagePath("task", "03-missing.png")).toBeNull();
  expect(proof.imagePath("other", "01-order-summary.png")).toBeNull();
});

it("uses a preview a person already has up and leaves it running", async () => {
  previews.set("task", { ...STOPPED, state: "ready", url: "http://localhost:5173/", port: 5173 });
  const proof = runner();
  proof.request("task", REQUEST);
  await proof.idle();
  expect(runs[0]!.env[PROOF_ENV.url]).toBe("http://localhost:5173/");
  expect(previewCalls).toEqual([]);
  expect(previews.get("task")?.state).toBe("ready");
});

it("leaves serving to the harness when the project has no preview command", async () => {
  const proof = runner();
  proof.request("task", { ...REQUEST, preview: null });
  await proof.idle();
  expect(runs[0]!.env[PROOF_ENV.url]).toBeUndefined();
  expect(previewCalls).toEqual([]);
  expect(proof.read("task")?.ok).toBe(true);
});

it("records a failure, with the output, when the harness fails or writes nothing", async () => {
  harness = ({ child }) => {
    child.stderr.emit("data", "No Chrome or Edge was found.\n");
    child.emit("exit", 1);
  };
  const proof = runner();
  proof.request("task", REQUEST);
  await proof.idle();
  expect(proof.read("task")).toMatchObject({
    ok: false, shots: [], detail: "The review:ui script ended with exit code 1.", log: "No Chrome or Edge was found.\n",
  });

  harness = ({ child }) => child.emit("exit", 0);
  proof.request("task", REQUEST);
  await proof.idle();
  expect(proof.read("task")).toMatchObject({ ok: false, detail: "The review:ui script finished without writing a PNG screenshot." });
});

it("records a failure without running the harness when the copy cannot be served", async () => {
  const failing = preview();
  const proof = runner({
    preview: {
      ...failing,
      start: async (key) => {
        const failed: TaskPreviewStatus = { ...STOPPED, state: "failed", detail: "Nothing was listening on port 41000 after 120 seconds.", log: "boom" };
        previews.set(key, failed);
        return failed;
      },
    },
  });
  proof.request("task", REQUEST);
  await proof.idle();
  expect(runs).toHaveLength(0);
  expect(proof.read("task")).toMatchObject({ ok: false, log: "boom" });
  expect(proof.read("task")?.detail).toContain("Nothing was listening on port 41000");
  expect(previewCalls).toEqual(["stop capture"]);
});

it("keeps only bounded, real PNG files with plain names", async () => {
  harness = ({ env, child }) => {
    for (let index = 0; index < MAX_PROOF_SHOTS + 3; index += 1) write(env, `${String(index).padStart(2, "0")}-state.png`);
    write(env, "notes.txt");
    write(env, "zz fake.png");
    write(env, "aa-not-an-image.png", Buffer.from("<html>"));
    child.emit("exit", 0);
  };
  const proof = runner();
  proof.request("task", REQUEST);
  await proof.idle();
  const names = proof.read("task")!.shots.map((shot) => shot.name);
  expect(names).toHaveLength(MAX_PROOF_SHOTS);
  expect(names.every((name) => /^\d\d-state\.png$/.test(name))).toBe(true);
});

it("kills the harness's process tree when it runs past its time limit", async () => {
  harness = () => {};
  const proof = runner({ harnessTimeoutMs: 20 });
  proof.request("task", REQUEST);
  await proof.idle();
  expect(killed).toEqual([9_000]);
  expect(proof.read("task")).toMatchObject({ ok: false, shots: [] });
  expect(proof.read("task")?.detail).toContain("did not finish");
  expect(previewCalls).toEqual(["start /copies/task-1", "stop capture"]);
});

it("cancel kills the running harness and its preview and keeps nothing; remove deletes what was kept", async () => {
  const proof = runner();
  proof.request("task", REQUEST);
  await proof.idle();
  expect(proof.read("task")?.ok).toBe(true);

  harness = () => {};
  proof.request("task", { ...REQUEST, commitSha: "newer" });
  while (runs.length < 2) await new Promise((resolve) => setTimeout(resolve, 1));
  await proof.cancel("task");
  expect(killed).toEqual([9_001]);
  expect(previewCalls.slice(-2)).toEqual(["start /copies/task-1", "stop capture"]);
  expect(proof.isCapturing("task")).toBe(false);
  // The earlier capture is still what is kept.
  expect(proof.read("task")?.commitSha).toBe("abc1234def");

  await proof.remove("task");
  expect(proof.read("task")).toBeNull();
});

it("runs one capture at a time and collapses requests that pile up for a task", async () => {
  let release: (() => void) | undefined;
  harness = ({ env, child }) => {
    release = () => { write(env, "01-state.png"); child.emit("exit", 0); };
  };
  const proof = runner();
  proof.request("a", { ...REQUEST, commitSha: "a1" });
  proof.request("b", { ...REQUEST, commitSha: "b1" });
  proof.request("b", { ...REQUEST, commitSha: "b2" });
  while (!release) await new Promise((resolve) => setTimeout(resolve, 1));
  expect(runs).toHaveLength(1);
  expect(proof.isCapturing("b")).toBe(true);
  harness = ({ env, child }) => { write(env, "01-state.png"); child.emit("exit", 0); };
  release();
  await proof.idle();
  expect(runs).toHaveLength(2);
  expect(proof.read("a")?.commitSha).toBe("a1");
  expect(proof.read("b")?.commitSha).toBe("b2");
});

it("names a screenshot from its file name", () => {
  expect(shotCaption("01-task-review.png")).toBe("Task review");
  expect(shotCaption("settings_window.PNG")).toBe("Settings window");
  expect(shotCaption("03.png")).toBe("03.png");
});
