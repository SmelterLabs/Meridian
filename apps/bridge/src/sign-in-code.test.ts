import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { SIGN_IN_FILE, SIGN_IN_PEOPLE, SignInCode, type SignInBucket } from "./sign-in-code.js";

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

const lockOut = (code: SignInCode, bucket: SignInBucket) => {
  for (let i = 0; i < 10; i++) expect(code.use("WRONG", bucket)).toBe("wrong");
  expect(code.use(code.current(), bucket)).toBe("wait");
};

it.each<[SignInBucket, SignInBucket]>([
  ["served:a@example.test", "local"], ["local", "served:a@example.test"],
  ["served:a@example.test", "served:b@example.test"], ["served", "local"],
])("wrong codes from %s do not lock out %s", (from, other) => {
  const code = new SignInCode(dir, () => 1_000_000);
  lockOut(code, from);
  expect(code.use("WRONG", other)).toBe("wrong");
  expect(code.use(code.current(), other)).toBe("ok");
  // A sign-in elsewhere does not end the wait.
  expect(code.use(code.current(), from)).toBe("wait");
});

it("keeps a bounded number of names, and made-up ones neither end a wait nor lock out this computer", () => {
  let now = 1_000_000;
  const code = new SignInCode(dir, () => now);
  lockOut(code, "served:first@example.test");
  const answers = Array.from({ length: SIGN_IN_PEOPLE * 3 }, (_, i) => code.use("WRONG", `served:${i}@example.test`));
  // One try for each name that is counted apart, then ten for all the others together.
  expect(answers.filter((answer) => answer === "wrong")).toHaveLength(SIGN_IN_PEOPLE - 1 + 10);
  expect(answers.at(-1)).toBe("wait");
  expect(code.use(code.current(), "served:first@example.test")).toBe("wait");
  expect(code.use("WRONG", "local")).toBe("wrong");
  expect(code.use(code.current(), "local")).toBe("ok");
  now += 60_001;
  expect(code.use(code.current(), "served:new@example.test")).toBe("ok");
});

it("still works when the file cannot be written", () => {
  const code = new SignInCode(join(dir, "not", "there"));
  expect(code.use(code.current())).toBe("ok");
});
