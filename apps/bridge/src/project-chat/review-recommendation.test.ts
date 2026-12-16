import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  normalizeReviewerRecommendation,
  recommendNextAction,
  reviewerRecommendationAllowed,
  sanitizeRecommendationReason,
  type RecommendationReviewState,
} from "../../../../shared/review-recommendation.js";
import { ReviewSettingsStore } from "../review-settings.js";
import type { GitRunner } from "../sessions/worktree.js";
import type { ChatSpawnFn } from "./cli-drivers.js";
import {
  buildReviewPrompt,
  buildReviewVerdictRepairPrompt,
  extractReviewVerdictBlock,
  parseReviewVerdictBlock,
  REVIEWS_DIR_NAME, reviewFileName,
  TaskReviewRunner,
  type TaskReviewInfo,
} from "./review.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

/** A reviewer's final reply carrying the given structured result. */
function reply(result: Record<string, unknown>): string {
  return ["Reviewed the diff.", "", "```meridian-review", JSON.stringify(result), "```"].join("\n");
}

const blocker = { severity: "blocker", title: "Crash on empty input", detail: "Guard the empty case." };
const warning = { severity: "warning", title: "No retry", detail: "Retry once." };

function review(overrides: Partial<RecommendationReviewState> = {}): RecommendationReviewState {
  return { status: "completed", verdict: "approve", blockerCount: 0, warningCount: 0, stale: false, ...overrides };
}

describe("a reviewer's own recommendation, validated on the Bridge", () => {
  it("asks the reviewer for it in the review's one structured result, not in a second call", () => {
    const prompt = buildReviewPrompt({
      title: "Add a thing",
      branch: "task/add-a-thing",
      baseRef: "origin/main",
      verifyUi: false,
      instructions: "",
    });
    expect(prompt).toContain("Include `recommendation`");
    expect(prompt).toContain('"action": "ship_merge | send_findings"');
    expect(prompt).toContain("Never recommend `ship_merge` with a blocker open.");
  });

  it("keeps a valid action and its one-sentence reason", () => {
    const parsed = parseReviewVerdictBlock(reply({
      verdict: "approve",
      summary: "Clean.",
      findings: [],
      recommendation: { action: "ship_merge", reason: "Everything asked for is done and tested" },
    }));
    expect(parsed.recommendation).toEqual({
      action: "ship_merge",
      reason: "Everything asked for is done and tested.",
    });

    const changes = parseReviewVerdictBlock(reply({
      verdict: "changes_requested",
      summary: "One crash.",
      findings: [blocker],
      recommendation: { action: "Send_Findings ", reason: "  The empty case crashes\nand needs a guard. " },
    }));
    expect(changes.recommendation).toEqual({
      action: "send_findings",
      reason: "The empty case crashes and needs a guard.",
    });
  });

  it("falls back to the rule when the recommendation is missing or not one of the real buttons", () => {
    const missing = parseReviewVerdictBlock(reply({ verdict: "approve", summary: "Clean.", findings: [] }));
    expect(missing.recommendation).toBeUndefined();

    for (const bad of [
      { action: "merge_it_now", reason: "Looks fine." },
      { action: "", reason: "Looks fine." },
      { action: 3, reason: "Looks fine." },
      { reason: "Looks fine." },
      "ship_merge",
      ["ship_merge"],
      null,
    ]) {
      const parsed = parseReviewVerdictBlock(reply({ verdict: "approve", summary: "Clean.", findings: [], recommendation: bad }));
      expect(parsed.recommendation).toBeUndefined();
      expect(normalizeReviewerRecommendation(bad)).toBeNull();
    }

    // On the Fast lane, screenshots of the current commit change what the person is told to look at.
    expect(recommendNextAction({ commits: 1, lane: "fast", behindCount: 0 })?.reason)
      .toBe("Fast lane: ready to ship and the branch is up to date with main.");
    expect(recommendNextAction({ commits: 1, lane: "fast", behindCount: 0, visualProof: true })).toEqual({
      action: "ship_merge",
      reason: "Fast lane: check the screenshots in Review, then ship (review optional).",
      source: "rule",
    });
    expect(recommendNextAction({ commits: 1, lane: "fast", behindCount: 2, visualProof: true })?.reason)
      .toBe("Fast lane: check the screenshots in Review, then ship. Merging brings in newer work from main first.");
    // Screenshots never stand in for a review off the Fast lane.
    expect(recommendNextAction({ commits: 1, lane: "standard", visualProof: true })?.action).toBe("run_review");

    // With nothing from the reviewer the deterministic rule answers.
    expect(recommendNextAction({ commits: 1, behindCount: 0, review: review() })).toEqual({
      action: "ship_merge",
      reason: "The review approved and the branch is up to date with main.",
      source: "rule",
    });
  });

  it("drops a reason that is not plain one-line English, and keeps the action", () => {
    expect(sanitizeRecommendationReason("Fix `parseThing` first.")).toBeNull();
    expect(sanitizeRecommendationReason("The fix in 4006a59e is incomplete.")).toBeNull();
    expect(sanitizeRecommendationReason("See apps/ui/src/chat/Panel.tsx for the crash.")).toBeNull();
    expect(sanitizeRecommendationReason("review.ts still drops the error.")).toBeNull();
    expect(sanitizeRecommendationReason("x".repeat(201))).toBeNull();
    expect(sanitizeRecommendationReason("   ")).toBeNull();
    expect(sanitizeRecommendationReason(42)).toBeNull();
    expect(sanitizeRecommendationReason("Recommended: ship it, the tests pass")).toBe("ship it, the tests pass.");

    const parsed = parseReviewVerdictBlock(reply({
      verdict: "approve",
      summary: "Clean.",
      findings: [],
      recommendation: { action: "ship_merge", reason: "Commit 4006a59e is fine." },
    }));
    expect(parsed.recommendation).toEqual({ action: "ship_merge" });
    // The action stands; the rule writes the sentence.
    expect(recommendNextAction({
      commits: 1, behindCount: 0, review: review({ recommendation: parsed.recommendation! }),
    })).toMatchObject({ action: "ship_merge", source: "rule", reason: "The review approved and the branch is up to date with main." });
  });

  it("refuses Ship & Merge from a reviewer while its own review has a blocker or asks for changes", () => {
    // An "approve" with a blocker is already turned into "changes requested"; its Ship & Merge goes with it.
    const contradictory = parseReviewVerdictBlock(reply({
      verdict: "approve",
      summary: "Mostly fine.",
      findings: [blocker],
      recommendation: { action: "ship_merge", reason: "Good enough to merge." },
    }));
    expect(contradictory.verdict).toBe("changes_requested");
    expect(contradictory.recommendation).toBeUndefined();

    expect(reviewerRecommendationAllowed("ship_merge", { verdict: "approve", blockerCount: 1 })).toBe(false);
    expect(reviewerRecommendationAllowed("ship_merge", { verdict: "changes_requested", blockerCount: 0 })).toBe(false);
    expect(reviewerRecommendationAllowed("ship_merge", { verdict: "approve", blockerCount: 0 })).toBe(true);
    // An incomplete (`comment`) review may never recommend merging.
    expect(reviewerRecommendationAllowed("ship_merge", { verdict: "comment", warningCount: 0 })).toBe(false);
    expect(reviewerRecommendationAllowed("ship_merge", { verdict: "comment", warningCount: 2 })).toBe(false);
    // Send findings needs findings to send.
    expect(reviewerRecommendationAllowed("send_findings", { verdict: "approve" })).toBe(false);
    expect(reviewerRecommendationAllowed("send_findings", { verdict: "comment", warningCount: 1 })).toBe(true);
    // A finished review cannot lead to the other buttons.
    for (const action of ["run_review", "re_review", "resolve_conflicts", "nonsense", undefined]) {
      expect(reviewerRecommendationAllowed(action, { verdict: "approve" })).toBe(false);
    }
    const sendWithNothing = parseReviewVerdictBlock(reply({
      verdict: "approve", summary: "Clean.", findings: [], recommendation: { action: "send_findings", reason: "Fix things." },
    }));
    expect(sendWithNothing.recommendation).toBeUndefined();

    // A missing or malformed verdict block has no verdict, which recommends Re-review, never Ship & Merge.
    const malformed = parseReviewVerdictBlock("Could not finish reviewing because the command timed out.");
    expect(malformed.verdict).toBeNull();
    expect(malformed.recommendation).toBeUndefined();
    expect(recommendNextAction({
      commits: 1,
      behindCount: 0,
      review: { status: "completed", verdict: malformed.verdict, blockerCount: 0, warningCount: 0, stale: false },
    })).toEqual({
      action: "re_review",
      reason: "The last review could not be completed, so these changes still need a full check.",
      source: "rule",
    });

    // A `comment` verdict with a warning and a `ship_merge` suggestion drops the merge suggestion and sends findings.
    const commentWithWarning = parseReviewVerdictBlock(reply({
      verdict: "comment",
      summary: "Partial review.",
      findings: [warning],
      recommendation: { action: "ship_merge" },
    }));
    expect(commentWithWarning.recommendation).toBeUndefined();
    expect(recommendNextAction({
      commits: 1,
      review: review({ verdict: "comment", warningCount: 1, recommendation: { action: "ship_merge" } }),
    })).toMatchObject({ action: "send_findings", source: "rule" });
  });

  it("uses the reviewer's wording while the state agrees with it", () => {
    const shipIt = { action: "ship_merge" as const, reason: "Everything asked for is done and tested." };
    expect(recommendNextAction({ commits: 1, behindCount: 0, review: review({ recommendation: shipIt }) })).toEqual({
      ...shipIt,
      source: "reviewer",
    });

    const sendIt = { action: "send_findings" as const, reason: "The empty case crashes and needs a guard." };
    expect(recommendNextAction({
      commits: 1,
      review: review({ verdict: "changes_requested", blockerCount: 1, recommendation: sendIt }),
    })).toEqual({ ...sendIt, source: "reviewer" });

    // Warnings the reviewer judged safe to merge with on an approved review, when not behind main.
    const acceptable = { action: "ship_merge" as const, reason: "The two warnings are judgement calls, not defects." };
    expect(recommendNextAction({
      commits: 1,
      behindCount: 0,
      review: review({ verdict: "approve", warningCount: 2, recommendation: acceptable }),
    })).toEqual({ ...acceptable, source: "reviewer" });

    // Once main advances (behindCount > 0), the deterministic behind-main explanation overrides saved wording.
    expect(recommendNextAction({
      commits: 1,
      behindCount: 2,
      review: review({
        verdict: "approve",
        recommendation: { action: "ship_merge", reason: "The branch is up to date with main." },
      }),
    })).toEqual({
      action: "ship_merge",
      reason: "The review approved. Merging brings in newer work from main first.",
      source: "rule",
    });
    expect(recommendNextAction({
      commits: 1,
      behindCount: 2,
      review: review({ verdict: "approve", warningCount: 2, recommendation: acceptable }),
    })).toEqual({
      action: "ship_merge",
      reason: "The review approved with advisory warnings. Merging brings in newer work from main first.",
      source: "rule",
    });

    // Approved with advisory warnings and no reviewer recommendation still recommends Ship & Merge (blocker-only gating).
    expect(recommendNextAction({
      commits: 1,
      behindCount: 0,
      review: review({ verdict: "approve", warningCount: 2 }),
    })).toEqual({
      action: "ship_merge",
      reason: "The review approved with advisory warnings and the branch is up to date with main.",
      source: "rule",
    });
  });

  it("overrides the reviewer when the state contradicts it: blockers, stale, conflict, sent back", () => {
    const shipIt = { action: "ship_merge" as const, reason: "Everything asked for is done and tested." };

    // A stored suggestion that slipped past validation never wins over an open blocker.
    expect(recommendNextAction({
      commits: 1,
      review: review({ verdict: "changes_requested", blockerCount: 1, recommendation: shipIt }),
    })).toEqual({ action: "send_findings", reason: "1 blocker needs fixing before this can merge.", source: "rule" });

    // The code changed after the approval.
    expect(recommendNextAction({ commits: 1, review: review({ stale: true, recommendation: shipIt }) })).toEqual({
      action: "re_review",
      reason: "The code changed since the last approved review.",
      source: "rule",
    });

    // A conflict appeared after the approval, with or without warnings.
    const conflicted = { state: "open" as const, conflicted: true };
    expect(recommendNextAction({ commits: 1, pr: conflicted, review: review({ recommendation: shipIt }) }))
      .toMatchObject({ action: "resolve_conflicts", source: "rule" });
    expect(recommendNextAction({
      commits: 1, pr: conflicted, review: review({ verdict: "comment", warningCount: 1, recommendation: shipIt }),
    })).toMatchObject({ action: "send_findings", source: "rule" });

    // The findings were already sent back: the reviewer's "send findings" no longer applies.
    expect(recommendNextAction({
      commits: 1,
      review: review({
        verdict: "changes_requested", blockerCount: 1, sentBack: true, stale: true,
        recommendation: { action: "send_findings", reason: "The empty case crashes." },
      }),
    })).toMatchObject({ action: "re_review", source: "rule" });

    // Repeating rounds: the owner's decision is needed, whatever the reviewer wrote.
    expect(recommendNextAction({
      commits: 1,
      review: review({
        verdict: "changes_requested", blockerCount: 1, repeatedFindings: true,
        recommendation: { action: "send_findings", reason: "The empty case crashes." },
      }),
    })).toMatchObject({ action: "decide", source: "rule" });
  });

  it("omits a suggestion when a review block has none", () => {
    const revised = extractReviewVerdictBlock(reply({
      verdict: "changes_requested", summary: "On reflection, a crash.", findings: [blocker, warning],
    }));
    expect(revised?.recommendation).toBeUndefined();
  });
});

/** A reviewer CLI that answers every review with the structured result in FAKE_REVIEW_RESULT. */
function createFakeReviewCli(dir: string): string {
  const scriptPath = join(dir, "fake-recommending-cli.mjs");
  writeFileSync(scriptPath, `
import { createInterface } from "node:readline";
const writeLine = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (process.env.REVIEW_START_ERROR) {
    if (process.env.REVIEW_START_ERROR === "stderr") {
      process.stderr.write("error: unknown option '--restricted'");
    } else {
      writeLine({ type: "result", is_error: true, errors: ["option '--permission-mode <mode>' argument 'manual' is invalid"] });
    }
    process.exitCode = 1;
    process.stdin.destroy();
    return;
  }
  if (msg.type === "control_response") {
    if (msg.response.response.behavior !== "deny") process.exit(1);
    writeLine({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "exit", is_error: true, content: msg.response.response.message }] } });
    writeLine({ type: "assistant", message: { id: "ack", content: [{ type: "text", text: process.env.ACK }] } });
    writeLine({ type: "result", subtype: "success", stop_reason: process.env.STOP_REASON || "end_turn", session_id: "rev-sess" });
    return;
  }
  if (msg.type !== "user") return;
  writeLine({ type: "system", subtype: "init", session_id: "rev-sess", cwd: process.cwd() });
  const text = [process.env.REVIEW_PROSE, "", "\`\`\`meridian-review", process.env.FAKE_REVIEW_RESULT, "\`\`\`"].join("\\n");
  writeLine({ type: "assistant", message: { id: "rev-msg-1", content: [{ type: "text", text }] } });
  if (process.env.ACK) {
    writeLine({ type: "assistant", message: { id: "exit", content: [{ type: "tool_use", id: "exit", name: "ExitPlanMode", input: {} }] } });
    writeLine({ type: "control_request", request_id: "exit", request: { subtype: "can_use_tool", tool_name: "ExitPlanMode", input: {} } });
    return;
  }
  writeLine({ type: "result", subtype: "success", stop_reason: process.env.STOP_REASON || "end_turn", session_id: "rev-sess" });
});
`, "utf8");
  return scriptPath;
}

describe("a reviewer's recommendation is saved with its review round", () => {
  function setup() {
    const dataDir = makeTempDir("meridian-review-recommend-");
    const taskDir = makeTempDir("meridian-task-copy-");
    const scriptPath = createFakeReviewCli(dataDir);
    const settingsStore = new ReviewSettingsStore(dataDir);
    settingsStore.save({
      rankedModels: ["claude:claude-opus-4-6"],
      excludeAuthorProvider: false,
      verifyUiByDefault: false,
      instructions: "",
    });
    const head = "sha0000000000001";
    const git: GitRunner = async (args) => {
      if (args[0] === "rev-parse") return { code: 0, stdout: `${head}\n`, stderr: "" };
      if (args[0] === "rev-list") return { code: 0, stdout: "1\n", stderr: "" };
      if (args[0] === "diff") return { code: 0, stdout: "apps/bridge/src/server.ts\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const task: TaskReviewInfo = {
      root: taskDir,
      folder: taskDir,
      branch: "task/recommend",
      base: "main",
      title: "Recommendation test",
      model: "codex:gpt-5.4",
      lastCommitModel: "codex:gpt-5.4",
      landed: false,
      running: false,
    };
    const env = { ...process.env, REVIEW_START_ERROR: "", STOP_REASON: "", ACK: "", FAKE_REVIEW_RESULT: "", REVIEW_PROSE: "Reviewed the diff." };
    const spawnCli: ChatSpawnFn = () => spawn(process.execPath, [scriptPath], {
      cwd: taskDir,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const deps = {
      getTask: () => task,
      getAvailableModels: async () => [{ id: "claude:claude-opus-4-6", label: "Claude · Opus" }],
      resolveAccountEnv: async () => ({ env: { ...process.env }, accountId: undefined }),
      spawnCli,
      git,
    };
    mkdirSync(join(dataDir, REVIEWS_DIR_NAME), { recursive: true });
    const create = () => new TaskReviewRunner(dataDir, settingsStore, deps);
    return { create, head, env, path: join(dataDir, REVIEWS_DIR_NAME, reviewFileName("proj-1\0sess-1")) };
  }

  async function runReview(result: Record<string, unknown>) {
    const { create, head, env } = setup();
    env.FAKE_REVIEW_RESULT = JSON.stringify(result);
    const runner = create();
    await runner.start("proj-1", "sess-1");
    for (let i = 0; i < 100; i++) {
      const snap = await runner.snapshot("proj-1", "sess-1");
      if (snap.latest?.finishedAt) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const first = await runner.snapshot("proj-1", "sess-1");
    const firstSummary = runner.latestSummary("proj-1", "sess-1", head);
    await runner.dispose();

    // A new Bridge reading the same folder.
    const restarted = create();
    const reloaded = await restarted.snapshot("proj-1", "sess-1");
    const reloadedSummary = restarted.latestSummary("proj-1", "sess-1", head);
    await restarted.dispose();
    return { first, firstSummary, reloaded, reloadedSummary };
  }

  it("explains unsupported Claude options on startup and preserves the session on a failed question", async () => {
    const { create, head, env } = setup();
    const runner = create();
    env.REVIEW_START_ERROR = "stderr";
    await runner.start("proj-1", "sess-1");
    await vi.waitFor(() => expect(runner.latestSummary("proj-1", "sess-1", head)?.status).toBe("failed"), { timeout: 4000 });
    expect((await runner.snapshot("proj-1", "sess-1")).latest?.error).toContain("Update Claude Code");

    env.REVIEW_START_ERROR = "";
    env.FAKE_REVIEW_RESULT = JSON.stringify({ verdict: "approve", summary: "Clean.", findings: [] });
    const { reviewId } = await runner.start("proj-1", "sess-1");
    await vi.waitFor(() => expect(runner.latestSummary("proj-1", "sess-1", head)?.status).toBe("completed"), { timeout: 4000 });
    env.REVIEW_START_ERROR = "frame";
    await runner.reply("proj-1", "sess-1", { reviewId, text: "What did you check?" });
    await vi.waitFor(async () => {
      const { latest } = await runner.snapshot("proj-1", "sess-1");
      expect(latest).toMatchObject({ error: expect.stringContaining("Update Claude Code"),
        cliSessionId: "rev-sess", verdict: "approve", status: "completed" });
    }, { timeout: 4000 });
    await runner.dispose();
  });

  it("does not promote a decision from an incomplete Claude turn on reload", async () => {
    const { create, env, head } = setup();
    const runner = create();
    env.FAKE_REVIEW_RESULT = JSON.stringify({ verdict: "approve", summary: "Clean.", findings: [] });
    env.STOP_REASON = "max_tokens";
    await runner.start("proj-1", "sess-1");
    await vi.waitFor(() => expect(runner.latestSummary("proj-1", "sess-1", head)?.status).toBe("failed"), { timeout: 4000 });
    await runner.dispose();
    const restarted = create();
    expect((await restarted.snapshot("proj-1", "sess-1")).latest).toMatchObject({ verdict: null, status: "failed" });
    await restarted.dispose();
  });

  it("replays two Standard rounds on one head, then recovers saved null results before discussion", async () => {
    const { create, head, env, path } = setup();
    const runner = create();
    const decision = { verdict: "approve", summary: "Clean.", findings: [],
      recommendation: { action: "ship_merge", reason: "All checks passed." } };
    env.FAKE_REVIEW_RESULT = JSON.stringify(decision);
    const tails = [reply(decision), "Understood. The review stands. I approve with no findings and no edits."];
    for (const [index, tail] of tails.entries()) {
      env.ACK = tail;
      await runner.start("proj-1", "sess-1", { lane: "standard", verifyUi: false });
      await vi.waitFor(() => expect(runner.latestSummary("proj-1", "sess-1", head)?.status).toBe("completed"), { timeout: 4000 });
      const { latest } = await runner.snapshot("proj-1", "sess-1");
      expect(latest?.messages[1]).toMatchObject({ title: "ExitPlanMode", status: "failed", text: expect.stringContaining("Denied by Meridian") });
      const texts = latest!.messages.filter(m => m.role === "assistant").map(m => m.text);
      expect.soft(parseReviewVerdictBlock(texts)).toMatchObject(decision);
      expect.soft(latest).toMatchObject({ ...decision, round: index + 1, commitSha: head });
    }
    await runner.dispose();
    const saved = create();
    const { history } = await saved.snapshot("proj-1", "sess-1");
    await saved.dispose();
    expect(history.map(run => run.verdict)).toEqual(["approve", "approve"]);
    const legacy = history.map((run, i) => ({
      ...run, verdict: null, recommendation: undefined, summary: run.messages.at(-1)!.text,
      resultIssue: i ? "The reviewer returned multiple decisions. Approval is unclear."
        : "The reviewer added a message that may change the verdict.",
      revision: 4, messages: [...run.messages, { role: "user", id: "q", text: "Why?" },
        { role: "assistant", id: "a", text: reply({ verdict: "changes_requested", summary: "Later.", findings: [blocker] }) }],
    }));
    const evidence = JSON.stringify(legacy);
    writeFileSync(path, evidence);
    const restarted = create();
    const summary = restarted.latestSummary("proj-1", "sess-1", head)!;
    expect(summary).toMatchObject({ verdict: "approve", stale: false, round: 2, warningCount: 0, blockerCount: 0 });
    expect(recommendNextAction({ commits: 1, behindCount: 0, review: summary })?.action).toBe("ship_merge");
    const stale = restarted.latestSummary("proj-1", "sess-1", "other")!;
    expect(stale.stale).toBe(true);
    expect(stale.recommendation).toBeUndefined();
    expect(recommendNextAction({ commits: 2, behindCount: 0, review: stale })?.action).not.toBe("ship_merge");
    const recovered = await restarted.snapshot("proj-1", "sess-1");
    expect(recovered.history).toHaveLength(2);
    recovered.history.forEach((run, i) => {
      expect(run).toMatchObject({ ...decision, id: legacy[i]!.id, messages: legacy[i]!.messages });
      expect(run.resultIssue).toBeUndefined();
    });
    await restarted.dispose();
    expect(readFileSync(path, "utf8")).toBe(evidence);
  });

  it("keeps three deep reviews of one head independent after denied ExitPlanMode and recovers legacy acknowledgements on list read", async () => {
    const { create, head, env, path } = setup();
    const runner = create();
    const results = [
      { verdict: "changes_requested", summary: "Empty input crashes.", riskLevel: "high",
        findings: [{ ...blocker, file: "input.ts", line: 12, suggestedFix: "Reject empty input." }, warning, { ...warning, title: "No coverage" }],
        recommendation: { action: "send_findings", reason: "Fix the crash." } },
      { verdict: "approve", summary: "Guard works.", findings: [warning], uiVerified: false, uiChecks: ["Skipped"] },
      { verdict: "approve", summary: "Safe to merge.", findings: [{ ...warning, title: "No coverage" }],
        changeGroups: [{ title: "Input", summary: "Checks bounds." }], riskLevel: "low",
        recommendation: { action: "ship_merge", reason: "Only advisory warnings remain." } },
    ];
    const acks = [
      "Understood. I'll stop here.",
      "Review complete. The verdict is above.",
      "Acknowledged. The review is complete and the structured verdict is in the message above. I made no changes.",
    ];
    for (const [index, result] of results.entries()) {
      env.FAKE_REVIEW_RESULT = JSON.stringify(result);
      env.REVIEW_PROSE = index === 0
        ? "Example:\n```ts\nread([]);\n```\n> Expected an error."
        : "The changes requested in Round 1 are fixed.";
      env.ACK = acks[index]!;
      await runner.start("proj-1", "sess-1", { lane: "deep", effort: "deep", verifyUi: false });
      await vi.waitFor(() => expect(runner.latestSummary("proj-1", "sess-1", head)?.status).toBe("completed"), { timeout: 4000 });
      const { latest } = await runner.snapshot("proj-1", "sess-1");
      expect(latest?.messages.map(m => m.role)).toEqual(["assistant", "tool", "assistant"]);
      expect(latest?.messages[1]).toMatchObject({ title: "ExitPlanMode", status: "failed" });
      expect(latest).toMatchObject({ ...result, round: index + 1, commitSha: head, effort: "deep" });
      expect(runner.latestSummary("proj-1", "sess-1", head)).toMatchObject({
        verdict: result.verdict, findingCount: result.findings.length, blockerCount: index ? 0 : 1, stale: false,
      });
    }
    const { history } = await runner.snapshot("proj-1", "sess-1");
    await runner.dispose();
    const legacy = history.map(run => ({
      ...run, verdict: "comment", findings: [], summary: run.messages.at(-1)!.text,
      riskLevel: undefined, changeGroups: undefined, uiVerified: undefined, uiChecks: undefined, recommendation: undefined,
    }));
    legacy[2]!.messages.push({ id: "q", role: "user", text: "Why?" },
      { id: "a", role: "assistant", text: reply(results[2]!) });
    writeFileSync(path, JSON.stringify(legacy));
    const restarted = create();
    expect(restarted.latestSummary("proj-1", "sess-1", head)).toMatchObject({
      verdict: "approve", round: 3, warningCount: 1, recommendation: results[2]!.recommendation, stale: false,
    });
    const snapshot = await restarted.snapshot("proj-1", "sess-1");
    expect(snapshot.latest).toEqual(snapshot.history[0]);
    snapshot.history.forEach((run, i) => {
      expect(run).toMatchObject({ ...results[2 - i], id: history[i]!.id, round: 3 - i, commitSha: head });
      expect(run.messages).toEqual(legacy[i]!.messages);
    });
    expect(snapshot.history).toHaveLength(3);
    expect(restarted.handoffReviewContext("proj-1", "sess-1")).toMatchObject({ round: 3, verdict: "approve", blockers: [] });
    expect(restarted.latestSummary("proj-1", "sess-1", "new-head")?.stale).toBe(true);
    await expect(restarted.markSentBack("proj-1", "sess-1", history[2]!.id)).rejects.toThrow();
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(JSON.parse(JSON.stringify(legacy)));
    await restarted.dispose();
  });

  it("does not reinterpret later decisions, follow-ups, tool or user text on restart", async () => {
    const { create, path, head } = setup();
    const runner = create();
    const valid = reply({ verdict: "approve", summary: "Clean.", findings: [] });
    const ack = { id: "ack", role: "assistant", text: "Understood." };
    const assistant = { id: "a", role: "assistant", text: valid };
    const original = { id: "run", round: 1, model: "claude:test", commitSha: head, status: "completed",
      verdict: "comment", summary: ack.text, findings: [], messages: [assistant, ack], screenshots: [] };
    const unresolved = { ...original, verdict: null, resultIssue: "Unclear." };
    const runs = [
      { ...original, messages: [{ ...assistant, role: "tool" }, ack, { ...assistant, role: "user" }, assistant, ack] },
      { ...original, id: "decided", verdict: "changes_requested", findings: [blocker] },
      { ...original, id: "comment", summary: "Unable to inspect the diff." },
      { ...original, id: "failed", status: "failed" },
      { ...original, id: "canceled", status: "canceled" },
    ];
    const ambiguous = [
      { ...unresolved, id: "follow-up", messages: [ack, { ...ack, role: "user" }, assistant] },
      { ...unresolved, id: "truncated", revision: 4 },
      { ...unresolved, id: "tool", messages: [{ ...assistant, role: "tool" }, ack] },
      { ...unresolved, id: "evidence", findings: [blocker] },
      { ...unresolved, id: "withdrawn", resultIssue: "Approval withdrawn. Re-review.",
        messages: [{ ...assistant, text: "I withdraw my approval.\n" + valid }] },
    ];
    const first = create();
    writeFileSync(path, JSON.stringify(ambiguous));
    expect((await first.snapshot("proj-1", "sess-1")).history).toMatchObject(ambiguous);
    await first.dispose();
    writeFileSync(path, JSON.stringify(runs));
    const { history } = await runner.snapshot("proj-1", "sess-1");
    expect(history[0]).toMatchObject({ verdict: null, resultIssue: expect.stringContaining("left out") });
    expect(history.slice(1)).toMatchObject(runs.slice(1));
    await runner.dispose();
  });

  it.each([
    "Example:\n```ts\nthrow new Error();\n```",
    "```template\n{{name}}\n```",
    "~~~diff\n- guard();\n~~~~",
    "> This is a quoted excerpt.",
    "<blockquote>Evidence from the report</blockquote>",
    "Previous review:\nThe defect remains.",
    "User input: an empty array.",
    "Example: the parser drops the last sample.",
    "The data comes from a template.",
    "I checked the example and here is my verdict:",
    "````markdown\n```meridian-review\n{}\n```\n````",
  ])("retains the blocker after ordinary review evidence (%s)", (prose) => {
    const result = { verdict: "changes_requested", summary: "Crash.", findings: [blocker] };
    const text = reply(result).replace("Reviewed the diff.", prose);
    expect(extractReviewVerdictBlock(text)).toMatchObject(result);
    expect(parseReviewVerdictBlock([text, "Understood."])).toMatchObject(result);
  });

  it("uses only the verdict's own introduction and decision text on a re-review", () => {
    const summary = "The changes requested in Round 1 are fixed.";
    const approval = { verdict: "approve", summary, findings: [],
      recommendation: { action: "ship_merge", reason: "Approve, not changes_requested." } };
    const text = reply(approval).replace("Reviewed the diff.", summary);
    expect(extractReviewVerdictBlock(text)).toMatchObject(approval);
    expect(parseReviewVerdictBlock("Round 1 said do not merge.\n" + text)).toEqual(approval);
    for (const previous of ["Here is an example:", "I checked the template.", "Previous review:", "Changes requested in Round 1.", "Round 1 said do not merge."]) {
      expect(parseReviewVerdictBlock([previous, text, "Done."])).toMatchObject(approval);
    }
  });

  it.each([
    "On reflection, I withdraw my approval.",
    "Reviewed the diff.\nI withdraw my approval.",
    "However, do not merge.",
    "I withdraw my approval.\nReviewed the diff.",
    "Actually, do not merge.\nReviewed the diff.",
  ])("rejects a withdrawal in the lead-in to the first approval (%s)", lead => {
    const decision = { verdict: "approve", summary: "Clean.", findings: [] };
    const text = reply(decision).replace("Reviewed the diff.", lead);
    expect(extractReviewVerdictBlock(text)).toBeNull();
    for (const replies of [[text], [text, reply(decision)]]) {
      expect(parseReviewVerdictBlock(replies)).toMatchObject({ verdict: null, resultIssue: expect.stringMatching(/re-review/i) });
    }
  });

  it("keeps valid blockers alongside weak findings without silently clearing a possible blocker", () => {
    const nit = { severity: "nit", title: "Spelling" };
    const unknown = { ...warning, severity: "minor" };
    const result = { verdict: "changes_requested", summary: "Crash.", findings: [blocker, nit, unknown] };
    const expected = { ...result, findings: [blocker, { ...nit, detail: nit.title }] };
    expect(parseReviewVerdictBlock([reply(result), "OK."])).toMatchObject(expected);
    expect(parseReviewVerdictBlock(reply({ ...result, verdict: "approve" }))).toMatchObject(expected);
    expect(parseReviewVerdictBlock(reply({ verdict: "approve", summary: "Clean.", findings: [unknown] })).verdict).toBeNull();
  });

  it("checks every claim in a restatement against the structured findings", () => {
    const result = { verdict: "approve", summary: "Safe.", findings: [warning], riskLevel: "low",
      recommendation: { action: "ship_merge", reason: "Advisory only." } };
    const text = reply(result);
    const tail = "The review stands as delivered above: **approve** with one advisory warning, no blockers. No edits were made.";
    expect(parseReviewVerdictBlock([text, tail.repeat(6)])).toEqual(result);
    expect(parseReviewVerdictBlock([text, "Verdict: approve, with 1 warning. Ship & Merge."])).toEqual(result);
    expect(parseReviewVerdictBlock([text, reply({ ...result, findings: [warning] }), tail])).toEqual(result);
    for (const other of ["No findings.", "No warnings.", "Approve with 2 warnings.", tail + " Hold off.",
      "This is provisional.", "Changes requested.", reply({ ...result, findings: [] }),
      reply({ ...result, riskLevel: "high" }), reply({ ...result, recommendation: undefined })]) {
      expect(parseReviewVerdictBlock([text, other]).verdict, other).toBeNull();
    }
    expect(parseReviewVerdictBlock(tail).verdict).toBeNull();
  });

  it("rejects ambiguous approvals and respects a later explicit comment or blocker", () => {
    const approval = { verdict: "approve", summary: "Clean.", findings: [] };
    const valid = reply(approval);
    const broken = "```meridian-review\n{bad json\n```";
    const changes = reply({ verdict: "changes_requested", summary: "Crash.", findings: [blocker] });
    const comment = reply({ verdict: "comment", summary: "No access.", findings: [] });
    for (const messages of [
      [valid, "Actually, do not merge."], [valid, "Understood. I withdraw approval."],
      [changes, valid], [broken, valid], [valid, broken], [valid, reply({ ...approval, summary: "Different." })],
      [valid, "I withdraw my approval.", valid], [valid, "I withdraw approval.\n" + valid],
      [valid + "\nActually, changes requested."],
      [valid + "\n" + broken],
      ...["Here is an example:", "Previous review:", "User input:", "**Template:**", "Quote:",
        "````markdown\n```", "~~~md\n```", "<blockquote>"].map(prefix => [valid.replace("Reviewed the diff.", prefix)]),
      [reply({ ...approval, recommendation: { action: "ship_merge", reason: "Approval withdrawn." } })],
      [reply({ ...approval, recommendation: { action: "ship_merge", reason: "Do not merge. See input.ts." } })],
      [valid.replaceAll("\n", "\n> ")], ["````markdown\n" + valid + "\n````"],
      [valid.replace('"verdict":', '"verdict":"comment","verdict":')],
      [reply({ ...approval, findings: [warning] }).replace('"severity":', '"severity":"blocker","severity":')],
      [reply({ ...approval, findings: [{ severity: "warning" }] })],
      [reply({ ...approval, findings: [null] })], [reply({ ...approval, findings: [{ severity: "blocker" }] })],
      [reply({ ...approval, findings: [{ ...warning, severity: "BLOCKER" }] })],
      [reply({ ...approval, summary: "Do not merge." })], [reply({ verdict: "approve" })], [],
    ]) {
      const parsed = parseReviewVerdictBlock(messages);
      expect(parsed, JSON.stringify(messages)).toMatchObject({ verdict: null, resultIssue: expect.any(String) });
      expect(parsed.recommendation).toBeUndefined();
    }
    expect(parseReviewVerdictBlock([valid, "Understood. I won’t call ExitPlanMode again. I've already provided the review above."])).toMatchObject(approval);
    expect(parseReviewVerdictBlock([valid, comment, "Done."])).toMatchObject({ verdict: "comment", summary: "No access." });
    expect(parseReviewVerdictBlock([valid, changes, "OK."])).toMatchObject({ verdict: "changes_requested", findings: [blocker] });
  });

  it("survives a reload and a Bridge restart, on the round and on the task list's summary", async () => {
    const recommendation = { action: "ship_merge", reason: "Everything asked for is done and tested." };
    const { first, firstSummary, reloaded, reloadedSummary } = await runReview({
      verdict: "approve", summary: "Clean.", findings: [], recommendation,
    });
    expect(first.latest?.status).toBe("completed");
    expect(first.latest?.recommendation).toEqual(recommendation);
    expect(firstSummary?.recommendation).toEqual(recommendation);
    expect(reloaded.latest?.recommendation).toEqual(recommendation);
    expect(reloadedSummary?.recommendation).toEqual(recommendation);
  });

  it("saves nothing for an invalid or contradictory suggestion", async () => {
    const invalid = await runReview({
      verdict: "approve", summary: "Clean.", findings: [], recommendation: { action: "press_all_the_buttons", reason: "Why not." },
    });
    expect(invalid.first.latest?.status).toBe("completed");
    expect(invalid.first.latest?.recommendation).toBeUndefined();
    expect(invalid.reloadedSummary?.recommendation).toBeUndefined();

    const contradictory = await runReview({
      verdict: "approve", summary: "Mostly fine.", findings: [blocker],
      recommendation: { action: "ship_merge", reason: "Good enough to merge." },
    });
    expect(contradictory.first.latest?.verdict).toBe("changes_requested");
    expect(contradictory.first.latest?.recommendation).toBeUndefined();
    expect(contradictory.reloadedSummary?.recommendation).toBeUndefined();
    expect(contradictory.reloadedSummary?.blockerCount).toBe(1);
  });
});

describe("trailing json-fence fallback and in-session verdict repair", () => {
  it("reinforces the verdict block requirement in the top Rules list and builds a targeted repair prompt", () => {
    const prompt = buildReviewPrompt({
      title: "Large refactor",
      branch: "task/large-refactor",
      baseRef: "origin/main",
      effort: "deep",
      verifyUi: false,
      instructions: "",
    });
    const rulesEnd = prompt.indexOf("### What to report");
    expect(rulesEnd).toBeGreaterThan(0);
    const rulesSection = prompt.slice(0, rulesEnd);
    expect(rulesSection).toContain("MUST end with the fenced `meridian-review` JSON block");
    expect(rulesSection).toContain("do not stop after prose findings");

    const repair = buildReviewVerdictRepairPrompt({
      resultIssue: "The reviewer wrote a reply but left out the verdict block.",
      verifyUi: true,
    });
    expect(repair).toContain("The reviewer wrote a reply but left out the verdict block.");
    expect(repair).toContain("Do NOT re-audit");
    expect(repair).toContain("run any tools");
    expect(repair).toContain("```meridian-review");
    expect(repair).toContain('"uiVerified"');
  });

  it("falls back to a trailing top-level json fence when no meridian-review fence is present while keeping all safety rejections", () => {
    const jsonBlock = (obj: Record<string, unknown>, rawOverride?: string) =>
      ["Reviewed the diff.", "", "```json", rawOverride ?? JSON.stringify(obj), "```"].join("\n");

    const validApproval = {
      verdict: "approve",
      riskLevel: "low",
      summary: "All checks pass.",
      findings: [],
      recommendation: { action: "ship_merge", reason: "Everything looks solid." },
    };
    expect(extractReviewVerdictBlock(jsonBlock(validApproval))).toMatchObject(validApproval);
    expect(parseReviewVerdictBlock(jsonBlock(validApproval))).toMatchObject(validApproval);

    // Works when preceded by an earlier non-review JSON snippet and followed by a routine acknowledgement.
    const withEarlierSnippet = [
      "Checked config:",
      "```json",
      '{"port": 8740}',
      "```",
      "Final review:",
      "```json",
      JSON.stringify(validApproval),
      "```",
    ].join("\n");
    expect(parseReviewVerdictBlock([withEarlierSnippet, "Understood."])).toMatchObject(validApproval);

    // Blocker still forces approve -> changes_requested and strips ship_merge recommendation.
    const blockerInJson = parseReviewVerdictBlock(jsonBlock({
      verdict: "approve",
      summary: "Found a crash.",
      findings: [blocker],
      recommendation: { action: "ship_merge", reason: "Ship anyway." },
    }));
    expect(blockerInJson.verdict).toBe("changes_requested");
    expect(blockerInJson.recommendation).toBeUndefined();
    expect(blockerInJson.findings).toHaveLength(1);

    // Safety rejections: examples, quotes, trailing text, duplicate keys, contradictsApproval, non-verdict JSON, multiple approvals.
    const validStr = jsonBlock(validApproval);
    const rejectedCases: Array<string | string[]> = [
      validStr.replace("Reviewed the diff.", "Here is an example:"),
      validStr.replace("Reviewed the diff.", "Previous review:"),
      validStr.replace("Reviewed the diff.", "**Template:**"),
      validStr.replaceAll("\n", "\n> "),
      "<blockquote>\n" + validStr + "\n</blockquote>",
      "````markdown\n" + validStr + "\n````",
      validStr + "\nActually, wait — let me check one more file.",
      jsonBlock(validApproval, JSON.stringify(validApproval).replace('"verdict":', '"verdict":"comment","verdict":')),
      jsonBlock({ ...validApproval, summary: "Do not merge this yet." }),
      jsonBlock({ ...validApproval, recommendation: { action: "ship_merge", reason: "Approval withdrawn." } }),
      "Config:\n```json\n{\"foo\": \"bar\"}\n```",
      [validStr, validStr],
      [validStr, "Actually, do not merge."],
    ];
    for (const input of rejectedCases) {
      const parsed = parseReviewVerdictBlock(input);
      expect(parsed.verdict, JSON.stringify(input)).toBeNull();
      expect(parsed.resultIssue, JSON.stringify(input)).toBeTruthy();
      expect(parsed.recommendation, JSON.stringify(input)).toBeUndefined();
    }
  });

  function createMultiTurnClaudeCli(dir: string): string {
    const scriptPath = join(dir, "fake-repair-claude-cli.mjs");
    writeFileSync(scriptPath, `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const writeLine = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const turns = JSON.parse(process.env.FAKE_TURNS || "[]");
const logPath = process.env.FAKE_LOG_PATH || "";
let turnIndex = 0;
let activeTimer = null;

createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "control_request" && msg.request?.subtype === "interrupt") {
    if (activeTimer) clearTimeout(activeTimer);
    writeLine({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: {} } });
    writeLine({ type: "result", subtype: "success", stop_reason: "interrupted", session_id: "repair-sess" });
    return;
  }
  if (msg.type !== "user") return;
  const content = msg.message?.content;
  const promptText = typeof content === "string" ? content : (content.find((b) => b.type === "text")?.text ?? "");
  if (logPath) appendFileSync(logPath, JSON.stringify({ turn: turnIndex, prompt: promptText }) + "\\n", "utf8");
  const spec = turns[turnIndex] || { text: "" };
  const id = "msg-" + (turnIndex + 1);
  turnIndex += 1;
  writeLine({ type: "system", subtype: "init", session_id: "repair-sess", cwd: process.cwd() });
  const finish = () => {
    if (spec.text) {
      writeLine({ type: "assistant", message: { id, content: [{ type: "text", text: spec.text }] } });
    }
    writeLine({ type: "result", subtype: "success", stop_reason: spec.stopReason || "end_turn", session_id: "repair-sess" });
  };
  if (spec.delayMs && spec.delayMs > 0) {
    activeTimer = setTimeout(finish, spec.delayMs);
  } else {
    finish();
  }
});
`, "utf8");
    return scriptPath;
  }

  function createMultiTurnAcpCli(dir: string): string {
    const scriptPath = join(dir, "fake-repair-acp-cli.mjs");
    writeFileSync(scriptPath, `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const writeLine = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const turns = JSON.parse(process.env.FAKE_TURNS || "[]");
const logPath = process.env.FAKE_LOG_PATH || "";
let turnIndex = 0;

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    writeLine({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    writeLine({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "grok-acp-sess" } });
    return;
  }
  if (msg.method === "session/set_model" || msg.method === "session/set_config_option" || msg.method === "session/set_mode") {
    writeLine({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/prompt") {
    const promptBlocks = msg.params?.prompt || [];
    const promptText = promptBlocks.map((b) => b.text || "").join("\\n");
    if (logPath) appendFileSync(logPath, JSON.stringify({ turn: turnIndex, prompt: promptText }) + "\\n", "utf8");
    const spec = turns[turnIndex] || { text: "" };
    turnIndex += 1;
    if (spec.text) {
      writeLine({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "grok-acp-sess",
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "reused-acp-id",
            content: { type: "text", text: spec.text },
          },
        },
      });
    }
    writeLine({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`, "utf8");
    return scriptPath;
  }

  function setupRepairRunner(opts: {
    model: string;
    scriptPath: string;
    turns: Array<{ text: string; delayMs?: number; stopReason?: string }>;
    reviewTimeoutMs?: number;
    verifyUi?: boolean;
  }) {
    const dataDir = makeTempDir("meridian-review-repair-");
    const taskDir = makeTempDir("meridian-task-repair-");
    const logPath = join(dataDir, "turns.jsonl");
    const settingsStore = new ReviewSettingsStore(dataDir);
    settingsStore.save({
      rankedModels: [opts.model],
      excludeAuthorProvider: false,
      verifyUiByDefault: false,
      instructions: "",
    });
    const head = "sha0000000000099";
    const git: GitRunner = async (args) => {
      if (args[0] === "rev-parse") return { code: 0, stdout: `${head}\n`, stderr: "" };
      if (args[0] === "rev-list") return { code: 0, stdout: "1\n", stderr: "" };
      if (args[0] === "diff") return { code: 0, stdout: "apps/bridge/src/project-chat/review.ts\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const task: TaskReviewInfo = {
      root: taskDir,
      folder: taskDir,
      branch: "task/repair-test",
      base: "main",
      title: "Repair test task",
      model: "codex:gpt-5.4",
      lastCommitModel: "codex:gpt-5.4",
      landed: false,
      running: false,
    };
    let spawnCount = 0;
    const spawnCli: ChatSpawnFn = () => {
      spawnCount += 1;
      return spawn(process.execPath, [opts.scriptPath], {
        cwd: taskDir,
        env: {
          ...process.env,
          FAKE_TURNS: JSON.stringify(opts.turns),
          FAKE_LOG_PATH: logPath,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
    };
    const runner = new TaskReviewRunner(dataDir, settingsStore, {
      getTask: () => task,
      getAvailableModels: async () => [{ id: opts.model, label: opts.model }],
      resolveAccountEnv: async () => ({ env: { ...process.env }, accountId: undefined }),
      spawnCli,
      git,
      ...(opts.reviewTimeoutMs !== undefined ? { reviewTimeoutMs: opts.reviewTimeoutMs } : {}),
    });
    const readTurns = (): Array<{ turn: number; prompt: string }> => {
      try {
        return readFileSync(logPath, "utf8").trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
      } catch {
        return [];
      }
    };
    return { runner, head, getSpawnCount: () => spawnCount, readTurns };
  }

  it("recovers a missing verdict block via one in-session repair turn on Grok/ACP prose-only reply while preserving prose", async () => {
    const scriptDir = makeTempDir("meridian-acp-script-");
    const scriptPath = createMultiTurnAcpCli(scriptDir);
    const repairedResult = {
      verdict: "changes_requested",
      riskLevel: "high",
      summary: "Found a null-dereference blocker in parser.",
      changeGroups: [{ title: "Parser", summary: "Updates verdict extraction.", files: ["apps/bridge/src/project-chat/review.ts"] }],
      findings: [{ ...blocker, file: "apps/bridge/src/project-chat/review.ts", line: 1050, suggestedFix: "Guard empty input." }],
      recommendation: { action: "send_findings", reason: "Fix the crash before merging." },
    };
    const proseFindings = "### Detailed Findings\n1. Crash on empty input in review.ts:1050. Guard the empty case before slicing.";
    const { runner, head, getSpawnCount, readTurns } = setupRepairRunner({
      model: "grok:grok-4.7",
      scriptPath,
      turns: [
        { text: proseFindings },
        { text: ["```meridian-review", JSON.stringify(repairedResult), "```"].join("\n") },
      ],
    });

    await runner.start("proj-1", "sess-1");
    await vi.waitFor(() => expect(runner.latestSummary("proj-1", "sess-1", head)?.status).toBe("completed"), { timeout: 5000 });
    const { latest } = await runner.snapshot("proj-1", "sess-1");

    expect(getSpawnCount()).toBe(1);
    const turns = readTurns();
    expect(turns).toHaveLength(2);
    expect(turns[1]!.prompt).toContain("left out the verdict block");
    expect(turns[1]!.prompt).toContain("Do NOT re-audit");
    expect(latest).toMatchObject({
      status: "completed",
      ...repairedResult,
    });
    expect(latest?.resultIssue).toBeUndefined();
    // Original prose findings preserved and no fake user message appended (even though ACP reused messageId).
    expect(latest?.messages.some((m) => m.role === "user")).toBe(false);
    expect(latest?.messages.filter((m) => m.role === "assistant").map((m) => m.text)).toEqual([
      proseFindings,
      ["```meridian-review", JSON.stringify(repairedResult), "```"].join("\n"),
    ]);
    await runner.dispose();
  });

  it("recovers malformed JSON or trailing text without falsely tripping multiple-decisions check on approve", async () => {
    const scriptDir = makeTempDir("meridian-claude-script-");
    const scriptPath = createMultiTurnClaudeCli(scriptDir);
    const repairedApproval = {
      verdict: "approve",
      riskLevel: "low",
      summary: "All edge cases handled cleanly.",
      findings: [],
      recommendation: { action: "ship_merge", reason: "Everything looks good to merge." },
    };
    const brokenFirstReply = "Looks good overall.\n```meridian-review\n{malformed json\n```";
    const { runner, head, getSpawnCount, readTurns } = setupRepairRunner({
      model: "claude:claude-opus-4-6",
      scriptPath,
      turns: [
        { text: brokenFirstReply },
        { text: ["```meridian-review", JSON.stringify(repairedApproval), "```"].join("\n") },
      ],
    });

    await runner.start("proj-1", "sess-1");
    await vi.waitFor(() => expect(runner.latestSummary("proj-1", "sess-1", head)?.status).toBe("completed"), { timeout: 5000 });
    const { latest } = await runner.snapshot("proj-1", "sess-1");

    expect(getSpawnCount()).toBe(1);
    expect(readTurns()).toHaveLength(2);
    expect(readTurns()[1]!.prompt).toContain("invalid or incomplete verdict block");
    expect(latest).toMatchObject({
      status: "completed",
      ...repairedApproval,
    });
    expect(latest?.resultIssue).toBeUndefined();
    expect(latest?.messages.some((m) => m.role === "user")).toBe(false);
    expect(latest?.messages[0]?.text).toBe(brokenFirstReply);
    await runner.dispose();
  });

  it("bounds repair to 1 attempt and keeps No verdict cleanly when repair also fails", async () => {
    const scriptDir = makeTempDir("meridian-bound-script-");
    const scriptPath = createMultiTurnClaudeCli(scriptDir);
    const proseOnly = "Detailed prose review without any JSON block.";
    const { runner, head, getSpawnCount, readTurns } = setupRepairRunner({
      model: "claude:claude-opus-4-6",
      scriptPath,
      turns: [
        { text: proseOnly },
        { text: "Still forgot the fence, sorry!" },
        { text: reply({ verdict: "approve", summary: "Should never be reached.", findings: [] }) },
      ],
    });

    await runner.start("proj-1", "sess-1");
    await vi.waitFor(() => expect(runner.latestSummary("proj-1", "sess-1", head)?.status).toBe("completed"), { timeout: 5000 });
    const { latest } = await runner.snapshot("proj-1", "sess-1");

    expect(getSpawnCount()).toBe(1);
    expect(readTurns()).toHaveLength(2);
    expect(latest?.status).toBe("completed");
    expect(latest?.verdict).toBeNull();
    expect(latest?.resultIssue).toContain("left out");
    expect(latest?.summary).toBe(proseOnly);
    await runner.dispose();
  });

  it("uses only the remaining timeout budget for the repair turn and honors cancel during repair", async () => {
    const scriptDir = makeTempDir("meridian-timeout-script-");
    const scriptPath = createMultiTurnClaudeCli(scriptDir);

    // 1. Remaining timeout budget: total budget 450ms, turn 1 takes 200ms, turn 2 stalls 5000ms.
    const timed = setupRepairRunner({
      model: "claude:claude-opus-4-6",
      scriptPath,
      reviewTimeoutMs: 450,
      turns: [
        { text: "Prose findings before timeout.", delayMs: 200 },
        { text: reply({ verdict: "approve", summary: "Too late.", findings: [] }), delayMs: 5000 },
      ],
    });
    const startedAt = Date.now();
    await timed.runner.start("proj-1", "sess-1");
    await vi.waitFor(() => expect(timed.runner.latestSummary("proj-1", "sess-1", timed.head)?.status).toBe("completed"), { timeout: 4000 });
    const elapsedMs = Date.now() - startedAt;
    const timedSnap = await timed.runner.snapshot("proj-1", "sess-1");
    expect(elapsedMs).toBeLessThan(2500);
    expect(timedSnap.latest?.status).toBe("completed");
    expect(timedSnap.latest?.verdict).toBeNull();
    expect(timedSnap.latest?.resultIssue).toContain("left out");
    expect(timedSnap.latest?.summary).toBe("Prose findings before timeout.");
    await timed.runner.dispose();

    // 2. Cancel during repair turn transitions the run to canceled.
    const canceled = setupRepairRunner({
      model: "claude:claude-opus-4-6",
      scriptPath,
      reviewTimeoutMs: 10_000,
      turns: [
        { text: "Prose findings before cancel." },
        { text: reply({ verdict: "approve", summary: "Late.", findings: [] }), delayMs: 5000 },
      ],
    });
    await canceled.runner.start("proj-1", "sess-1");
    await vi.waitFor(() => expect(canceled.readTurns()).toHaveLength(2), { timeout: 4000 });
    canceled.runner.cancel("proj-1", "sess-1");
    await vi.waitFor(() => expect(canceled.runner.latestSummary("proj-1", "sess-1", canceled.head)?.status).toBe("canceled"), { timeout: 4000 });
    await canceled.runner.dispose();
  });

  it("still enforces blocker override and invalid-JSON safety rules on the repair turn", async () => {
    const scriptDir = makeTempDir("meridian-safety-script-");
    const scriptPath = createMultiTurnClaudeCli(scriptDir);

    // 1. Repair emits approve + blocker + ship_merge -> downgraded to changes_requested and recommendation dropped.
    const withBlocker = setupRepairRunner({
      model: "claude:claude-opus-4-6",
      scriptPath,
      turns: [
        { text: "Found a blocker in prose." },
        {
          text: [
            "```meridian-review",
            JSON.stringify({
              verdict: "approve",
              summary: "Mostly okay except one crash.",
              findings: [blocker],
              recommendation: { action: "ship_merge", reason: "Good enough." },
            }),
            "```",
          ].join("\n"),
        },
      ],
    });
    await withBlocker.runner.start("proj-1", "sess-1");
    await vi.waitFor(() => expect(withBlocker.runner.latestSummary("proj-1", "sess-1", withBlocker.head)?.status).toBe("completed"), { timeout: 5000 });
    const blockerSnap = await withBlocker.runner.snapshot("proj-1", "sess-1");
    expect(blockerSnap.latest?.verdict).toBe("changes_requested");
    expect(blockerSnap.latest?.recommendation).toBeUndefined();
    expect(blockerSnap.latest?.findings).toHaveLength(1);
    await withBlocker.runner.dispose();

    // 2. Repair emits duplicate keys / contradictory approval -> rejected cleanly, keeping No verdict.
    const badRepair = setupRepairRunner({
      model: "claude:claude-opus-4-6",
      scriptPath,
      turns: [
        { text: "Prose review with missing block." },
        {
          text: '```meridian-review\n{"verdict":"comment","verdict":"approve","summary":"Do not merge.","findings":[]}\n```',
        },
      ],
    });
    await badRepair.runner.start("proj-1", "sess-1");
    await vi.waitFor(() => expect(badRepair.runner.latestSummary("proj-1", "sess-1", badRepair.head)?.status).toBe("completed"), { timeout: 5000 });
    const badSnap = await badRepair.runner.snapshot("proj-1", "sess-1");
    expect(badSnap.latest?.verdict).toBeNull();
    expect(badSnap.latest?.resultIssue).toContain("left out");
    expect(badSnap.latest?.summary).toBe("Prose review with missing block.");
    await badRepair.runner.dispose();
  });
});
