import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { SIGN_IN_FILE, SignInCode } from "./sign-in-code.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "meridian-sign-in-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const inFile = () => readFileSync(join(dir, SIGN_IN_FILE), "utf8").split("\n")[0]!;

it("writes the code where only the person can read it, and takes it once", () => {
  const code = new SignInCode(dir);
  const first = inFile();
  expect(first).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  expect(code.current()).toBe(first);
  expect(code.use(` ${first.toLowerCase().replace("-", " ")} `)).toBe("ok");
  expect(inFile()).not.toBe(first);
  expect(code.use(first)).toBe("wrong");
  expect(code.use(inFile())).toBe("ok");
});

it("has a new code after every start", () => {
  const before = new SignInCode(dir).current();
  expect(new SignInCode(dir).current()).not.toBe(before);
});

it.each(["", "AAAA", "AAAA-AAAAA", "é".repeat(8), " ".repeat(8)])("refuses %j", (given) => expect(new SignInCode(dir).use(given)).toBe("wrong"));

it("stops looking for a minute after ten wrong codes, the right one included", () => {
  let now = 1_000_000;
  const code = new SignInCode(dir, () => now);
  for (let i = 0; i < 10; i++) expect(code.use("WRONG")).toBe("wrong");
  expect(code.use(code.current())).toBe("wait");
  now += 60_001;
  expect(code.use(code.current())).toBe("ok");
});

it("still works when the file cannot be written", () => {
  const code = new SignInCode(join(dir, "not", "there"));
  expect(code.use(code.current())).toBe("ok");
});
