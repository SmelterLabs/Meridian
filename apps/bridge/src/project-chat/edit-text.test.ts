import { spawn } from "node:child_process";
import { symlinkSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectChatEvent } from "../../../../shared/contracts/project-chat.js";
import { ProjectChat } from "../project-chat.js";
import { editedFileText, type EditDisk } from "./edit-text.js";

type Read = string | undefined | Promise<string | undefined>;
/** Set by a test that decides itself when the chat's reads are answered. */
const chatReads = vi.hoisted(() => ({ answer: undefined as (() => Read) | undefined }));
vi.mock("./edit-text.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./edit-text.js")>();
  return {
    ...real,
    editedFileText: (...args: Parameters<typeof real.editedFileText>): Read => chatReads.answer ? chatReads.answer() : real.editedFileText(...args),
  };
});

const APP = "C:\\work\\app";

/** A disk that exists only in this test, so a path that must be refused is never really opened. `looked` and
 *  `opened` are every path a file call was made for. */
function fakeDisk(files: Record<string, string>, links: Record<string, string> = {}) {
  const looked: string[] = [];
  const opened: string[] = [];
  const link = (path: string): string | null => {
    looked.push(path);
    const target = links[path];
    if (target !== undefined) return target;
    if ([...Object.keys(files), ...Object.keys(links)].some((held) => held === path || held.startsWith(path + "\\"))) return null;
    throw new Error("ENOENT");
  };
  const text = (path: string): string | undefined => {
    opened.push(path);
    return files[path];
  };
  const disk: EditDisk = { link, text, linkLater: async (path) => link(path), textLater: async (path) => text(path) };
  return { looked, opened, disk, read: (named: string, folder = APP) => editedFileText(named, folder, disk, "win32") };
}

const REFUSED = [
  "\\\\203.0.113.5\\share\\notes.md",
  "//203.0.113.5/share/notes.md",
  "\\\\?\\UNC\\203.0.113.5\\share\\notes.md",
  "\\\\.\\UNC\\203.0.113.5\\share\\notes.md",
  "\\\\?\\GLOBALROOT\\Device\\Mup\\203.0.113.5\\share\\notes.md",
  "\\??\\UNC\\203.0.113.5\\share\\notes.md",
  "\\\\.\\pipe\\notes",
  "\\\\?\\C:\\work\\app\\notes.md",
];

describe("editedFileText on Windows", () => {
  it.each(REFUSED)("refuses %s without a file call", (named) => {
    const { read, looked, opened } = fakeDisk({});
    expect(read(named)).toBeUndefined();
    expect([...looked, ...opened]).toEqual([]);
  });

  it.each(REFUSED)("refuses a link that leads to %s, having opened nothing", async (target) => {
    const { read, looked, opened } = fakeDisk({}, {
      [`${APP}\\notes.md`]: target,
      [`${APP}\\again.md`]: "notes.md",
      "Q:\\notes.md": target,
    });
    expect(read(`${APP}\\notes.md`)).toBeUndefined();
    expect(read(`${APP}\\again.md`)).toBeUndefined();
    expect(await read("Q:\\notes.md")).toBeUndefined();
    expect(looked.filter((path) => !/^[CQ]:\\/.test(path))).toEqual([]);
    expect(opened).toEqual([]);
  });

  it("refuses a file below a folder link that leads to a share", () => {
    const { read, looked, opened } = fakeDisk({}, { [`${APP}\\docs`]: "\\\\203.0.113.5\\share" });
    expect(read(`${APP}\\docs\\guide\\notes.md`)).toBeUndefined();
    expect(looked).toEqual(["C:\\work", APP, `${APP}\\docs`]);
    expect(opened).toEqual([]);
  });

  it("reads a local file at once: inside the session's folder, outside it and behind links", () => {
    const { read, opened } = fakeDisk({
      [`${APP}\\notes.md`]: "inside",
      "C:\\work\\main\\shared\\notes.md": "shared",
    }, {
      [`${APP}\\shared`]: "C:\\work\\main\\shared\\",
      [`${APP}\\near`]: "..\\main",
    });
    expect(read(`${APP}\\notes.md`)).toBe("inside");
    expect(read("C:/work/app/../app/notes.md")).toBe("inside");
    expect(read("notes.md")).toBe("inside");
    expect(read("C:\\work\\main\\shared\\notes.md")).toBe("shared");
    expect(read(`${APP}\\shared\\notes.md`)).toBe("shared");
    expect(read(`${APP}\\near\\shared\\notes.md`)).toBe("shared");
    expect(new Set(opened)).toEqual(new Set([`${APP}\\notes.md`, "C:\\work\\main\\shared\\notes.md"]));
  });

  it("reads a file on another drive in the background, named directly or through a link", async () => {
    const { read } = fakeDisk({ "Q:\\main\\shared\\notes.md": "shared" }, { [`${APP}\\shared`]: "Q:\\main\\shared" });
    const reads = [read("Q:\\main\\shared\\notes.md"), read(`${APP}\\shared\\notes.md`), read("Q:\\main\\new.md")];
    expect(reads.every((answer) => answer instanceof Promise)).toBe(true);
    expect(await Promise.all(reads)).toEqual(["shared", "shared", ""]);
  });

  it("reads a session's own share, and no other host's", () => {
    const { read, looked, opened } = fakeDisk({ "\\\\files\\team\\app\\notes.md": "ours" });
    expect(read("\\\\files\\team\\app\\notes.md", "\\\\files\\team\\app")).toBe("ours");
    looked.length = opened.length = 0;
    expect(read("\\\\203.0.113.5\\team\\app\\notes.md", "\\\\files\\team\\app")).toBeUndefined();
    expect([...looked, ...opened]).toEqual([]);
  });

  it("answers a missing file with no text and gives up on links that go round", () => {
    const { read, opened } = fakeDisk({}, { [`${APP}\\a`]: "b", [`${APP}\\b`]: "a" });
    expect(read(`${APP}\\new.md`)).toBe("");
    expect(read(`${APP}\\a`)).toBeUndefined();
    expect(opened).toEqual([]);
  });

  it("stops waiting for a drive that does not answer, and goes on reading the others", async () => {
    vi.useFakeTimers();
    const { read, disk, looked } = fakeDisk({ [`${APP}\\notes.md`]: "app", "Q:\\a.md": "a", "R:\\b.md": "b" });
    const answers: Array<() => void> = [];
    const look = disk.linkLater;
    let silent = /^[QS]:/;
    disk.linkLater = (path) => silent.test(path)
      ? new Promise((resolve, reject) => { looked.push(path); answers.push(() => { look(path).then(resolve, reject); }); })
      : look(path);
    try {
      const waiting = [read("Q:\\a.md"), read("Q:\\a.md"), read("Q:\\a.md")];
      expect(read(`${APP}\\notes.md`)).toBe("app");
      expect(await read("R:\\b.md")).toBe("b");
      // A second silent drive is waited for too; past that nothing more is started, whatever the drive.
      waiting.push(read("S:\\c.md"));
      expect(read("R:\\b.md")).toBeUndefined();
      expect(read(`${APP}\\notes.md`)).toBe("app");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await Promise.all(waiting)).toEqual([undefined, undefined, undefined, undefined]);
      // One look per silent drive is all that was ever outstanding, and the refused read of R: made none.
      expect(answers).toHaveLength(2);
      expect(looked.filter((path) => !path.startsWith("C:\\"))).toEqual(["Q:\\a.md", "R:\\b.md", "S:\\c.md"]);

      // Once the system gives up on them, the drives are read again.
      silent = /^$/;
      for (const answer of answers) answer();
      await vi.advanceTimersByTimeAsync(0);
      expect(await read("Q:\\a.md")).toBe("a");
      expect(await read("R:\\b.md")).toBe("b");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("edited files on this computer", () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "meridian-edit-text-")); });
  afterEach(async () => {
    chatReads.answer = undefined;
    await rm(root, { recursive: true, force: true });
  });

  it("reads through a real directory link, and only regular files of up to 512 KiB", async () => {
    const task = join(root, "task");
    const shared = join(root, "main", "shared");
    await Promise.all([mkdir(task), mkdir(shared, { recursive: true })]);
    await writeFile(join(shared, "notes.txt"), "shared");
    await writeFile(join(root, "large.txt"), "x".repeat(512 * 1024 + 1));
    symlinkSync(shared, join(task, "shared"), process.platform === "win32" ? "junction" : "dir");
    expect(editedFileText(join(task, "shared", "notes.txt"), task)).toBe("shared");
    expect(editedFileText(join(task, "shared", "new.txt"), task)).toBe("");
    expect(editedFileText(join(root, "large.txt"), task)).toBeUndefined();
    expect(editedFileText(shared, task)).toBeUndefined();
  });

  /** Runs one turn of the fake CLI that edits a file, and returns what a reader of the chat sees. */
  async function editInChat() {
    const edited = join(root, "edited.txt");
    await writeFile(edited, "one\ntwo\nthree\n");
    const chat = new ProjectChat(root, {
      spawnCli: ({ provider, cwd }) =>
        spawn(process.execPath, [fileURLToPath(new URL("./fake-cli.mjs", import.meta.url)), provider], { cwd, stdio: ["pipe", "pipe", "pipe"] }),
    });
    const project = { key: "alpha", folder: root };
    const chunks: string[] = [];
    const res = {
      destroyed: false, writableLength: 0, socket: { setNoDelay() {} },
      flushHeaders() {}, writeHead() {}, on() {}, once() {}, off() {}, end() {}, destroy() {},
      write: (chunk: string) => { chunks.push(chunk); return true; },
    } as unknown as ServerResponse;
    await chat.stream(project, res);
    const events = () => chunks.join("").split("\n").filter(Boolean).map((line) => JSON.parse(line) as ProjectChatEvent);
    const shown = () => events().flatMap((event) => event.type === "message" && event.message.title === `Edit: ${edited}` ? [event.message.text] : []).at(-1);
    chat.send(project, `tools-held ${edited}`, []);
    // The edit is made only once its call is on screen. Behind a fixed delay, a busy computer handed both
    // over together, and then there is rightly no text from before the edit.
    await vi.waitFor(() => expect(shown()).toBeDefined(), 5_000);
    await writeFile(`${edited}.go`, "");
    await vi.waitFor(() => expect(events().some((event) => event.type === "turn" && event.state === "finished")).toBe(true), 5_000);
    return { chat, shown };
  }

  it("replaces what the CLI said with the diff once a background read is done, after the turn too", async () => {
    let answer: (text: string) => void = () => {};
    const reads: Read[] = [Promise.resolve("one\ntwo\nthree\n"), new Promise<string>((resolve) => { answer = resolve; })];
    chatReads.answer = () => reads.shift();
    const { chat, shown } = await editInChat();
    try {
      expect(shown()).toBe("ok");
      answer("one\nTWO\nthree\n");
      await vi.waitFor(() => expect(shown()).toBe("@@ line 2\n  one\n- two\n+ TWO\n  three\n  "));
    } finally {
      await chat.dispose();
    }
  });

  it("shows no diff when the text from before the edit arrives after the call has ended", async () => {
    let answer: (text: string) => void = () => {};
    const reads: Read[] = [new Promise<string>((resolve) => { answer = resolve; })];
    chatReads.answer = () => reads.shift();
    const { chat, shown } = await editInChat();
    try {
      answer("one\nTWO\nthree\n");
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(shown()).toBe("ok");
      expect(reads).toEqual([]);
    } finally {
      await chat.dispose();
    }
  });
});
