import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { taskAnswer } from "../../../shared/task-answer.js";
import { blocker, newWorld, removeWorlds, start, warning, type World } from "./project-chat/automation-scene.js";
import { FAILED_CHECKS_SEND_PREFIX } from "./project-chat/failed-checks.js";
import { TASK_WAITING_MARKER } from "./project-chat/plan-run.js";

afterEach(removeWorlds);

describe("automation, end to end", () => {
  it("does nothing at all with every setting off", async () => {
    const s = start(newWorld(), {});
    try {
      await s.configure();
      const id = await s.task("Add the totals. [[write:totals.txt]]");
      expect((await s.row(id)).commits).toBe(1);
      expect(s.reviewsRun()).toBe(0);
      expect(await s.history(id)).toEqual([]);
      expect(s.notices(id)).toEqual([]);
      expect(s.saved(id).automationActed).toBeUndefined();
      expect(s.saved(id).automationPaused).toBeUndefined();
      // The turn's end is still recorded, and the task was told about the waiting line.
      expect(s.saved(id).lastTurn).toMatchObject({ outcome: "finished" });
      expect(s.taskPrompts()[0]).toContain(`${TASK_WAITING_MARKER} <one-line reason>`);
    } finally {
      await s.stop();
    }
  }, 60_000);

  it("reviews, sends findings, re-reviews the fix, and sends new warnings after rounds 1 and 2 but not 3", async () => {
    const s = start(newWorld(), { autoReview: "on", autoSendFindings: "blockers_and_warnings" });
    try {
      await s.configure();
      s.queue(
        { verdict: "changes_requested", summary: "Totals break on an empty cart.", findings: [blocker("Totals are wrong for an empty cart", "totals.txt"), warning("The threshold is a magic number", "totals.txt")] },
        { verdict: "approve", summary: "Fixed. One thing to tidy.", findings: [warning("Shipping is rounded twice", "shipping.txt")] },
        { verdict: "approve", summary: "Fine. One note.", findings: [warning("The tax table is duplicated", "tax.txt")] },
      );
      const id = await s.task("Add the totals. [[write:totals.txt]]");

      const runs = (await s.history(id)).reverse();
      expect(runs.map((run) => [run.round, run.verdict, Boolean(run.sentBackAt)])).toEqual([
        [1, "changes_requested", true], [2, "approve", true], [3, "approve", false],
      ]);
      expect(s.reviewsRun()).toBe(3);
      expect(new Set(runs.map((run) => run.commitSha)).size).toBe(3);
      expect(s.notices(id)).toEqual([
        expect.stringMatching(/^Automation: started a review of [0-9a-f]{7} \(“Review automatically” is on\)\.$/),
        "Automation: sent 1 blocker and 1 warning back to the task (“Send findings automatically: blockers and warnings” is on).",
        expect.stringMatching(/^Automation: started a review of /),
        "Automation: sent 1 warning back to the task (“Send findings automatically: blockers and warnings” is on).",
        expect.stringMatching(/^Automation: started a review of /),
      ]);
      // The task was handed each finding set once, in its own conversation.
      const handed = s.taskPrompts().filter((text) => text.includes("Please address the findings"));
      expect(handed).toHaveLength(2);
      expect(handed[0]).toContain("Totals are wrong for an empty cart");
      expect(handed[1]).toContain("Shipping is rounded twice");
      // It ends approved with a warning, ready to merge, and automation is not paused.
      const summary = (await s.row(id)).latestReview!;
      expect(summary).toMatchObject({ verdict: "approve", round: 3, warningCount: 1, stale: false });
      expect((await s.row(id)).automationPaused).toBeUndefined();

      // Told about the task again, by a second window or a poll, nothing is repeated.
      s.feature.automation.notify("alpha", id);
      s.feature.automation.notifyAll();
      await s.settle(id);
      expect(s.reviewsRun()).toBe(3);
      expect(s.notices(id)).toHaveLength(5);
    } finally {
      await s.stop();
    }
  }, 120_000);

  it("stops with the decision for a person when the third review still has a blocker", async () => {
    const s = start(newWorld(), { autoReview: "on", autoSendFindings: "blockers" });
    try {
      await s.configure();
      s.queue(
        { verdict: "changes_requested", summary: "One.", findings: [blocker("Totals are wrong for an empty cart", "totals.txt")] },
        { verdict: "changes_requested", summary: "Two.", findings: [blocker("Shipping is charged twice", "shipping.txt")] },
        { verdict: "changes_requested", summary: "Three.", findings: [blocker("The tax table is never read", "tax.txt")] },
      );
      const id = await s.task("Add the totals. [[write:totals.txt]]");
      const runs = (await s.history(id)).reverse();
      expect(runs.map((run) => [run.round, Boolean(run.sentBackAt)])).toEqual([[1, true], [2, true], [3, false]]);
      expect(s.reviewsRun()).toBe(3);
      expect(s.notices(id).filter((text) => text.includes("sent"))).toHaveLength(2);
      // Nothing is paused: the decision card is what the person sees.
      expect((await s.row(id)).automationPaused).toBeUndefined();
    } finally {
      await s.stop();
    }
  }, 120_000);

  it("does not review a reply that ends with the waiting line, and reviews the work unprompted once a person's message is answered", async () => {
    const s = start(newWorld(), { autoReview: "on" });
    try {
      await s.configure();
      const id = await s.task("Add the totals. [[write:totals.txt]] [[ask]]");
      expect((await s.row(id)).commits).toBe(1);
      expect(s.saved(id).lastTurn).toMatchObject({ outcome: "finished", waiting: "Which currency should totals use?" });
      expect(s.reviewsRun()).toBe(0);
      // The task's row says what it is waiting for, so a screen can ask the person for the answer.
      expect((await s.row(id)).waitingFor).toBe("Which currency should totals use?");
      // The line is the machine's: the transcript shows the reply without it.
      const reply = s.transcript(id).filter((message) => message.role === "assistant").at(-1)!.text;
      expect(reply).toBe("I need to know one thing first.");

      // The person answers. Automation waits only while the task works on the answer: nothing is paused,
      // and when the reply ends the new work is reviewed with nobody pressing Resume.
      await s.message(id, "Use euros. [[write:currency.txt]]");
      await s.settle(id);
      expect((await s.row(id)).commits).toBe(2);
      // The answer was given and the next reply finished the work: nothing is waited for.
      expect((await s.row(id)).waitingFor).toBeUndefined();
      expect((await s.row(id)).automationPaused).toBeUndefined();
      expect(s.saved(id).automationPaused).toBeUndefined();
      expect(s.transcript(id).some((message) => /^Automation (paused|resumed)/.test(message.text))).toBe(false);
      expect(s.reviewsRun()).toBe(1);
      expect(s.notices(id)).toEqual([expect.stringMatching(/^Automation: started a review of [0-9a-f]{7} /)]);
      expect((await s.row(id)).latestReview).toMatchObject({ verdict: "approve", round: 1, stale: false });

      // A second message whose reply asks something is not reviewed: the rule for a waiting reply is unchanged.
      await s.message(id, "And the rounding? [[write:rounding.txt]] [[ask]]");
      await s.settle(id);
      expect((await s.row(id)).commits).toBe(3);
      expect(s.reviewsRun()).toBe(1);
      expect((await s.row(id)).automationPaused).toBeUndefined();
    } finally {
      await s.stop();
    }
  }, 120_000);

  it("lets a review that was running when a message arrived finish, then reviews the message's commit and sends nothing from the old one", async () => {
    const s = start(newWorld(), { autoReview: "on", autoSendFindings: "blockers" });
    try {
      await s.configure();
      s.queue(
        { hold: true, verdict: "changes_requested", summary: "Totals break on an empty cart.", findings: [blocker("Totals are wrong for an empty cart", "totals.txt")] },
        { verdict: "approve", summary: "Fine.", findings: [] },
      );
      const id = await s.begin("Add the totals. [[write:totals.txt]]");
      await s.until("automation's review is running", async () => (await s.row(id)).latestReview?.status === "running");
      const first = (await s.row(id)).latestReview!.commitSha;

      // The message arrives while the review runs. The task works on it and commits; the review is still out.
      await s.message(id, "Add shipping as well. [[write:shipping.txt]]");
      await s.until("the reply ended with its commit", async () => { const row = await s.row(id); return !row.running && row.commits === 2; });
      await s.feature.automation.idle();
      expect(s.reviewsRun()).toBe(1);
      expect((await s.row(id)).latestReview?.status).toBe("running");
      expect((await s.row(id)).automationPaused).toBeUndefined();

      // The review of the first commit ends with a blocker. The task has moved on, so its findings are not
      // sent: the commit the task is on now is reviewed, and that review is the one that counts.
      s.releaseReview();
      await s.settle(id);
      expect(s.reviewsRun()).toBe(2);
      const runs = (await s.history(id)).reverse();
      expect(runs).toHaveLength(2);
      expect(runs[0]).toMatchObject({ commitSha: first, status: "completed" });
      expect(runs[0]!.sentBackAt).toBeUndefined();
      expect(runs[1]!.commitSha).not.toBe(first);
      expect(runs[1]).toMatchObject({ status: "completed", verdict: "approve" });
      expect(s.taskPrompts().filter((text) => text.includes("Please address the findings"))).toEqual([]);
      expect(s.notices(id).filter((text) => text.startsWith("Automation: started a review of "))).toHaveLength(2);
      expect(s.notices(id).some((text) => text.includes("sent"))).toBe(false);
      expect((await s.row(id)).latestReview).toMatchObject({ verdict: "approve", stale: false });
      expect((await s.row(id)).automationPaused).toBeUndefined();
    } finally {
      s.releaseReview();
      await s.stop();
    }
  }, 120_000);

  it("stays paused after Stop, through later messages, until the person resumes it", async () => {
    const s = start(newWorld(), { autoReview: "on" });
    try {
      await s.configure();
      const id = await s.task("Add the totals. [[write:totals.txt]] [[ask]]");
      expect(s.reviewsRun()).toBe(0);
      // What the Stop route records beside ending the turn.
      await s.chat.pauseAutomationForPerson("alpha", id, "You stopped the task.");
      expect((await s.row(id)).automationPaused).toMatchObject({ reason: "You stopped the task." });
      expect((await s.row(id)).automationPaused?.by).toBeUndefined();
      expect(s.transcript(id).some((message) => message.text === "Automation paused for this task: You stopped the task. Resume it when you want it to carry on.")).toBe(true);

      // A message is answered and its reply finishes the work. That ends nothing: Stop was their decision.
      await s.message(id, "Use euros. [[write:currency.txt]]");
      await s.settle(id);
      expect((await s.row(id)).commits).toBe(2);
      expect((await s.row(id)).automationPaused?.reason).toBe("You stopped the task.");
      expect(s.reviewsRun()).toBe(0);

      await s.chat.setTaskAutomationPaused("alpha", id, null);
      await s.settle(id);
      expect(s.reviewsRun()).toBe(1);
      expect(s.transcript(id).some((message) => message.text === "Automation resumed for this task.")).toBe(true);
      expect((await s.row(id)).latestReview).toMatchObject({ verdict: "approve", round: 1 });
    } finally {
      await s.stop();
    }
  }, 120_000);

  it("releases at start the pauses an earlier version left for a message, and no other pause", async () => {
    const world = newWorld();
    // Nothing automatic yet: three tasks finish their work unreviewed.
    const first = start(world, {});
    await first.configure();
    const messaged = await first.task("Add the totals. [[write:totals.txt]]");
    const stopped = await first.task("Add shipping. [[write:shipping.txt]]");
    const failed = await first.task("Add tax. [[write:tax.txt]]");
    await first.stop();

    const path = join(world.dataDir, "project-chat.json");
    const rows = JSON.parse(readFileSync(path, "utf8")) as Record<string, Record<string, unknown>>;
    const at = new Date().toISOString();
    rows[`alpha\u0000${messaged}`]!.automationPaused = { reason: "You sent the task a message.", at };
    rows[`alpha\u0000${stopped}`]!.automationPaused = { reason: "You stopped the task.", at };
    // The same words from automation itself would be a stop of its own, which only a person ends.
    rows[`alpha\u0000${failed}`]!.automationPaused = { reason: "You sent the task a message.", at, by: "automation" };
    writeFileSync(path, JSON.stringify(rows));

    const second = start(world, { autoReview: "on" });
    try {
      await second.configure();
      // What the Bridge does once after it starts.
      await second.chat.resumeInterruptedTasks();
      for (const id of [messaged, stopped, failed]) await second.settle(id);
      expect((await second.row(messaged)).automationPaused).toBeUndefined();
      expect(second.saved(messaged).automationPaused).toBeUndefined();
      expect(second.transcript(messaged).filter((message) => message.text === "Automation resumed for this task: a message to a task no longer pauses it.")).toHaveLength(1);
      // Released, it is looked at like any other task: its finished work is reviewed.
      expect((await second.row(messaged)).latestReview).toMatchObject({ verdict: "approve", round: 1 });
      expect(second.reviewsRun()).toBe(1);
      expect((await second.row(stopped)).automationPaused).toEqual({ reason: "You stopped the task.", at });
      expect((await second.row(failed)).automationPaused).toEqual({ reason: "You sent the task a message.", at, by: "automation" });
      expect(await second.history(stopped)).toEqual([]);
      expect(await second.history(failed)).toEqual([]);
      // A second start finds nothing left to release.
      expect(second.chat.releaseMessagePauses()).toBe(0);
    } finally {
      await second.stop();
    }
  }, 120_000);

  it("does not pause a task whose settings are all off when a person presses Stop", async () => {
    const s = start(newWorld(), {});
    try {
      await s.configure();
      const id = await s.task("Add the totals. [[write:totals.txt]]");
      await s.chat.pauseAutomationForPerson("alpha", id, "You stopped the task.");
      expect((await s.row(id)).automationPaused).toBeUndefined();
      expect(s.transcript(id).some((message) => message.text.includes("Automation"))).toBe(false);
    } finally {
      await s.stop();
    }
  }, 60_000);

  it("acts once across a restart, and pauses with the account named after a usage limit", async () => {
    const world = newWorld();
    const first = start(world, { autoReview: "on" });
    await first.configure();
    first.queue({ verdict: "approve", summary: "Fine.", findings: [] });
    const id = await first.task("Add the totals. [[write:totals.txt]]");
    const other = await first.task("Add shipping. [[write:shipping.txt]]");
    expect(first.reviewsRun()).toBe(2);
    // The review, and the one line that says the task is ready and the merge is not automatic.
    expect(first.saved(id).automationActed).toEqual([expect.stringMatching(/^review:[0-9a-f]{40}$/), expect.stringMatching(/^ready:[0-9a-f]{40}:off$/)]);
    await first.stop();

    // The second task's last turn is rewritten as one that ran into its account's limit, with new work unreviewed.
    const path = join(world.dataDir, "project-chat.json");
    const rows = JSON.parse(readFileSync(path, "utf8")) as Record<string, Record<string, unknown>>;
    rows[`alpha\u0000${other}`]!.lastTurn = { outcome: "failed", at: new Date().toISOString(), usageLimit: "Account “Work” reached its usage limit." };
    writeFileSync(path, JSON.stringify(rows));

    const second = start(world, { autoReview: "on" });
    try {
      // What the Bridge does once after it starts.
      await second.chat.resumeInterruptedTasks();
      await second.settle(id);
      await second.settle(other);
      expect(second.reviewsRun()).toBe(2);
      expect(await second.history(id)).toHaveLength(1);
      expect(second.notices(id)).toHaveLength(1);
      expect((await second.row(other)).automationPaused).toMatchObject({ reason: "Account “Work” reached its usage limit.", by: "automation" });
      expect(second.transcript(other).filter((message) => message.text.startsWith("Automation paused for this task: Account “Work” reached its usage limit.")))
        .toHaveLength(1);
    } finally {
      await second.stop();
    }
  }, 120_000);
});

describe("a pull request's failed checks, end to end", () => {
  const SENT = { autoReview: "on", autoSendFindings: "blockers", autoResolveConflicts: "on", autoMerge: "on" } as const;
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();
  const semgrep = (conclusion: string | null) => ({
    __typename: "CheckRun", name: "Semgrep", workflowName: "security", status: conclusion ? "COMPLETED" : "IN_PROGRESS", conclusion,
    detailsUrl: "https://example.test/o/r/actions/runs/5001/job/61",
  });
  /** The pull request's head on the remote: what GitHub's checks are about. */
  const remoteHead = (world: World) => git(world.origin!, "for-each-ref", "--format=%(objectname)", "refs/heads/task/").split(/\r?\n/).filter(Boolean)[0] ?? "";
  const handovers = (s: ReturnType<typeof start>) => s.taskPrompts().filter((text) => text.includes(FAILED_CHECKS_SEND_PREFIX));
  const paused = (s: ReturnType<typeof start>, id: string) => s.saved(id).automationPaused as { reason: string; by?: string } | undefined;
  /** Waits until `done` holds with the task at rest. */
  const until = async (s: ReturnType<typeof start>, id: string, done: () => boolean | Promise<boolean>, what: string) => {
    for (let i = 0; i < 1600; i++) {
      await s.feature.automation.idle();
      if (!(await s.row(id)).running && s.feature.activeRuns === 0 && await done()) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`${what}: ${JSON.stringify(s.notices(id))}`);
  };

  it("does not open another pull request for a commit whose own was closed without being merged", async () => {
    const s = start(newWorld({ remote: true }), { autoReview: "on" });
    try {
      await s.configure();
      s.github.control.rollup = () => [semgrep(null)];
      const id = await s.task("Change line two. [[two:two from the task]]");
      const folder = await s.chat.sessionFolder(s.project, id);
      await s.chat.openPr({ key: s.project.key, folder, session: id }, { merge: false });
      await until(s, id, async () => (await s.row(id)).pr?.state === "open", "no pull request was opened");
      // The person closes it on GitHub, and later switches automatic merging on.
      s.github.prs[0]!.state = "CLOSED";
      await s.chat.setTaskAutomation(s.project.key, id, { autoMerge: "on" });
      s.feature.automation.notifyAll();
      await until(s, id, async () => (await s.row(id)).automationStatus?.state === "stalled", "the task was not given back");
      expect((await s.row(id)).automationStatus?.detail).toBe(
        "Pull request #101 was closed without being merged, so Meridian does not open another for the same work. Press Open PR if you want one.");
      expect((await s.row(id)).pr?.state).toBe("closed");
      expect(s.github.prs).toHaveLength(1);
      expect(s.github.seen.merges).toEqual([]);
    } finally {
      await s.stop();
    }
  }, 120_000);

  it("approved, then a check fails on GitHub: the task is told, fixes it, the fix is reviewed, and it merges once the new commit passes", async () => {
    const world = newWorld({ remote: true });
    const s = start(world, SENT);
    try {
      await s.configure();
      // The local review approves; GitHub's Semgrep fails that very commit, and passes any later one.
      let failedAt = "";
      s.github.control.rollup = () => {
        const head = remoteHead(world);
        failedAt ||= head;
        return [semgrep(head === failedAt ? "FAILURE" : "SUCCESS"), { __typename: "CheckRun", name: "tests", status: "COMPLETED", conclusion: "SUCCESS" }];
      };
      const id = await s.begin("Change line two. [[two:two from the task]]");
      const landed = await s.merged(id);
      expect(landed.pr).toMatchObject({ state: "merged", number: 101 });
      expect(s.github.seen.merges).toHaveLength(1);

      // Told once, with the pull request, the commit that failed, the check and its run.
      const [message] = handovers(s);
      expect(handovers(s)).toHaveLength(1);
      expect(message).toContain(`${FAILED_CHECKS_SEND_PREFIX} #101 (https://example.test/o/r/pull/101) at commit ${failedAt}, which is the commit your copy is on.`);
      expect(message).toContain('- "Semgrep" (workflow "security"), run 5001, job 61: https://example.test/o/r/actions/runs/5001/job/61');
      // What merged is the fix, not the commit whose check failed, and it was reviewed on the way.
      expect(remoteHead(world) || failedAt).toBeTruthy();
      expect(s.github.mainFile("shared.txt")).toBe("one\ntwo from the task\nthree");
      expect(s.reviewsRun()).toBe(2);
      expect(s.notices(id).filter((text) => text.startsWith("Automation"))).toEqual([
        expect.stringMatching(/^Automation: started a review of /),
        expect.stringMatching(/^Automation: opening a pull request for /),
        expect.stringMatching(new RegExp(`^Automation: sent the failed checks of pull request #101 at ${failedAt.slice(0, 7)} back to the task \\(Semgrep; “Send findings automatically: blockers” is on; commit 1 of 2\\)\\.$`)),
        expect.stringMatching(/^Automation: started a review of /),
        expect.stringMatching(/^Automation: merging pull request #101 at [0-9a-f]{7}\. The review approved it and its checks passed /),
      ]);
      // Never paused on the way: nobody had to relay anything.
      expect(s.notices(id).some((text) => text.startsWith("Automation paused"))).toBe(false);
    } finally {
      await s.stop();
    }
  }, 240_000);

  it("a check fails on the task and on main, main is fixed and brought in, and a different check fails on the new commit: nobody is asked at all", async () => {
    const world = newWorld({ remote: true });
    const s = start(world, SENT);
    try {
      await s.configure();
      const check = (name: string, conclusion: string) => ({ __typename: "CheckRun", name, status: "COMPLETED", conclusion });
      // Commit A: "lint" fails, as it does on main. Commit B (main brought in): "lint" passes and "bench"
      // fails, which passes on main. Any later commit passes both.
      let a = "";
      let b = "";
      let mainLint = "FAILURE";
      s.github.control.rollup = () => {
        const head = remoteHead(world);
        a ||= head;
        if (head !== a) b ||= head;
        if (head === a) return [check("lint", "FAILURE"), check("bench", "SUCCESS")];
        return [check("lint", "SUCCESS"), check("bench", head === b ? "FAILURE" : "SUCCESS")];
      };
      s.github.control.base = () => [{ oid: git(world.origin!, "rev-parse", "refs/heads/main"), checks: [check("lint", mainLint), check("bench", "SUCCESS")] }];
      const id = await s.begin("Change line two. [[two:two from the task]]");
      // 1. The failure is main's: the task is not asked to fix it and nobody is asked anything. It waits.
      await s.until("the task to wait for main", async () => {
        const row = await s.row(id);
        return Boolean(row.pr?.checksOnBase?.waiting) && row.automationStatus?.state === "waiting_base";
      });
      const waiting = await s.row(id);
      expect(waiting.automationPaused ?? null).toBeNull();
      expect(waiting.pr?.checksOnBase).toMatchObject({ headSha: a, base: "main", failed: ["lint"] });
      expect(handovers(s)).toEqual([]);
      expect(s.github.seen.merges).toEqual([]);

      // 2. Main is fixed by a commit from somewhere else. Nobody presses or says anything.
      writeFileSync(join(world.repo, "lint-fix.txt"), "fixed on main\n", "utf8");
      git(world.repo, "add", "-A");
      git(world.repo, "commit", "-q", "-m", "Fix lint on main");
      git(world.repo, "push", "-q", "origin", "main");
      mainLint = "SUCCESS";

      // 3. Meridian brings main in, which is commit B, and "bench" fails on it. That failure is the task's
      // own, so it is sent to the task, its fix is reviewed, and the fix merges.
      const landed = await s.merged(id);
      expect(landed.pr).toMatchObject({ state: "merged", number: 101 });
      expect(b).not.toBe("");
      expect(b).not.toBe(a);
      expect(s.github.seen.merges).toHaveLength(1);
      expect(s.github.mainFile("lint-fix.txt")).toBe("fixed on main");
      const sent = handovers(s);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain(`at commit ${b}, which is the commit your copy is on.`);
      expect(sent[0]).toContain('"bench"');
      expect(sent[0]).not.toContain('"lint"');
      const said = s.notices(id);
      const order = [
        "the checks of main pass again, so main is being brought into the task's branch",
        `Automation: sent the failed checks of pull request #101 at ${b.slice(0, 7)} back to the task (bench;`,
        "Automation: merging pull request #101",
      ].map((part) => said.findIndex((text) => text.includes(part)));
      expect(order.every((at) => at >= 0)).toBe(true);
      expect([...order].sort((x, y) => x - y)).toEqual(order);
      // Nothing about commit A or commit B ever waited for a person.
      expect(said.filter((text) => text.startsWith("Automation paused"))).toEqual([]);
      // The fix for "bench" is new work and was reviewed before it merged.
      expect(said.some((text) => text.startsWith("Automation: started a review of"))).toBe(true);
      expect(s.reviewsRun()).toBeGreaterThanOrEqual(2);
    } finally {
      await s.stop();
    }
  }, 300_000);

  it("is a person's when sending back is off, is not sent over a pause, and goes when they resume", async () => {
    // Opted out: the failure is reported and the task waits, exactly as before.
    const off = start(newWorld({ remote: true }), { autoReview: "on", autoMerge: "on" });
    try {
      await off.configure();
      off.github.control.rollup = () => [semgrep("FAILURE")];
      const id = await off.begin("Change line two. [[two:two from the task]]");
      await until(off, id, () => Boolean(paused(off, id)), "automation did not stop for the failed check");
      expect(paused(off, id)).toMatchObject({ by: "automation", reason: "Checks failed on pull request #101: Semgrep." });
      expect(handovers(off)).toEqual([]);
      expect(off.github.seen.merges).toEqual([]);
    } finally {
      await off.stop();
    }

    // Sending back is on, and the person pauses the task while its checks are still running.
    const world = newWorld({ remote: true });
    const s = start(world, SENT);
    try {
      await s.configure();
      let conclusion: string | null = null;
      s.github.control.rollup = () => [semgrep(conclusion)];
      const id = await s.begin("Change line two. [[two:two from the task]]");
      await until(s, id, async () => (await s.row(id)).pr?.state === "open", "no pull request was opened");
      await s.chat.setTaskAutomationPaused("alpha", id, { reason: "Paused by you." });
      conclusion = "FAILURE";
      // Told about the task from every side, several re-reads later: nothing is sent over the pause.
      s.feature.automation.notifyAll();
      await s.chat.projectStatus(s.project, id);
      await new Promise((resolve) => setTimeout(resolve, 300));
      await s.settle(id);
      expect(handovers(s)).toEqual([]);
      expect(paused(s, id)).toMatchObject({ reason: "Paused by you." });
      // They resume it: now it is sent, and the passing fix merges.
      conclusion = null;
      const failedAt = remoteHead(world);
      s.github.control.rollup = () => [semgrep(remoteHead(world) === failedAt ? "FAILURE" : "SUCCESS")];
      await s.chat.setTaskAutomationPaused("alpha", id, null);
      await s.merged(id);
      expect(handovers(s)).toHaveLength(1);
    } finally {
      await s.stop();
    }
  }, 300_000);

  it("sends back two failing commits in a row, then stops with one question for the person, and sends nothing more after a restart", async () => {
    const world = newWorld({ remote: true });
    const first = start(world, SENT);
    let id = "";
    const heads: string[] = [];
    try {
      await first.configure();
      // Every commit fails the check.
      first.github.control.rollup = () => {
        const head = remoteHead(world);
        if (head && !heads.includes(head)) heads.push(head);
        return [semgrep("FAILURE")];
      };
      id = await first.begin("Change line two. [[two:two from the task]]");
      await until(first, id, () => Boolean(paused(first, id)), "automation did not stop after its attempts");
      expect(handovers(first)).toHaveLength(2);
      // Two different commits were sent, each once.
      const sentFor = handovers(first).map((text) => /at commit ([0-9a-f]{40})/.exec(text)?.[1]);
      expect(new Set(sentFor).size).toBe(2);
      expect(paused(first, id)).toMatchObject({
        by: "automation",
        reason: "The check “Semgrep” still fails on pull request #101 after the task tried to fix it twice. Let it try again, merge anyway, or leave it?",
      });
      // Each fix was reviewed before its checks were read: the first review and one per fix.
      expect(first.reviewsRun()).toBe(3);
      expect(first.github.seen.merges).toEqual([]);
    } finally {
      await first.stop();
    }

    // A Bridge started again, and a person who resumes without changing anything: nothing is sent again.
    const second = start(world, SENT);
    try {
      await second.configure();
      // GitHub is the same GitHub: it still has the pull request, and the check still fails.
      second.github.prs.push(...first.github.prs);
      second.github.control.rollup = () => [semgrep("FAILURE")];
      await second.chat.resumeInterruptedTasks();
      second.feature.automation.notifyAll();
      await second.settle(id);
      await second.chat.setTaskAutomationPaused("alpha", id, null);
      await second.settle(id);
      second.feature.automation.notify("alpha", id);
      await second.settle(id);
      expect(handovers(second)).toHaveLength(2);
      expect(second.github.seen.merges).toEqual([]);
      expect(second.reviewsRun()).toBe(3);
    } finally {
      await second.stop();
    }
  }, 300_000);

  it("stops with the task's own reason when it needs a person, and with the plain fact when it made no commit", async () => {
    for (const [mode, reason] of [
      ["ask", "Checks failed on pull request #101: Semgrep. They were sent to the task, which is waiting for you: The scanner needs a token I do not have."],
      ["idle", "Checks failed on pull request #101: Semgrep. They were sent to the task for this commit and it made no new commit."],
    ] as const) {
      const world = newWorld({ remote: true });
      writeFileSync(join(world.scripts, "checks-mode.txt"), mode);
      const s = start(world, SENT);
      try {
        await s.configure();
        s.github.control.rollup = () => [semgrep("FAILURE")];
        const id = await s.begin("Change line two. [[two:two from the task]]");
        await until(s, id, () => Boolean(paused(s, id)), `automation did not stop (${mode})`);
        expect(handovers(s)).toHaveLength(1);
        expect(paused(s, id)).toMatchObject({ by: "automation", reason });
        expect(s.github.seen.merges).toEqual([]);
      } finally {
        await s.stop();
      }
    }
  }, 300_000);

  it("sends them for an approved task whose merge is left to a person, when its pull request is seen to have failed", async () => {
    const world = newWorld({ remote: true });
    const s = start(world, { autoReview: "on", autoSendFindings: "blockers" });
    try {
      await s.configure();
      const id = await s.task("Change line two. [[two:two from the task]]");
      expect(s.transcript(id).filter((message) => message.role === "notice").at(-1)?.text).toBe("Ready to merge. Not merged automatically: “Merge automatically” is off in the general settings.");
      // The person opens the pull request; its check fails on that commit and passes the fix.
      let failedAt = "";
      s.github.control.rollup = () => {
        const head = remoteHead(world);
        failedAt ||= head;
        return [semgrep(head === failedAt ? "FAILURE" : "SUCCESS")];
      };
      await s.chat.openPr({ ...s.project, folder: (await s.row(id)).folder!, session: id }, { merge: false });
      await until(s, id, () => handovers(s).length === 1 && s.reviewsRun() === 2, "the failed check was not sent and its fix reviewed");
      // The fix is reviewed and left ready: the merge is still the person's.
      expect(s.github.seen.merges).toEqual([]);
      expect((await s.row(id)).pr?.state).toBe("open");
      expect(paused(s, id)).toBeUndefined();
    } finally {
      await s.stop();
    }
  }, 240_000);
});

describe("automatic merge, end to end", () => {
  const ALL = { autoReview: "on", autoResolveConflicts: "on", autoMerge: "on" } as const;

  it("waits for the pull request's checks, merges once, and counts the merge as work a restart waits for", async () => {
    const world = newWorld({ remote: true });
    // First with the review automated and the merge not: the task stops at ready to merge.
    const first = start(world, { autoReview: "on" });
    await first.configure();
    const id = await first.task("Change line two. [[two:two from the task]]");
    expect(first.reviewsRun()).toBe(1);
    expect(first.transcript(id).filter((message) => message.role === "notice").at(-1)?.text).toBe("Ready to merge. Not merged automatically: “Merge automatically” is off in the general settings.");
    expect(first.github.prs).toHaveLength(0);
    await first.stop();

    // The Bridge restarts between the approval and the merge, and the merge is switched on.
    const second = start(world, ALL);
    try {
      await second.configure();
      // The pull request made by this Bridge keeps its checks running for a while.
      let checks: "IN_PROGRESS" | "COMPLETED" = "IN_PROGRESS";
      second.github.control.rollup = () => [{ __typename: "CheckRun", name: "tests", status: checks, conclusion: checks === "COMPLETED" ? "SUCCESS" : null }];
      second.github.control.onMerge = () => second.chat.restartBlockers;
      await second.chat.resumeInterruptedTasks();
      for (let i = 0; i < 400 && !second.notices(id).some((text) => text.includes("opening a pull request")); i++) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await second.settle(id);
      // Several re-reads later the checks are still running, and nothing has merged.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(second.github.seen.merges).toEqual([]);
      expect((await second.row(id)).pr?.state).toBe("open");
      checks = "COMPLETED";
      const landed = await second.merged(id);
      expect(landed.pr).toMatchObject({ state: "merged", number: 101 });
      expect(second.github.seen.merges).toHaveLength(1);
      expect(second.github.mainFile("shared.txt")).toBe("one\ntwo from the task\nthree");
      // While GitHub was merging, the merge held a restart back.
      expect(second.github.seen.duringMerge).toEqual([expect.objectContaining({ shipping: 1 })]);
      expect(second.chat.restartBlockers.shipping).toBe(0);
      expect(second.notices(id).filter((text) => text.startsWith("Automation:"))).toEqual([
        expect.stringMatching(/^Automation: started a review of /),
        expect.stringMatching(/^Automation: opening a pull request for [0-9a-f]{7}\. It is merged once its checks have passed \(“Merge automatically” is on\)\.$/),
        expect.stringMatching(/^Automation: merging pull request #101 at [0-9a-f]{7}\. The review approved it and its checks passed /),
      ]);
      // Told again, from two places: nothing merges twice and no second review runs.
      second.feature.automation.notifyAll();
      second.feature.automation.notify("alpha", id);
      await second.feature.automation.idle();
      expect(second.github.seen.merges).toHaveLength(1);
      expect(second.reviewsRun()).toBe(1);
    } finally {
      await second.stop();
    }
  }, 180_000);

  it.each([
    ["Hold UI changes", { holdUiChanges: "on" }, "ready:HEAD:ui", "holdUiChanges", "UI files changed, and “Hold UI changes” is on for this task only"],
    ["Merge automatically", { autoMerge: "off" }, "ready:HEAD:off", "autoMerge", "“Merge automatically” is off for this task only"],
  ] as const)("merges by itself once the task's own “%s” is cleared, although it had said that the merge was left to the person", async (_name, own, key, setting, detail) => {
    const s = start(newWorld({ remote: true }), { ...ALL, holdUiChanges: "off", holdDeepLane: "off" });
    try {
      await s.configure();
      const id = await s.begin("Add the panel. [[hold]] [[write:panel.css]]");
      await s.chat.setTaskAutomation("alpha", id, { ...own, autoSendFindings: "blockers" });
      s.releaseTask();
      await s.until("the merge was left to the person", async () => (await s.row(id)).automationStatus?.state === "held");
      const held = await s.row(id);
      expect(held.automationStatus).toEqual({ state: "held", detail, setting });
      expect(taskAnswer(held)).toMatchObject({ step: "ship_merge", label: "Ship & Merge", happened: expect.stringContaining(detail) });
      expect(taskAnswer(held).alternatives).toEqual([expect.objectContaining({ step: "use_project_setting", setting })]);
      expect(s.saved(id).automationActed).toContain(key.replace("HEAD", held.latestReview!.commitSha!));
      expect(s.github.seen.merges).toEqual([]);

      // What the card's button sends, once. The task's other choice, and everybody else's settings, stay.
      const answer = await s.chat.setTaskAutomation("alpha", id, { [setting]: null });
      expect(answer.overrides).toEqual({ autoSendFindings: "blockers" });
      // At once, before automation has looked: the merge is Meridian's again and the card asks for nothing.
      const next = await s.row(id);
      expect(next.automationStatus?.state).not.toBe("held");
      expect(taskAnswer(next).needsYou).toBe(false);
      await s.merged(id);
      expect(s.github.seen.merges).toHaveLength(1);
      expect(s.reviewsRun()).toBe(1);
    } finally {
      await s.stop();
    }
  }, 120_000);

  it("says what still holds the merge when the task's own hold is cleared and another applies", async () => {
    const s = start(newWorld({ remote: true }), { ...ALL, holdUiChanges: "off", holdDeepLane: "on" });
    try {
      await s.configure();
      const id = await s.begin("Add the panel. [[hold]] [[write:panel.css]]");
      await s.chat.setTaskAutomation("alpha", id, { holdUiChanges: "on" });
      s.chat.setTaskReviewLane("alpha", id, "deep");
      s.releaseTask();
      await s.until("the merge was left to the person", async () => (await s.row(id)).automationStatus?.setting === "holdUiChanges");
      await s.chat.setTaskAutomation("alpha", id, { holdUiChanges: null });
      await s.until("the other hold was named", async () => (await s.row(id)).automationStatus?.setting === "holdDeepLane");
      await s.settle(id);
      const answer = taskAnswer(await s.row(id));
      expect(answer.happened).toContain("Meridian left the merge to you: Deep review lane, and “Hold Deep-lane tasks” is on in the general settings.");
      // Not the task's own setting, so there is nothing of the task's to put back.
      expect(answer.alternatives).toEqual([]);
      expect(s.github.seen.merges).toEqual([]);
    } finally {
      await s.stop();
    }
  }, 120_000);

  it("does not push, sync or merge a task that started answering a message while its merge was on its way to the lock", async () => {
    const world = newWorld({ remote: true });
    // Nothing automatic: this is the Merge PR call itself, which automation's merge goes through too.
    const s = start(world, {});
    try {
      await s.configure();
      const id = await s.task("Change line two. [[two:two from the task]]");
      const project = { key: "alpha", folder: await s.chat.sessionFolder(s.project, id), session: id };
      await s.chat.openPr(project, { merge: false });
      await s.settle(id);
      expect((await s.row(id)).pr).toMatchObject({ state: "open", number: 101 });
      // The base gains a commit, so the merge's own sync would add a merge commit to the task's copy.
      const clone = join(world.scripts, "base-clone");
      execFileSync("git", ["clone", "-q", world.origin!, clone], { stdio: "pipe" });
      writeFileSync(join(clone, "other.txt"), "from the base\n");
      for (const args of [["add", "-A"], ["-c", "user.name=Base", "-c", "user.email=base@example.test", "commit", "-q", "-m", "base moves"], ["push", "-q", "origin", "main"]]) {
        execFileSync("git", args, { cwd: clone, stdio: "pipe" });
      }
      const head = () => execFileSync("git", ["rev-parse", "HEAD"], { cwd: project.folder, stdio: "pipe" }).toString().trim();
      const before = head();

      // The merge is asked for, and before it has the project's merge lock a message starts the task working.
      const merge = s.chat.openPr(project, { merge: true });
      s.chat.send(project, "One more thing. [[write:more.txt]] [[hold]]", []);
      await expect(merge).rejects.toMatchObject({ status: 409, detail: { busy: true } });
      // Git was not touched under the working task: no sync commit in its copy, and nothing merged.
      expect((await s.row(id)).running).toBe(true);
      expect(head()).toBe(before);
      expect(existsSync(join(project.folder, "other.txt"))).toBe(false);
      expect(s.github.seen.merges).toEqual([]);

      s.releaseTask();
      await s.settle(id);
      expect((await s.row(id)).pr?.state).toBe("open");
      expect((await s.row(id)).merging).toBeFalsy();
      // At rest again, the same call merges.
      await s.chat.openPr(project, { merge: true });
      expect((await s.merged(id)).pr?.state).toBe("merged");
      expect(s.github.seen.merges).toHaveLength(1);
    } finally {
      s.releaseTask();
      await s.stop();
    }
  }, 180_000);

  it("merges two approved tasks of one project one at a time: the second conflicts, is resolved, checked and then merged", async () => {
    const s = start(newWorld({ remote: true }), ALL);
    try {
      await s.configure();
      // Both start from the same commit and change the same line.
      const a = await s.begin("Change line two. [[two:two from A]]");
      const b = await s.begin("Change line two. [[two:two from B]]");
      const [landedA, landedB] = await Promise.all([s.merged(a), s.merged(b)]);
      expect(landedA.pr?.state).toBe("merged");
      expect(landedB.pr?.state).toBe("merged");
      expect(s.github.seen.merges).toHaveLength(2);
      // Whichever merged second went through resolution: both changes are on main.
      const main = s.github.mainFile("shared.txt").split("\n");
      expect(main).toContain("two from A");
      expect(main).toContain("two from B");
      expect(main).toHaveLength(4);
      const [, secondBranch] = s.github.seen.merges;
      const second = [landedA, landedB].find((task) => task.branch === secondBranch)?.id;
      expect(second).toBeTruthy();
      const later = s.notices(second!);
      expect(later.some((text) => text.includes("asked the task to resolve the pull request's conflicts"))).toBe(true);
      // The resolution was reviewed, as a conflict check, before the merge.
      const order = ["asked the task to resolve", "started a review of", "merging pull request"].map((part) => later.map((text) => text.includes(part)).lastIndexOf(true));
      expect(order.every((at) => at >= 0)).toBe(true);
      expect([...order].sort((x, y) => x - y)).toEqual(order);
      // Two first reviews and one conflict check.
      expect(s.reviewsRun()).toBe(3);
      expect(s.taskPrompts().filter((text) => text.includes("pull request has merge conflicts with"))).toHaveLength(1);
    } finally {
      await s.stop();
    }
  }, 240_000);
});

describe("a stop whose cause is over, end to end", () => {
  const ALL = { autoReview: "on", autoResolveConflicts: "on", autoMerge: "on" } as const;
  type Started = ReturnType<typeof start>;
  /** Waits until automation has stopped itself for the task, and everything has come to rest. */
  const stopped = async (s: Started, id: string) => {
    for (let i = 0; i < 2400 && !(await s.row(id)).automationPaused; i++) await new Promise((resolve) => setTimeout(resolve, 25));
    await s.settle(id);
    const pause = (await s.row(id)).automationPaused;
    if (!pause) throw new Error(`automation did not stop: ${JSON.stringify(s.notices(id))}`);
    return pause;
  };
  const check = (name: string, conclusion: string) => ({ __typename: "CheckRun", name, status: "COMPLETED", conclusion });

  it("carries on by itself, after a restart too, once the failed check passes on a rerun of the same commit", async () => {
    const world = newWorld({ remote: true });
    let tests = "FAILURE";
    const rollup = () => [check("tests", tests), check("lint", "SUCCESS"), check("docs", "SKIPPED")];
    const first = start(world, ALL);
    await first.configure();
    first.github.control.rollup = rollup;
    const id = await first.begin("Change line two. [[two:two from the task]]");
    const pause = await stopped(first, id);
    expect(pause).toMatchObject({
      reason: "Checks failed on pull request #101: tests.", by: "automation",
      cause: { kind: "checks_failed", pr: 101, head: expect.stringMatching(/^[0-9a-f]{40}$/), failed: ["tests"] },
    });
    expect(first.saved(id).automationPaused).toEqual(pause);
    expect(first.notices(id).at(-1)).toBe("Automation paused for this task: Checks failed on pull request #101: tests. " +
      "It carries on by itself once Meridian sees those checks pass on the pull request's latest commit, or when you resume it.");
    // Told about the task again while the check still fails: the same stop, said once.
    first.feature.automation.notifyAll();
    await first.settle(id);
    expect((await first.row(id)).automationPaused).toEqual(pause);
    expect(first.notices(id).filter((text) => text.startsWith("Automation paused"))).toHaveLength(1);
    await first.stop();

    const second = start(world, ALL);
    try {
      second.github.prs.push(...first.github.prs);
      second.github.control.rollup = rollup;
      // The Bridge starts with the check still failing: the stop is as it was saved.
      await second.chat.resumeInterruptedTasks();
      await second.settle(id);
      expect((await second.row(id)).automationPaused).toEqual(pause);
      // The rerun skips the check: nothing passed, so nothing is lifted.
      tests = "SKIPPED";
      await second.chat.projectStatus(second.project, id);
      await second.settle(id);
      expect(second.saved(id).pr).toMatchObject({ checks: { state: "passed", succeeded: [] } });
      expect((await second.row(id)).automationPaused).toEqual(pause);
      expect(second.github.seen.merges).toEqual([]);
      // It runs and passes, on the same commit, and the pull request is read again.
      tests = "SUCCESS";
      // Both status reads say "passed". The named success alone must wake recovery without a sweep.
      await second.chat.projectStatus(second.project, id);
      const landed = await second.merged(id);
      expect(landed.pr).toMatchObject({ state: "merged", number: 101 });
      expect(landed.automationPaused).toBeUndefined();
      expect(second.github.seen.merges).toHaveLength(1);
      expect(second.reviewsRun()).toBe(1);
      const short = pause.cause!.head.slice(0, 7);
      expect(second.notices(id).slice(-2)).toEqual([
        `Automation resumed for this task: the checks that had failed on pull request #101 have passed at ${short}.`,
        expect.stringMatching(new RegExp(`^Automation: merging pull request #101 at ${short}\\. The review approved it and its checks passed `)),
      ]);
    } finally {
      await second.stop();
    }
  }, 180_000);

  it("carries on when the task's own finished reply moves the pull request to a new commit: the older commit's stop ends, the new commit is reviewed, and it merges only once its own checks pass", async () => {
    const world = newWorld({ remote: true });
    const s = start(world, ALL);
    try {
      await s.configure();
      const remoteHead = () => execFileSync("git", ["for-each-ref", "--format=%(objectname)", "refs/heads/task/"], { cwd: world.origin!, stdio: "pipe" })
        .toString().split(/\r?\n/).filter(Boolean)[0] ?? "";
      // "web" fails the first commit only. "bench" fails every later one until it is put right.
      let first = "";
      let bench = "FAILURE";
      s.github.control.rollup = () => {
        const head = remoteHead();
        first ||= head;
        return head === first ? [check("web", "FAILURE"), check("bench", "SUCCESS")] : [check("web", "SUCCESS"), check("bench", bench)];
      };
      const id = await s.begin("Change line two. [[two:two from the task]]");
      const stop = await stopped(s, id);
      expect(stop).toMatchObject({ by: "automation", cause: { kind: "checks_failed", pr: 101, failed: ["web"] } });
      expect(s.reviewsRun()).toBe(1);

      // A reply that commits and ends with the waiting line lifts nothing: the task said it is not finished.
      await s.message(id, "Look at the failing check. [[write:note.txt]] [[ask]]");
      await s.settle(id);
      expect((await s.row(id)).commits).toBe(2);
      expect((await s.row(id)).automationPaused).toEqual(stop);
      expect(s.reviewsRun()).toBe(1);

      // The person tells the task to carry on, and its reply ends by itself on a new commit. Nobody resumes
      // anything: the stop about the first commit ends, and the new commit is taken from the start. It is
      // reviewed, and its own failed check stops the task again. "web" passing was never what was waited for.
      await s.message(id, "Bring it up to date. [[write:fix.txt]]");
      await s.until("a stop for the new commit", async () => {
        const pause = (await s.row(id)).automationPaused;
        return Boolean(pause?.cause && pause.cause.head !== stop.cause!.head);
      });
      await s.settle(id);
      const again = (await s.row(id)).automationPaused!;
      expect(again).toMatchObject({ by: "automation", reason: "Checks failed on pull request #101: bench.", cause: { kind: "checks_failed", pr: 101, head: remoteHead(), failed: ["bench"] } });
      expect((await s.row(id)).commits).toBe(3);
      // The reply's own commit is on the row with how the reply ended: that is what ended the older stop.
      expect(s.saved(id).lastTurn).toMatchObject({ outcome: "finished", commit: again.cause!.head });
      expect(s.reviewsRun()).toBe(2);
      expect(s.github.seen.merges).toEqual([]);
      const carried = `Automation resumed for this task: it stopped for failed checks at ${stop.cause!.head.slice(0, 7)}, and the task has since finished a reply ` +
        `that moved pull request #101 to a new commit, ${again.cause!.head.slice(0, 7)}. That commit is looked at from the start.`;
      expect(s.notices(id).filter((text) => text.startsWith("Automation resumed"))).toEqual([carried]);
      expect(s.notices(id).some((text) => text.includes("You sent the task a message"))).toBe(false);

      // Told again with nothing changed, it stays stopped: nothing goes round.
      s.feature.automation.notifyAll();
      s.chat.pullRequestReadAgain("alpha", id);
      await s.settle(id);
      expect((await s.row(id)).automationPaused).toEqual(again);
      expect(s.reviewsRun()).toBe(2);

      // The check passes on that commit, the pull request is read again, and it merges.
      bench = "SUCCESS";
      await s.chat.projectStatus(s.project, id);
      s.chat.pullRequestReadAgain("alpha", id);
      const landed = await s.merged(id);
      expect(landed.pr?.state).toBe("merged");
      expect(s.reviewsRun()).toBe(2);
      expect(s.github.seen.merges).toHaveLength(1);
      const said = s.notices(id);
      const order = [carried, "Automation: started a review of", "Automation paused for this task: Checks failed on pull request #101: bench.",
        "Automation resumed for this task: the checks that had failed", "Automation: merging pull request"]
        .map((part) => said.map((text) => text.startsWith(part)).lastIndexOf(true));
      expect(order.every((at) => at >= 0)).toBe(true);
      expect([...order].sort((x, y) => x - y)).toEqual(order);
    } finally {
      await s.stop();
    }
  }, 240_000);

  it("carries on when a pull request that was still conflicted after both attempts is mergeable again", async () => {
    const world = newWorld({ remote: true });
    const origin = (...args: string[]) => execFileSync("git", args, { cwd: world.origin!, stdio: "pipe" }).toString().trim();
    let tests: "IN_PROGRESS" | "COMPLETED" = "IN_PROGRESS";
    const rollup = () => [{ __typename: "CheckRun", name: "tests", status: tests, conclusion: tests === "COMPLETED" ? "SUCCESS" : null }];
    // The task is approved and its pull request is open, waiting for checks.
    const first = start(world, ALL);
    await first.configure();
    first.github.control.rollup = rollup;
    const id = await first.begin("Change line two. [[two:two from the task]]");
    for (let i = 0; i < 2400 && (await first.row(id)).pr?.state !== "open"; i++) await new Promise((resolve) => setTimeout(resolve, 25));
    await first.settle(id);
    expect((await first.row(id)).pr).toMatchObject({ state: "open", number: 101 });
    await first.stop();

    // Both automatic attempts are used up, and the base then gains a change to the same line.
    const path = join(world.dataDir, "project-chat.json");
    const rows = JSON.parse(readFileSync(path, "utf8")) as Record<string, Record<string, unknown>>;
    rows[`alpha\u0000${id}`]!.automationResolves = 2;
    writeFileSync(path, JSON.stringify(rows));
    const before = origin("rev-parse", "refs/heads/main");
    const clone = join(world.scripts, "base-clone");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: clone, stdio: "pipe" });
    execFileSync("git", ["clone", "-q", world.origin!, clone], { stdio: "pipe" });
    writeFileSync(join(clone, "shared.txt"), "one\ntwo from the base\nthree\n");
    git("-c", "user.name=Base", "-c", "user.email=base@example.test", "commit", "-q", "-am", "Change line two on the base");
    git("push", "-q", "origin", "HEAD:main");

    const second = start(world, ALL);
    try {
      second.github.prs.push(...first.github.prs);
      second.github.control.rollup = rollup;
      await second.chat.resumeInterruptedTasks();
      const pause = await stopped(second, id);
      expect(pause).toMatchObject({
        reason: "The pull request still conflicts after 2 automatic attempts to resolve it.", by: "automation",
        cause: { kind: "conflict", pr: 101, head: expect.stringMatching(/^[0-9a-f]{40}$/) },
      });
      expect(second.taskPrompts().some((text) => text.includes("pull request has merge conflicts with"))).toBe(false);
      // The base's change is taken back: GitHub finds the pull request mergeable, at the next read of it.
      origin("update-ref", "refs/heads/main", before);
      tests = "COMPLETED";
      await second.chat.projectStatus(second.project, id);
      const landed = await second.merged(id);
      expect(landed.pr).toMatchObject({ state: "merged", number: 101 });
      expect(second.notices(id)).toContain(
        `Automation resumed for this task: GitHub now reports that pull request #101 has no conflicts with its base at ${pause.cause!.head.slice(0, 7)}.`);
      expect(second.saved(id).automationResolves).toBe(2);
      expect(second.taskPrompts().some((text) => text.includes("pull request has merge conflicts with"))).toBe(false);
      expect(second.github.seen.merges).toHaveLength(1);
      expect(second.github.mainFile("shared.txt")).toBe("one\ntwo from the task\nthree");
    } finally {
      await second.stop();
    }
  }, 180_000);
});

describe("an unreliable test and a failing base branch, end to end", () => {
  const ALL = { autoReview: "on", autoSendFindings: "blockers", autoResolveConflicts: "on", autoMerge: "on" } as const;
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();
  /** A check run of this repository's GitHub Actions, which can be run again. */
  const actions = (name: string, conclusion: string, runId: number) => ({
    __typename: "CheckRun", name, workflowName: "CI", status: "COMPLETED", conclusion, detailsUrl: `https://example.test/o/r/actions/runs/${runId}/job/1`,
  });
  const tip = (world: World, branch: string) => git(world.origin!, "rev-parse", `refs/heads/${branch}`);
  const said = (s: ReturnType<typeof start>, id: string) => s.transcript(id).filter((message) => message.role === "notice").map((message) => message.text);
  const handovers = (s: ReturnType<typeof start>) => s.taskPrompts().filter((text) => text.includes(FAILED_CHECKS_SEND_PREFIX));

  it("replays the evening: three approved tasks, a base whose test fails and then passes, and all three merge with nobody asked", async () => {
    const world = newWorld({ remote: true });
    const s = start(world, ALL);
    try {
      await s.configure();
      // "test" fails on main, and so on every pull request head that is checked while it does. A commit
      // keeps the result it got: running it again changes nothing, because main is what is broken.
      let broken = true;
      const results = new Map<string, string>();
      s.github.control.rollup = (branch) => {
        const head = tip(world, branch);
        if (!results.has(head)) results.set(head, broken ? "FAILURE" : "SUCCESS");
        return [actions("test", results.get(head)!, 5001), { __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "SUCCESS" }];
      };
      s.github.control.onRerun = () => true;
      s.github.control.base = () => [{ oid: tip(world, "main"), checks: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: broken ? "FAILURE" : "SUCCESS" }] }];

      const ids = [
        await s.begin("Add the first file. [[write:first.txt]]"),
        await s.begin("Add the second file. [[write:second.txt]]"),
        await s.begin("Add the third file. [[write:third.txt]]"),
      ];
      // Each is reviewed, approved, gets a pull request, fails "test", and comes to wait for main.
      for (const id of ids) {
        await s.until(`${id} to wait for main`, async () => {
          const row = await s.row(id);
          return Boolean(row.pr?.checksOnBase?.waiting) && row.automationStatus?.state === "waiting_base";
        });
      }
      for (const id of ids) {
        const row = await s.row(id);
        // Nothing is asked of anyone, and nothing was merged over the failure.
        expect(row.automationPaused ?? null).toBeNull();
        expect(row.pr?.checksOnBase).toMatchObject({ base: "main", failed: ["test"] });
        expect(said(s, id).filter((text) => text.includes("already fails on main"))).toHaveLength(1);
      }
      expect(s.github.seen.merges).toEqual([]);
      expect(handovers(s)).toEqual([]);
      // Each failed commit was run again once before the base was asked about.
      expect(s.github.seen.reruns).toEqual(["5001", "5001", "5001"]);

      // main is repaired by a commit from somewhere else, and its checks pass.
      writeFileSync(join(world.repo, "repair.txt"), "the test is fixed\n", "utf8");
      git(world.repo, "add", "-A");
      git(world.repo, "commit", "-q", "-m", "repair the test");
      git(world.repo, "push", "-q", "origin", "main");
      broken = false;

      // Nobody presses anything: every task brings main in, waits for its new commit's checks and merges.
      const landed = await Promise.all(ids.map((id) => s.merged(id)));
      expect(landed.map((task) => task.pr?.state)).toEqual(["merged", "merged", "merged"]);
      expect(s.github.seen.merges).toHaveLength(3);
      for (const name of ["first.txt", "second.txt", "third.txt"]) expect(s.github.mainFile(name)).toBe("made by the task");
      for (const id of ids) {
        const lines = said(s, id);
        expect(lines.filter((text) => text.includes("the checks of main pass again, so main is being brought into the task's branch"))).toHaveLength(1);
        expect(lines.some((text) => text.startsWith("Automation paused"))).toBe(false);
        // What merged is a commit whose own checks passed. A merge can be announced more than once: when
        // another task merged first, the base is brought in again and the newer commit's checks are waited for.
        const merging = lines.filter((text) => text.startsWith("Automation: merging pull request"));
        expect(merging.length).toBeGreaterThan(0);
        for (const line of merging) expect(line).toMatch(/^Automation: merging pull request #10\d at [0-9a-f]{7}\. The review approved it and its checks passed /);
      }
      // No task was ever sent a failure it did not cause, and no commit that failed was merged.
      expect(handovers(s)).toEqual([]);
      expect([...results.entries()].filter(([, result]) => result === "FAILURE")).toHaveLength(3);
    } finally {
      await s.stop();
    }
  }, 300_000);

  it("a check that fails once and passes when run again on the same commit merges, and one line says the test is at fault", async () => {
    const world = newWorld({ remote: true });
    const s = start(world, ALL);
    try {
      await s.configure();
      let ranAgain = false;
      s.github.control.rollup = () => [actions("web", ranAgain ? "SUCCESS" : "FAILURE", 6001)];
      s.github.control.onRerun = () => { ranAgain = true; return true; };
      const id = await s.begin("Add the totals. [[write:totals.txt]]");
      await s.merged(id);
      expect(s.github.seen.reruns).toEqual(["6001"]);
      expect(said(s, id).filter((text) => text.includes("unreliable"))).toEqual(["web failed once and passed when run again, so the test is unreliable, not this change."]);
      expect(said(s, id).some((text) => text.startsWith("Automation paused"))).toBe(false);
      expect(handovers(s)).toEqual([]);
      // It is on record for the project, by name.
      expect(s.chat.knownUnreliableChecks("alpha")).toEqual(["web"]);
    } finally {
      await s.stop();
    }
  }, 240_000);
});

describe("checks timeout recovery and task-list wakeups, end to end", () => {
  const ALL = { autoReview: "on", autoResolveConflicts: "on", autoMerge: "on" } as const;
  const actions = (name: string, conclusion: string | null, runId: number) => ({
    __typename: "CheckRun", name, workflowName: "CI", status: conclusion ? "COMPLETED" : "IN_PROGRESS", conclusion,
    detailsUrl: `https://example.test/o/r/actions/runs/${runId}/job/1`,
  });

  it("resuming after a 30-minute checks timeout restarts the wait clock, preserves rerun history, keeps polling, and auto-merges when checks pass", async () => {
    const world = newWorld({ remote: true });
    let clock = Date.parse("2026-12-01T12:00:00.000Z");
    const s = start(world, ALL, { now: () => clock });
    try {
      await s.configure();
      let phase: "fail" | "pending" | "pass" = "fail";
      s.github.control.rollup = () => {
        if (phase === "fail") return [actions("tests", "FAILURE", 7001)];
        if (phase === "pending") return [actions("tests", null, 7001)];
        return [actions("tests", "SUCCESS", 7001)];
      };
      s.github.control.onRerun = () => { phase = "pending"; return true; };

      const id = await s.begin("Change line two. [[two:two from the task]]");
      // First failure triggers one rerun; the rerun stays pending and times out after 30 minutes.
      await s.until("rerun started and waiting", async () => {
        const row = await s.row(id);
        return s.github.seen.reruns.length === 1 && row.automationStatus?.state === "waiting_checks";
      });
      clock += 31 * 60_000;
      await s.until("timeout pause", async () => (await s.row(id)).automationPaused?.cause?.kind === "checks_timeout");
      await s.settle(id);
      expect((await s.row(id)).automationPaused).toMatchObject({
        by: "automation",
        reason: "The checks of pull request #101 had not finished after 30 minutes.",
        cause: { kind: "checks_timeout", pr: 101 },
      });
      expect(s.github.seen.merges).toEqual([]);

      // Person presses Resume while checks are still pending: must NOT immediately time out or go zombie.
      await s.chat.setTaskAutomationPaused("alpha", id, null);
      await s.until("watching checks again", async () => (await s.row(id)).automationStatus?.state === "waiting_checks");
      // Rerun record is preserved across Resume so rerun limits are not reset.
      expect(s.chat.automationTask("alpha", id)?.wait?.rerun).toMatchObject({ runs: 1, checks: ["tests"] });
      // Advance 20 minutes into the fresh wait window: still watching, still not paused.
      clock += 20 * 60_000;
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect((await s.row(id)).automationPaused).toBeUndefined();
      expect((await s.row(id)).automationStatus?.state).toBe("waiting_checks");
      expect(s.github.seen.merges).toEqual([]);

      // Checks pass 20 minutes after Resume: Meridian merges automatically!
      phase = "pass";
      const landed = await s.merged(id);
      expect(landed.pr).toMatchObject({ state: "merged", number: 101 });
      expect(s.github.seen.merges).toHaveLength(1);
      expect(s.github.seen.reruns).toEqual(["7001"]);
    } finally {
      await s.stop();
    }
  }, 180_000);

  it("auto-lifts a 30-minute checks timeout without Resume once the task list sees checks pass, and auto-merges", async () => {
    const world = newWorld({ remote: true });
    let clock = Date.parse("2026-12-01T12:00:00.000Z");
    const s = start(world, ALL, { now: () => clock, pendingChecksRecheckMs: 1, overdueChecksRecheckMs: 1 });
    try {
      await s.configure();
      let passed = false;
      s.github.control.rollup = () => [{ __typename: "CheckRun", name: "tests", status: passed ? "COMPLETED" : "IN_PROGRESS", conclusion: passed ? "SUCCESS" : null }];

      const id = await s.begin("Change line two. [[two:two from the task]]");
      await s.until("waiting for checks", async () => (await s.row(id)).automationStatus?.state === "waiting_checks");
      clock += 31 * 60_000;
      await s.until("timeout pause", async () => (await s.row(id)).automationPaused?.cause?.kind === "checks_timeout");
      await s.settle(id);
      expect(s.github.seen.merges).toEqual([]);

      // Nobody presses Resume. Checks later finish and pass; the task-list refresh sees it and wakes recovery.
      passed = true;
      await s.chat.listSessions("alpha");
      const landed = await s.merged(id);
      expect(landed.pr).toMatchObject({ state: "merged", number: 101 });
      expect(landed.automationPaused).toBeUndefined();
      expect(s.github.seen.merges).toHaveLength(1);
      expect(s.notices(id).some((text) => text.startsWith("Automation resumed for this task: the checks on pull request #101 have passed"))).toBe(true);
    } finally {
      await s.stop();
    }
  }, 180_000);

  it("wakes an unpaused automated task when the task-list refresh sees its checks flip from pending to passed, and auto-merges", async () => {
    const world = newWorld({ remote: true });
    // Start with autoReview on and autoMerge off so the PR has saved pending checks with no active automation timer.
    const first = start(world, { autoReview: "on" }, { pendingChecksRecheckMs: 1 });
    let id = "";
    try {
      await first.configure();
      first.github.control.rollup = () => [{ __typename: "CheckRun", name: "tests", status: "IN_PROGRESS", conclusion: null }];
      id = await first.task("Change line two. [[two:two from the task]]");
      const folder = await first.chat.sessionFolder(first.project, id);
      await first.chat.openPr({ ...first.project, folder, session: id }, { merge: false });
      await first.settle(id);
      // Save pending checks on the row.
      await first.chat.projectStatus(first.project, id);
      expect((await first.row(id)).pr?.checks?.state).toBe("pending");
      await first.stop();

      // Switch autoMerge on in a second Bridge, with NO startup notifyAll — only the task-list refresh wakes it.
      const second = start(world, ALL, { pendingChecksRecheckMs: 1 });
      try {
        await second.configure();
        second.github.prs.push(...first.github.prs);
        second.github.control.rollup = () => [{ __typename: "CheckRun", name: "tests", status: "COMPLETED", conclusion: "SUCCESS" }];
        // Task-list refresh reads the pending PR, sees checks transition to passed, and wakes automation to merge.
        await second.chat.listSessions("alpha");
        const landed = await second.merged(id);
        expect(landed.pr).toMatchObject({ state: "merged", number: 101 });
        expect(second.github.seen.merges).toHaveLength(1);
      } finally {
        await second.stop();
      }
    } finally {
      await first.stop().catch(() => {});
    }
  }, 180_000);
});
