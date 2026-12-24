import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { CliHoldAbortedError, CliUseRegistry, OWN_PROCESS_GRACE_MS, heldText, runningWork } from "./cli-use.js";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function fakeChild(pid: number) {
  const child = new EventEmitter() as EventEmitter & { pid: number };
  child.pid = pid;
  return child;
}

describe("CliUseRegistry", () => {
  it("counts what is running on a CLI by kind, and tells a replying chat from an idle one", async () => {
    const registry = new CliUseRegistry();
    let replying = true;
    const chat = await registry.begin("claude", { kind: "chat", busy: () => replying });
    const idle = await registry.begin("claude", { kind: "chat", busy: () => false });
    const review = await registry.begin("claude", { kind: "review" });
    const step = await registry.begin("codex", { kind: "plan-step" });

    expect(registry.usage("claude")).toEqual({ replying: 1, idle: 1, reviews: 1, planSteps: 0 });
    expect(registry.usage("codex")).toEqual({ replying: 0, idle: 0, reviews: 0, planSteps: 1 });
    expect(runningWork(registry.usage("claude"))).toBe(2);
    expect(registry.open("claude")).toBe(3);

    replying = false;
    expect(registry.usage("claude")).toMatchObject({ replying: 0, idle: 2 });

    for (const use of [chat, idle, review, step]) use.end();
    expect(registry.open("claude")).toBe(0);
    expect(runningWork(registry.usage("codex"))).toBe(0);
  });

  it("holds a new start on a held CLI until release, and leaves other CLIs and running work alone", async () => {
    const registry = new CliUseRegistry();
    const running = await registry.begin("claude", { kind: "chat" });
    registry.hold("claude", "waiting");

    const said: string[] = [];
    let started = false;
    const waiting = registry.begin("claude", { kind: "chat", onHeld: (reason) => said.push(reason) }).then((use) => {
      started = true;
      return use;
    });
    const other = await registry.begin("codex", { kind: "chat" });
    await tick();

    expect(started).toBe(false);
    expect(said).toEqual(["waiting"]);
    expect(registry.waitingStarts("claude")).toBe(1);
    expect(registry.waitingStarts("codex")).toBe(0);
    // The reply that was running is still counted, and still running.
    expect(registry.usage("claude").replying).toBe(1);
    expect(registry.held("claude")).toBe("waiting");
    registry.hold("claude", "updating");
    expect(registry.held("claude")).toBe("updating");

    registry.release("claude");
    const use = await waiting;
    expect(started).toBe(true);
    expect(registry.waitingStarts("claude")).toBe(0);
    expect(registry.held("claude")).toBeNull();
    for (const each of [running, other, use]) each.end();
  });

  it("ends a wait when its signal is aborted, and counts nothing for it", async () => {
    const registry = new CliUseRegistry();
    registry.hold("claude", "updating");
    const abort = new AbortController();
    const waiting = registry.begin("claude", { kind: "chat", signal: abort.signal });
    await tick();
    abort.abort();
    await expect(waiting).rejects.toBeInstanceOf(CliHoldAbortedError);
    expect(registry.waitingStarts("claude")).toBe(0);
    expect(registry.open("claude")).toBe(0);
    registry.release("claude");
  });

  it("closes idle chats through their own close, never a replying one", async () => {
    const registry = new CliUseRegistry();
    const closed: string[] = [];
    const idle = await registry.begin("claude", { kind: "chat", busy: () => false });
    idle.closeIfIdle = () => { closed.push("idle"); return true; };
    const replying = await registry.begin("claude", { kind: "chat", busy: () => true });
    replying.closeIfIdle = () => { closed.push("replying"); return true; };
    const review = await registry.begin("claude", { kind: "review" });
    review.closeIfIdle = () => { closed.push("review"); return true; };

    expect(registry.closeIdle("claude")).toBe(1);
    expect(closed).toEqual(["idle"]);
  });

  it("knows the processes it started, with the Bridge itself, until a moment after they end", async () => {
    const registry = new CliUseRegistry();
    const use = await registry.begin("claude", { kind: "chat" });
    const child = fakeChild(4242);
    use.track(child);
    expect([...registry.ownProcessRoots()].sort()).toEqual([4242, process.pid].sort());
    // The use ending does not make its process a stranger: a helper it started may still be closing.
    use.end();
    child.emit("close");
    expect(registry.ownProcessRoots().has(4242)).toBe(true);
    expect([...registry.ownProcessRoots(Date.now() + OWN_PROCESS_GRACE_MS + 1000)]).toEqual([process.pid]);
  });

  it("tells listeners when a hold ends, and words a held start by its reason", () => {
    const registry = new CliUseRegistry();
    const released: string[] = [];
    registry.onRelease((cli) => released.push(cli));
    registry.hold("codex", "waiting");
    registry.hold("claude", "updating");
    registry.releaseAll();
    expect(released.sort()).toEqual(["claude", "codex"]);
    expect(heldText("Claude", "waiting")).toBe("Claude is waiting to update");
    expect(heldText("Claude", "updating")).toBe("Claude is being updated");
  });
});
