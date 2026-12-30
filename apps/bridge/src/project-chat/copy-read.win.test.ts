import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isCopyRead, isLookOnlyRequest } from "./tool-access.js";

let home: string;
let copy: string;

const asked = (path: string) => ({
  title: "File src/shipping.js",
  toolName: "read_file",
  toolKind: "read",
  input: { Path: path } as Record<string, unknown>,
});
const allowed = async (req: { title?: string; toolName?: string; toolKind?: string | undefined; input?: Record<string, unknown> | undefined }, folder: string | null = copy) =>
  isLookOnlyRequest(req) || await isCopyRead(req, folder);

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "meridian-copy-read-win-"));
  copy = join(home, "demo", "task-a");
  mkdirSync(join(copy, "src"), { recursive: true });
  writeFileSync(join(copy, "src", "shipping.js"), "export const FLAT_FEE_CENTS = 499;\n");
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("a reviewer's own file reader (Windows)", () => {
  it("takes a slash before the drive letter, and any capitals", async () => {
    const file = join(copy, "src", "shipping.js");
    expect(await allowed(asked(`/${file.replace(/\\/g, "/")}`))).toBe(true);
    expect(await allowed(asked(`\\${file}`))).toBe(true);
    expect(await allowed(asked(file.toUpperCase()))).toBe(true);
    expect(await allowed(asked(file.toLowerCase()))).toBe(true);
  });

  it("is refused on another drive, a network share, a device path and an alternate data stream", async () => {
    const file = join(copy, "src", "shipping.js");
    const otherDrive = `${file[0]!.toUpperCase() === "Z" ? "Y" : "Z"}${file.slice(1)}`;
    for (const path of [otherDrive, `\\\\host\\share\\src\\shipping.js`, `//host/share/src/shipping.js`, `\\\\?\\${file}`, `\\\\.\\${file}`, `//?/${file}`, `${file}:secret`, `${file}::$DATA`]) {
      expect(await allowed(asked(path)), path).toBe(false);
    }
  });
});
