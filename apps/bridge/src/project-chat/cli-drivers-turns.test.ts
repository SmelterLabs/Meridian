import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaudeDriver, CLAUDE_OWED_TURN_MS, type TurnOutcome } from "./cli-drivers.js";

/** Which result ends which turn. The fixture sends the frames a real Claude Code sends, in their order. */
const fixture = fileURLToPath(new URL("./fake-claude-turns.mjs", import.meta.url));
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Waits without the timers a test may have replaced. */
async function until(what: string, check: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function open(opts: { notice?: boolean; source?: string; resumeId?: string } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "meridian-claude-turns-"));
  const log: string[] = [];
  const own: Promise<TurnOutcome>[] = [];
  let usage = 0;
  const driver = new ClaudeDriver(cwd, process.env, "claude-test", opts.resumeId, (req) =>
    spawn(process.execPath, opts.source ? ["-e", opts.source] : [fixture, req.resumeId ?? ""], {
      cwd: req.cwd, stdio: "pipe", env: { ...process.env, MERIDIAN_FAKE_NOTICE: opts.notice ? "1" : "" },
    }), {
    onUsage: () => { usage++; },
    onMessageDelta: (_key, text) => { log.push(text); },
    onToolCall: () => {},
    onPermission: (req) => { log.push(`asks ${req.command}`); req.respond("allow"); },
    onOwnTurn: (ended) => { log.push("own turn"); own.push(ended); },
    onSessionId: () => {},
    onClose: () => {},
  });
  cleanups.push(async () => {
    driver.close();
    await driver.exited;
    rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return { driver, log, own, cwd, usage: () => usage };
}

describe("ClaudeDriver: whose turn a result ends", () => {
  it("does not take the result of a background command's notice for the answer to the message after a resume", async () => {
    const { driver, log, own, cwd, usage } = open({ notice: true, resumeId: "resumed-1" });
    expect(await driver.send("[edit a.txt]", [])).toBe("finished");
    // Everything Claude did for the message happened inside its turn.
    expect(log).toEqual(["asks write a.txt", "wrote a.txt"]);
    expect(existsSync(join(cwd, "a.txt"))).toBe(true);
    expect(own).toEqual([]);
    // The notice asked the model nothing, so it is not counted as a turn's usage.
    expect(usage()).toBe(1);
  });

  it("says when Claude starts a turn between messages, before anything of it, and when it ends", async () => {
    const { driver, log, own, usage } = open();
    expect(await driver.send("[background 20]", [])).toBe("finished");
    await until("the turn", () => own.length > 0);
    expect(await own[0]).toBe("finished");
    expect(log).toEqual(["started", "own turn", "asks write own.txt", "own turn wrote own.txt"]);
    expect(usage()).toBe(2);
    expect(await driver.send("next", [])).toBe("finished");
    expect(log.at(-1)).toBe("answer:next");
    expect(own).toHaveLength(1);
  });

  it("ends both turns when a message was taken into the one Claude had started", async () => {
    const { driver, log, own } = open();
    await driver.send("[background 20] [own-hold]", []);
    await until("the turn", () => log.includes("The command ended. Working on it."));
    // The only result says `origin: task-notification`, and names the message.
    expect(await driver.send("[join] hello", [])).toBe("finished");
    expect(await own[0]).toBe("finished");
    expect(log.at(-1)).toBe("answer:[join] hello");
  });

  it("Stop withdraws a message that waits behind Claude's own turn", async () => {
    const { driver, log, own } = open();
    await driver.send("[background 20] [own-hold]", []);
    await until("the turn", () => log.includes("The command ended. Working on it."));
    const waiting = driver.send("never answered", []);
    driver.cancel();
    expect(await waiting).toBe("interrupted");
    await expect(own[0]).rejects.toThrow();
    expect(await driver.send("after", [])).toBe("finished");
    expect(log.filter((line) => line.startsWith("answer:"))).toEqual(["answer:after"]);
  });

  it("Stop ends a turn Claude started", async () => {
    const { driver, log, own } = open();
    await driver.send("[background 20] [own-hold]", []);
    await until("the turn", () => log.includes("The command ended. Working on it."));
    driver.cancel();
    expect(await own[0]).toBe("interrupted");
  });

  it("does not fail the message with the failure of a turn Claude started", async () => {
    const { driver } = open({ source: `
      const out = (frame) => console.log(JSON.stringify(frame));
      process.stdin.once("data", (line) => {
        const id = JSON.parse(line).uuid;
        out({ type: "system", subtype: "init", session_id: "s" });
        out({ type: "result", is_error: true, result: "The notice failed", origin: { kind: "task-notification" } });
        out({ type: "result", is_error: false, stop_reason: "end_turn", user_message_uuid: id, user_message_uuids: [id] });
      });` });
    expect(await driver.send("hi", [])).toBe("finished");
  });

  it("stops waiting, without calling the reply finished, when no result for the message comes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // An older CLI that took the message into its own turn and does not say so.
    const { driver, log } = open({ source: `
      const out = (frame) => console.log(JSON.stringify(frame));
      process.stdin.once("data", () => {
        out({ type: "result", is_error: false, stop_reason: "end_turn", origin: { kind: "task-notification" } });
        out({ type: "control_request", request_id: "r", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "marker" } } });
      });` });
    let ended: TurnOutcome | undefined;
    void driver.send("hi", []).then((outcome) => { ended = outcome; });
    await until("the result to be read", () => log.includes("asks marker"));
    await vi.advanceTimersByTimeAsync(CLAUDE_OWED_TURN_MS - 1);
    expect(ended).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(ended).toBe("cut-short");
  });
});
