import { afterEach, expect, it, vi } from "vitest";
import { isWaiting } from "../../../shared/test-capacity.mjs";
import { taskTimeout } from "./task-timeout.js";
import { runGitWith } from "./sessions/git-runner.js";

vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFile: (_exe: string, _args: string[], options: { signal?: AbortSignal; timeout?: number },
    done: (error: Error, stdout: string, stderr: string) => void) => {
    const fail = () => done(Object.assign(new Error(), { killed: true }), "", "");
    if (options.signal) options.signal.addEventListener("abort", fail);
    else setTimeout(fail, options.timeout);
  },
}));

vi.mock("../../../shared/test-capacity.mjs", () => ({ isWaiting: vi.fn() }));
afterEach(() => { vi.useRealTimers(); });

it("charges work before and after a queue wait without pausing another task", () => {
  vi.useFakeTimers();
  let waiting = false;
  vi.mocked(isWaiting).mockImplementation(folder => waiting && folder === "copy");
  const expired = vi.fn();
  const other = vi.fn();
  const stop = taskTimeout("copy", 3000, expired);
  taskTimeout("another", 3000, other);
  vi.advanceTimersByTime(1000);
  waiting = true;
  vi.advanceTimersByTime(5000);
  expect(other).toHaveBeenCalledOnce();
  waiting = false;
  vi.advanceTimersByTime(1999);
  expect(expired).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(expired).toHaveBeenCalledOnce();
  expect(stop()).toBe(5000);
});

it("keeps a bounded deadline when queue state cannot be read and stops sampling on cancellation", () => {
  vi.useFakeTimers();
  vi.mocked(isWaiting).mockImplementation(() => { throw new Error("busy"); });
  const expired = vi.fn();
  taskTimeout("copy", 250, expired);
  taskTimeout("copy", 250, expired)();
  vi.advanceTimersByTime(250);
  expect(expired).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("suspends only hook-enabled Git pushes and still reports a timeout after admission", async () => {
  vi.useFakeTimers();
  vi.mocked(isWaiting).mockReturnValue(true);
  const git = runGitWith({});
  const push = git(["push", "origin", "topic"], "copy", 2000);
  const bypass = git(["push", "--no-verify"], "copy", 2000);
  const read = git(["status"], "copy", 2000);
  vi.advanceTimersByTime(4000);
  expect((await bypass).code).toBe(1);
  expect((await read).code).toBe(1);
  expect(vi.getTimerCount()).toBe(1);
  vi.mocked(isWaiting).mockReturnValue(false);
  vi.advanceTimersByTime(2000);
  expect(await push).toMatchObject({ code: 1, stderr: "git did not answer in time." });
  expect(vi.getTimerCount()).toBe(0);
});
