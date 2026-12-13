import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
  extractReviewVerdictBlock,
  parseReviewVerdictBlock,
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

    // A missing or malformed verdict block falls back to `comment`, which recommends Re-review, never Ship & Merge.
    const malformed = parseReviewVerdictBlock("Could not finish reviewing because the command timed out.");
    expect(malformed.verdict).toBe("comment");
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
  if (msg.type !== "user") return;
  writeLine({ type: "system", subtype: "init", session_id: "rev-sess", cwd: process.cwd() });
  const text = ["Reviewed the diff.", "", "\`\`\`meridian-review", process.env.FAKE_REVIEW_RESULT, "\`\`\`"].join("\\n");
  writeLine({ type: "assistant", message: { id: "rev-msg-1", content: [{ type: "text", text }] } });
  writeLine({ type: "result", subtype: "success", stop_reason: "end_turn", session_id: "rev-sess" });
});
`, "utf8");
  return scriptPath;
}

describe("a reviewer's recommendation is saved with its review round", () => {
  async function runReview(result: Record<string, unknown>) {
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
    const spawnCli: ChatSpawnFn = () => spawn(process.execPath, [scriptPath], {
      cwd: taskDir,
      env: { ...process.env, FAKE_REVIEW_RESULT: JSON.stringify(result) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const deps = {
      getTask: () => task,
      getAvailableModels: async () => [{ id: "claude:claude-opus-4-6", label: "Claude · Opus" }],
      resolveAccountEnv: async () => ({ env: { ...process.env }, accountId: undefined }),
      spawnCli,
      git,
    };
    const runner = new TaskReviewRunner(dataDir, settingsStore, deps);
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
    const restarted = new TaskReviewRunner(dataDir, settingsStore, deps);
    const reloaded = await restarted.snapshot("proj-1", "sess-1");
    const reloadedSummary = restarted.latestSummary("proj-1", "sess-1", head);
    await restarted.dispose();
    return { first, firstSummary, reloaded, reloadedSummary };
  }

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
