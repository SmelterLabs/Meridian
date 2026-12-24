/**
 * A reviewer's own file reader: allowed on a text file of the task's copy, refused everywhere else.
 * The request shapes are the ones a real Antigravity review sent, with the paths replaced.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readableOrAbsent, runLookOnlyTool } from "../look-only/tools.js";
import { isCopyRead, isLookOnlyRequest } from "./tool-access.js";

let home: string;
let copy: string;
const windows = process.platform === "win32";

/** What Antigravity asks before its `read_file` reads: the tool call of its `session/request_permission`. */
const antigravityRead = (path: string) => ({
  sessionUpdate: "tool_call", toolCallId: "call_477523005454861958", name: "read_file", args: { Path: path }, status: "pending", kind: "read",
  title: "File src/shipping.js", locations: [{ path }], rawInput: { Path: path },
});
/** The same request as the driver hands it on (`AcpDriver.onRequest`). */
const asked = (path: string, change: Record<string, unknown> = {}) => {
  const call = antigravityRead(path);
  return { title: call.title, toolName: call.name, toolKind: call.kind, input: call.rawInput as Record<string, unknown>, ...change };
};
const allowed = async (req: { title?: string; toolName?: string; toolKind?: string | undefined; input?: Record<string, unknown> | undefined }, folder: string | null = copy) => isLookOnlyRequest(req) || await isCopyRead(req, folder);

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "meridian-copy-read-"));
  copy = join(home, "demo", "task-a");
  mkdirSync(join(copy, "src"), { recursive: true });
  mkdirSync(join(copy, ".git"));
  mkdirSync(join(home, "demo", "task-b"), { recursive: true });
  writeFileSync(join(copy, "src", "shipping.js"), "export const FLAT_FEE_CENTS = 499;\n");
  writeFileSync(join(copy, ".git", "config"), "[remote \"origin\"]\n");
  writeFileSync(join(copy, "logo.png"), "not really a picture");
  writeFileSync(join(copy, "large.txt"), Buffer.alloc(8 * 1024 * 1024 + 1, "x"));
  writeFileSync(join(home, "demo", "task-b", "other.js"), "another task's file\n");
  writeFileSync(join(home, "outside.txt"), "outside\n");
  symlinkSync(home, join(copy, "out"), windows ? "junction" : "dir");
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("a reviewer's own file reader", () => {
  it("reads a file of the task's copy, as Antigravity names it", async () => {
    expect(await allowed(asked(join(copy, "src", "shipping.js")))).toBe(true);
    // With a range of lines beside the path.
    expect(await allowed(asked(join(copy, "src", "shipping.js"), { input: { Path: join(copy, "src", "shipping.js"), StartLine: 1, EndLine: 20 } }))).toBe(true);
  });

  it("takes either slash, and a path relative to the copy", async () => {
    expect(await allowed(asked(join(copy, "src", "shipping.js").replace(/\\/g, "/")))).toBe(true);
    expect(await allowed(asked("src/shipping.js"))).toBe(true);
    expect(await allowed(asked("src\\shipping.js"))).toBe(true);
  });

  it.runIf(windows)("takes a slash before the drive letter, and any capitals", async () => {
    const file = join(copy, "src", "shipping.js");
    expect(await allowed(asked(`/${file.replace(/\\/g, "/")}`))).toBe(true);
    expect(await allowed(asked(`\\${file}`))).toBe(true);
    expect(await allowed(asked(file.toUpperCase()))).toBe(true);
    expect(await allowed(asked(file.toLowerCase()))).toBe(true);
  });

  it("is refused outside the copy", async () => {
    expect(await allowed(asked(join(home, "outside.txt")))).toBe(false);
    expect(await allowed(asked(join(home, "demo", "task-b", "other.js")))).toBe(false);
    expect(await allowed(asked(windows ? "C:\\Windows\\win.ini" : "/etc/passwd"))).toBe(false);
  });

  it("is refused for a path that climbs, wherever it lands", async () => {
    expect(await allowed(asked(`${copy}/src/../../task-b/other.js`))).toBe(false);
    expect(await allowed(asked("../task-b/other.js"))).toBe(false);
    expect(await allowed(asked(`${copy}/src/../src/shipping.js`))).toBe(false);
  });

  it("is refused through a link that leaves the copy", async () => {
    expect(await allowed(asked(join(copy, "out", "outside.txt")))).toBe(false);
    expect(await allowed(asked(join(copy, "out", "demo", "task-b", "other.js")))).toBe(false);
  });

  it("is refused in Git's own folder, for media and for a file that is too large", async () => {
    expect(await allowed(asked(join(copy, ".git", "config")))).toBe(false);
    expect(await allowed(asked(join(copy, ".GIT", "config")))).toBe(false);
    expect(await allowed(asked(join(copy, "logo.png")))).toBe(false);
    expect(await allowed(asked(join(copy, "large.txt")))).toBe(false);
    expect(await allowed(asked(join(copy, "src")))).toBe(false);
  });

  it("lets the CLI say that a file of the copy does not exist, but not through a link or in Git's folder", async () => {
    expect(await allowed(asked(join(copy, "src", "missing.js")))).toBe(true);
    expect(await allowed(asked(join(copy, "src", "none", "deeper", "missing.js")))).toBe(true);
    expect(await allowed(asked(join(copy, "out", "missing.txt")))).toBe(false);
    expect(await allowed(asked(join(copy, "out", "none", "missing.txt")))).toBe(false);
    expect(await allowed(asked(join(copy, ".git", "missing")))).toBe(false);
    expect(await allowed(asked(join(home, "missing.txt")))).toBe(false);
  });

  it.runIf(windows)("is refused on another drive, a network share, a device path and an alternate data stream", async () => {
    const file = join(copy, "src", "shipping.js");
    const otherDrive = `${file[0]!.toUpperCase() === "Z" ? "Y" : "Z"}${file.slice(1)}`;
    for (const path of [otherDrive, `\\\\host\\share\\src\\shipping.js`, `//host/share/src/shipping.js`, `\\\\?\\${file}`, `\\\\.\\${file}`, `//?/${file}`, `${file}:secret`, `${file}::$DATA`]) {
      expect(await allowed(asked(path)), path).toBe(false);
    }
  });

  it("is Antigravity's own reader and no other tool, however alike the request", async () => {
    const file = join(copy, "src", "shipping.js");
    expect(await allowed(asked(file))).toBe(true);
    for (const toolName of [undefined, "", "mcp__other__read_file", "other__read_file", "other_read_file", "call_mcp_tool", "view_file", "Read", "read_file ", "READ_FILE", "read_file\nmcp__meridian__read_file"]) {
      expect(await allowed(asked(file, { toolName })), String(toolName)).toBe(false);
    }
  });

  it("is refused below a file, and when the path cannot be looked at", async () => {
    expect(await allowed(asked(join(copy, "src", "shipping.js", "child")))).toBe(false);
    expect(await allowed(asked(join(copy, "src", "shipping.js", "none", "child.js")))).toBe(false);
    const failing = (code: string) => () => Promise.reject(Object.assign(new Error(code), { code }));
    for (const code of ["EACCES", "EPERM", "EIO", "ENOTDIR", "ELOOP", "EBUSY"]) {
      await expect(readableOrAbsent(copy, "src/missing.js", failing(code)), code).rejects.toThrow("could not be looked at");
    }
    await expect(readableOrAbsent(copy, "src/missing.js", () => Promise.reject(new Error("no code")))).rejects.toThrow("could not be looked at");
    // Only "no such file" is absence, and then the folder above must be a folder of the copy.
    await expect(readableOrAbsent(copy, "src/missing.js", failing("ENOENT"))).resolves.toBeUndefined();
    await expect(readableOrAbsent(copy, "src/shipping.js/child")).rejects.toThrow();
    await expect(readableOrAbsent(copy, "out/missing.txt")).rejects.toThrow("leaves the task's copy");
  });

  it("is known by its kind and its input, never by its title", async () => {
    const file = join(copy, "src", "shipping.js");
    for (const change of [
      { toolKind: "edit" }, { toolKind: "execute" }, { toolKind: "fetch" }, { toolKind: "search" }, { toolKind: undefined },
      { input: {} }, { input: undefined }, { input: { path: file } }, { input: { file_path: file } }, { input: { Path: 7 } }, { input: { Path: "" } },
      { input: { Path: file, Url: "https://example.com/" } }, { input: { Path: file, Paths: [join(home, "outside.txt")] } }, { input: { Path: file, CommandLine: "type x" } },
    ]) {
      expect(await allowed(asked(file, change)), JSON.stringify(change)).toBe(false);
    }
    // A title that names a file of the copy opens nothing.
    expect(await allowed({ title: `File ${file}`, toolName: "read_file", toolKind: "read", input: { Path: join(home, "outside.txt") } })).toBe(false);
    expect(await allowed(asked(file), null)).toBe(false);
  });

  it("leaves a shell, a write, the network and another server refused", async () => {
    const file = join(copy, "src", "shipping.js");
    for (const req of [
      { toolName: "run_command", toolKind: "execute", input: { CommandLine: `type ${file}` } },
      { toolName: "write_file", toolKind: "edit", input: { Path: file } },
      { toolName: "edit_file", toolKind: "edit", input: { Path: file } },
      { toolName: "read_url", toolKind: "fetch", input: { Url: "https://example.com/" } },
      { toolName: "call_mcp_tool", toolKind: "other", input: { ServerName: "mail", ToolName: "send" } },
      { toolName: "Bash", input: { command: "git status" } },
    ]) {
      expect(await allowed(req), req.toolName).toBe(false);
    }
  });

  it("reaches exactly what read_file reaches", async () => {
    for (const path of [join(copy, "src", "shipping.js"), join(copy, "logo.png"), join(copy, "large.txt"), join(copy, ".git", "config"), join(copy, "out", "outside.txt"), join(home, "outside.txt")]) {
      const tool = await runLookOnlyTool(copy, "read_file", { path });
      expect(await isCopyRead(asked(path), copy), path).toBe(!tool.failed);
    }
    if (windows) expect((await runLookOnlyTool(copy, "read_file", { path: `/${join(copy, "src", "shipping.js").replace(/\\/g, "/")}` })).failed).toBe(false);
  });
});
