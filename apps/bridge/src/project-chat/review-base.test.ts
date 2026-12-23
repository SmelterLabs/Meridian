import { describe, expect, it } from "vitest";
import type { GitRunner } from "../sessions/worktree.js";
import { BASE_MAX_AGE_MS, ReviewBaseReader } from "./review-base.js";
import type { TaskReviewInfo } from "./review.js";

const A = "a".repeat(40);
const B = "b".repeat(40);
const START = "c".repeat(40);

function setup() {
  const at = { now: 0, tip: A as string | null, online: true, address: "https://github.com/orchard/shop.git" as string | null, have: new Set([A, START]), merge: "" };
  const calls: string[] = [];
  const git: GitRunner = async (args) => {
    const answer = (code: number, stdout = "") => ({ code, stdout, stderr: "" });
    calls.push(args[0]!);
    if (args[0] === "remote") return at.address === null ? answer(2) : answer(0, `${at.address}\n`);
    if (args[0] === "ls-remote") {
      if (!at.online) return answer(128);
      if (!at.tip) return answer(0);
      const ref = args.at(-1)!;
      return answer(0, `${ref === "HEAD" ? "ref: refs/heads/trunk\tHEAD\n" : ""}${at.tip}\t${ref}\n`);
    }
    if (args[0] === "fetch") {
      if (!at.online || !at.tip) return answer(128);
      at.have.add(at.tip);
      return answer(0);
    }
    if (args[0] === "cat-file") return answer([...at.have].some((id) => args.at(-1)!.startsWith(id)) ? 0 : 1);
    if (args[0] === "rev-list") return answer(0, at.merge);
    if (args[0] === "rev-parse") return answer(0, `${B}\n`);
    return answer(1);
  };
  const reader = new ReviewBaseReader(() => git, () => at.now);
  const task: TaskReviewInfo = {
    root: "/p", folder: "/t", branch: "task/x", base: START, baseBranch: "main", title: "X", model: "m:x", landed: false, running: false,
  };
  return { at, calls, reader, task, asked: () => calls.filter((name) => name === "ls-remote").length };
}

const PR = { number: 7, url: "https://github.com/orchard/shop/pull/7", state: "open" as const, base: "main" };

describe("ReviewBaseReader", () => {
  it("compares with the commit origin has, fetched when it is not here yet", async () => {
    const { at, calls, reader, task } = setup();
    expect(await reader.read(task)).toEqual({ ref: A, name: "origin/main", confirmed: true });
    expect(calls).not.toContain("fetch");
    at.tip = B;
    expect(await reader.read(task, { fresh: true })).toEqual({ ref: B, name: "origin/main", confirmed: true });
    expect(calls).toContain("fetch");
  });

  it("asks origin which branch is its default when the task has none", async () => {
    const { reader, task } = setup();
    expect(await reader.read({ ...task, baseBranch: undefined })).toMatchObject({ name: "origin/trunk", confirmed: true });
  });

  it("asks again after a minute, when told to, and for a merge it has not seen", async () => {
    const { at, reader, task, asked } = setup();
    await reader.read(task);
    await reader.read(task);
    expect(asked()).toBe(1);
    at.merge = `${B}\n`;
    await reader.read(task);
    await reader.read(task);
    expect(asked()).toBe(2);
    await reader.read(task, { fresh: true });
    expect(asked()).toBe(3);
    at.now += BASE_MAX_AGE_MS;
    await reader.read(task);
    expect(asked()).toBe(4);
  });

  it("falls back to what cannot hide work when origin does not answer, and says it is not confirmed", async () => {
    const { at, reader, task } = setup();
    at.online = false;
    expect(await reader.read(task)).toEqual({ ref: START, name: START.slice(0, 7), confirmed: false });
    at.online = true;
    await reader.read(task, { fresh: true });
    at.online = false;
    expect(await reader.read(task, { fresh: true })).toEqual({ ref: A, name: "origin/main", confirmed: false });
  });

  it("uses a branch that exists only on this computer, unless a pull request says origin has it", async () => {
    const { at, reader, task } = setup();
    at.tip = null;
    expect(await reader.read(task)).toEqual({ ref: "refs/heads/main", name: "main", confirmed: false });
    expect(await reader.read({ ...task, pr: PR })).toMatchObject({ ref: START, confirmed: false });
    at.address = null;
    expect(await reader.read({ ...task, baseBranch: undefined }, { fresh: true })).toMatchObject({ ref: START, confirmed: false });
  });

  it("does not take the word of an origin that is not the pull request's repository", async () => {
    const { at, reader, task } = setup();
    expect(await reader.read({ ...task, pr: PR })).toMatchObject({ confirmed: true });
    for (const [address, confirmed] of [
      ["https://github.com/someone/else.git", false], ["git@github-work:Orchard/Shop.git", true], ["C:/repos/shop.git", true],
    ] as const) {
      at.address = address;
      expect(await reader.read({ ...task, pr: PR }, { fresh: true }), address).toMatchObject({ confirmed });
    }
  });
});
