// What the cockpit is shown for `pnpm review:ui`: one invented project with a handful of tasks, and
// the cockpit states worth a screenshot. Nothing here is read from the host.
//
// `answerRequest` stands in for the Bridge: it answers the data requests the UI makes. A request it
// does not know is answered 404 and listed at the end of the run, which is how a new endpoint the
// UI starts to depend on shows up here.

import { deflateSync } from "node:zlib";
import { resolveAutomation } from "../shared/automation-settings.js";
import { mergeLeftBySetting } from "../shared/automation-text.js";
import { lazyTranscriptSnapshot } from "../shared/review-transcript.js";

const PROJECT = "orchard";
const NOW = Date.parse("2026-01-15T15:00:00Z");
const ago = (minutes) => new Date(NOW - minutes * 60_000).toISOString();

const MODELS = [
  { id: "claude:claude-opus-5-6", label: "Claude Opus 5.6", efforts: ["low", "medium", "high", "xhigh", "max"] },
  { id: "codex:gpt-6.1-codex", label: "GPT-6.1 Codex", efforts: ["low", "medium", "high", "xhigh"] },
  { id: "claude:claude-fable-5-2", label: "Fable 5.2", efforts: ["low", "medium", "high", "xhigh", "max"] },
  { id: "claude:claude-sonnet-5-6", label: "Sonnet 5.6", efforts: ["low", "medium", "high", "xhigh", "max"] },
  { id: "codex:gpt-6.3-astra-900k", label: "GPT-6.3 Astra · 900K", efforts: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"] },
  ...["high", "medium", "low", "xhigh"].map((variantEffort) => ({
    id: `antigravity:gemini-4-neon-${variantEffort}`, label: "Gemini 4 Neon", variantEffort,
  })),
  { id: "opencode:zai/glm-5.3", label: "GLM 5.3", efforts: ["low", "high", "max", "default"] },
  { id: "opencode:example-local/qwen9.9-11b", label: "Local Qwen 9.9", efforts: ["low", "medium", "high", "default"] },
  // Models on the invented local servers below: two on a running server (one loaded), one remembered
  // from a server that is switched off.
  { id: "opencode:ollama/sparrow:7b", label: "sparrow:7b", local: { endpointId: "default:11434", endpointName: "Ollama", available: true } },
  { id: "opencode:ollama/heron:latest", label: "heron:latest", local: { endpointId: "default:11434", endpointName: "Ollama", available: true } },
  { id: "opencode:local-ep-bench/osprey-9b", label: "osprey-9b", local: { endpointId: "ep-bench", endpointName: "Bench llama.cpp", available: true } },
  { id: "opencode:local-ep-bench/pipit-2b", label: "pipit-2b", local: { endpointId: "ep-bench", endpointName: "Bench llama.cpp", available: true } },
  { id: "opencode:local-ep-0a1b2c3d/magpie-large", label: "magpie-large", local: { endpointId: "ep-0a1b2c3d", endpointName: "Workshop PC", available: false } },
  { id: "grok:grok-4.7", label: "Grok 4.7", efforts: ["low", "medium", "high", "xhigh"] },
  { id: "muse:subscription-default", label: "Muse" },
];

/** What `GET /models/local` answers: a running server with two models, one loaded, and a saved server that is off. */
const LOCAL_MODELS = {
  checkedAt: ago(1),
  runtimes: [
    {
      id: "default:11434", source: "default", providerSlug: "ollama", name: "Ollama", runtime: "Ollama", kind: "ollama",
      baseUrl: "http://127.0.0.1:11434/v1", loopback: true, status: "running", version: "9.8.7", error: null,
      capabilities: { canLoad: true, canUnload: true, loadsOnRequest: true },
      models: [
        { id: "sparrow:7b", name: "sparrow:7b", contextWindow: 8192, state: "loaded" },
        { id: "heron:latest", name: "heron:latest", contextWindow: null, state: "not_loaded" },
      ],
    },
    ...[["LM Studio", 1234], ["llama.cpp", 8080], ["vLLM", 8000]].map(([name, port]) => ({
      id: `default:${port}`, source: "default", providerSlug: `local-default-${port}`, name, runtime: null, kind: null,
      baseUrl: `http://127.0.0.1:${port}/v1`, loopback: true, status: "not_running", version: null, error: null,
      capabilities: { canLoad: false, canUnload: false, loadsOnRequest: false }, models: [],
    })),
    // A plain llama.cpp server on this computer that runs one model per process: its two models are started
    // and stopped by saved commands, one at a time.
    {
      id: "ep-bench", source: "endpoint", providerSlug: "local-ep-bench", name: "Bench llama.cpp", runtime: "llama.cpp", kind: "llamacpp",
      baseUrl: "http://127.0.0.1:8081/v1", loopback: true, status: "running", version: "b1234", error: null,
      capabilities: { canLoad: false, canUnload: false, loadsOnRequest: false },
      models: [
        { id: "osprey-9b", name: "osprey-9b", contextWindow: 4096, state: "loaded", managed: { group: "gpu-0", canStart: true, canStop: true, conflictPort: null } },
        { id: "pipit-2b", name: "pipit-2b", contextWindow: null, state: "not_loaded", managed: { group: "gpu-0", canStart: true, canStop: true, conflictPort: null } },
      ],
    },
    {
      id: "ep-0a1b2c3d", source: "endpoint", providerSlug: "local-ep-0a1b2c3d", name: "Workshop PC", runtime: null, kind: null,
      baseUrl: "http://192.168.1.20:8000/v1", loopback: false, status: "unreachable", version: null,
      error: { code: "unreachable", message: "The server did not answer in time." },
      capabilities: { canLoad: false, canUnload: false, loadsOnRequest: false }, models: [],
    },
  ],
  endpoints: [
    { id: "ep-bench", name: "Bench llama.cpp", baseUrl: "http://127.0.0.1:8081/v1", apiKeyEnv: null, hasApiKey: false },
    { id: "ep-0a1b2c3d", name: "Workshop PC", baseUrl: "http://192.168.1.20:8000/v1", apiKeyEnv: null, hasApiKey: false },
  ],
};
const RUNNER = "C:\\Tools\\llama\\llama-server.exe";
const LOCAL_COMMANDS = {
  editable: true,
  commands: [
    {
      endpointId: "ep-bench", model: "osprey-9b", group: "gpu-0", conflictPort: null,
      start: { executable: RUNNER, args: ["-m", "C:\\Models\\osprey 9b.gguf", "--port", "8081", "--alias", "osprey-9b"] },
      stop: { executable: "C:\\Tools\\llama\\stop-server.exe", args: ["--port", "8081"] },
    },
    {
      endpointId: "ep-bench", model: "pipit-2b", group: "gpu-0", conflictPort: 7860,
      start: { executable: RUNNER, args: ["-m", "C:\\Models\\pipit-2b.gguf", "--port", "8081", "--alias", "pipit-2b"] },
      stop: { executable: "C:\\Tools\\llama\\stop-server.exe", args: ["--port", "8081"] },
    },
  ],
};
const LOCAL_SETTINGS = { oneModelPerServer: true };

const PROJECTS = [
  { key: PROJECT, name: "Orchard", folder: "/work/orchard", createdAt: ago(90_000), lastActiveAt: ago(4), pinned: true, order: 0 },
  { key: "lighthouse", name: "Lighthouse", folder: "/work/lighthouse", createdAt: ago(40_000), lastActiveAt: ago(900), order: 1 },
];

/**
 * Enough projects for the list to fold the ones that are not pinned under "More projects". What waits in
 * them is switched on once the page is open: a reply counts as new only when it arrives after the first read.
 */
const MORE_PROJECTS = ["Atlas", "Beacon", "Cedar", "Dune", "Ember"].map((name, index) => (
  { key: name.toLowerCase(), name, folder: `/work/${name.toLowerCase()}`, createdAt: ago(30_000), lastActiveAt: ago(1_000 + index), order: index + 2 }
));
const moreProjectsScene = { on: false, waiting: false };
/** One new reply in Atlas, and a question in Beacon. */
const moreProjectsChat = (key) => ({
  id: "main", title: "Project chat", model: MODELS[0].id, provider: "claude", kind: "project-chat", branch: "main", folder: `/work/${key}`,
  running: false, commits: 0, pr: null, landed: false, createdAt: ago(9_000), updatedAt: ago(30),
  ...(moreProjectsScene.waiting && key === "atlas" ? { messageCount: 4, lastAssistantMessageId: "more-2" } : { messageCount: 2, lastAssistantMessageId: "more-1" }),
  ...(moreProjectsScene.waiting && key === "beacon" ? { running: true, needsAttention: true } : {}),
});

const TASK_UI = "task-summary";
const TASK_REVIEWED = "task-cart-api";
const TASK_MERGED = "task-price-format";
const TASK_DRAFT = "task-receipt-email";
const TASK_PLAN_DRAFT = "task-gift-cards";
const TASK_PLAN_RUNNING = "task-saved-addresses";
const TASK_PLAN_DONE = "task-order-history";
const TASK_PLAN_PARALLEL = "task-wishlist";
const TASK_PLAN_FAILED = "task-coupons";
const TASK_COMMIT_BLOCKED = "task-loyalty-points";
const TASK_CHECKS_CHANGED = "task-faster-gate";
const TASK_OFF_BRANCH = "task-gift-wrap";
const TASK_BLOCKED_STEP = "task-newsletter";
const TASK_OUTSIDE_MERGE = "task-stock-badges";
const TASK_CONFLICT_CHECK = "task-stock-alerts";
const TASK_REVIEW_MOVED_ON = "task-return-labels";
const TASK_REVIEW_LOOSE = "task-order-notes";
const TASK_RUNNING_TESTS = "task-search-speed";
const TASK_WAITING_TESTS = "task-order-export";
// One task per state the automation line can be in. A task with nothing set reads "Automation off".
const TASK_AUTO_REVIEWING = "task-gift-notes";
const TASK_AUTO_CHECKS = "task-loyalty-tiers";
const TASK_AUTO_PAUSED = "task-size-guide";
const TASK_AUTO_STOPPED = "task-delivery-slots";
const TASK_AUTO_HELD = "task-wishlist-badge";
// Only sending findings back is automatic, and nobody has started a review: the step is the person's.
const TASK_AUTO_MANUAL_REVIEW = "task-recently-viewed";

// Tasks for the phone's next-step bar: one per state the bar has words and a button for.
const TASK_STEP_UNREVIEWED = "task-search-suggestions";
const TASK_STEP_FINDINGS = "task-promo-banner";
const TASK_STEP_APPROVED = "task-order-tracking";
const TASK_STEP_CONFLICT = "task-tax-by-region";
// Approved, and a check of the pull request failed on that commit: the step is to send the failure to the task.
const TASK_STEP_CHECKS = "task-free-shipping-bar";
// Approved, and the checks of that commit have not finished: the step is to wait for them.
const TASK_STEP_CHECKS_RUNNING = "task-store-pickup";
// Approved, and GitHub refused the merge because it had not caught up with a push: the step is to press again.
const TASK_STEP_MERGE_REFUSED = "task-reorder-button";
const TASK_STEP_WAITING = "task-shipping-estimates";
const TASK_STEP_REVIEWING = "task-barcode-scanner";
// Findings were sent and the turn that carried them failed: nothing was worked on, and the step is to send again.
const TASK_STEP_UNWORKED = "task-gift-balance";

const AUTOMATION_OFF = { autoReview: "off", autoSendFindings: "off", autoResolveConflicts: "off", autoMerge: "off", autoStartDrafts: "off", holdUiChanges: "on", holdDeepLane: "on", mergeWithoutChecks: "off" };
const AUTOMATION_ALL = { ...AUTOMATION_OFF, autoReview: "on", autoSendFindings: "blockers_and_warnings", autoResolveConflicts: "on", autoMerge: "on" };
/** What a write in a capture run changed: the install's values, the project's overrides, and each task's
 *  overrides and pause. Put back by `resetAutomation` before every state that reads it. */
const automationState = { global: { ...AUTOMATION_OFF }, project: {}, tasks: {}, paused: {} };
/** Whether the Accounts page is shown with a primary whose payment was refused, or with a second Claude
 *  account that is manual only. Off except in their own states. */
const accountsState = { refused: false, second: false };
export function resetAutomation() {
  accountsState.refused = accountsState.second = false;
  Object.assign(automationState, { global: { ...AUTOMATION_OFF }, project: {}, tasks: {}, paused: {} });
}
/** A task's settings as the Bridge resolves them: its own, then the project's, then the install's. */
function resolvedAutomation(id, base = {}) {
  return resolveAutomation({ global: { ...automationState.global, ...base }, project: automationState.project, task: automationState.tasks[id] });
}
/** Applies a patch of overrides: a key set to null goes back to the level above. */
function patched(current, patch) {
  const next = { ...current };
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value === null) delete next[key]; else next[key] = value;
  }
  return next;
}

/** A pull request that was merged outside the cockpit before the task's last commit: that commit is not in it. */
const OUTSIDE_MERGE = {
  number: 219, url: "https://example.com/orchard/pull/219", missingCount: 1,
  missing: [{ sha: "6f8a0c2e4b6d8f0a2c4e6b8d0f2a4c6e8b0d2f4a", subject: "Show the badge on the product page too" }],
};

/** A commit the project's own pre-commit check refused: the task's changes are in its copy, not on its branch. */
const COMMIT_REFUSED = {
  at: ago(7), step: "pre-commit", reason: "2 matches in 2 files. Commit refused.", files: 4,
};
/** A commit that waits for the person's OK: the task changed scripts that run when the project commits. It is a
 *  question, and nothing about it is worded or coloured as a refusal. */
const CHECKS_CHANGED_FILES = [".githooks/pre-push", "package.json", "scripts/gate.mjs"];
const CHECKS_CHANGED_LINES = [
  ".githooks/pre-push (in the folder Git runs its checks from)",
  'pre-push -> pnpm gate -> package.json (the "gate" script was changed)',
  "pre-push -> pnpm gate -> scripts/gate.mjs",
];
const CHECKS_CHANGED = {
  at: ago(9), step: "checks-changed", files: 5,
  reason: `Waiting for your OK: this task changed a script that runs on your computer when you commit (${CHECKS_CHANGED_FILES.join(", ")}). Allow it in the task's Pull Request card.`,
  output: CHECKS_CHANGED_LINES.join("\n"),
  checks: { files: CHECKS_CHANGED_FILES, lines: CHECKS_CHANGED_LINES, stamp: "c".repeat(64) },
};
const CHECKS_CHANGED_DIFF = [
  "diff --git a/scripts/gate.mjs b/scripts/gate.mjs", "--- a/scripts/gate.mjs", "+++ b/scripts/gate.mjs", "@@ -12,6 +12,9 @@",
  " export function selectSteps({ quick = false } = {}) {", "   const steps = [{ name: 'typecheck', command: 'pnpm', args: ['typecheck'] }];",
  "+  // Only the suites whose files changed in the pushed range.", "+  const changed = changedSuites(process.env.GATE_RANGE);",
  "-  if (!quick) {", "+  if (!quick && changed.has('ui')) {", "     steps.push({ name: 'ui', command: 'pnpm', args: ['--filter', '@orchard/ui', 'test'] });",
].join("\n");
const COMMIT_REFUSED_OUTPUT = "private-terms check\nUSER-GUIDE.md:41: matches a private term\ndocs/loyalty.md:12: matches a private term\n2 matches in 2 files. Commit refused.";

function session(id, title, extra = {}) {
  return {
    id, title, model: MODELS[0].id, provider: "claude", kind: "task",
    branch: `task/${id.replace(/^task-/, "")}`, folder: `/work/tasks/orchard/${id}`,
    running: false, commits: 0, pr: null, landed: false, messageCount: 4,
    createdAt: ago(300), updatedAt: ago(10), lastTurnAt: ago(10),
    ...extra,
  };
}

/** A Grouped Plan Run as a task row carries it: one step per title, the first `done` of them finished. */
function plan(state, titles, done = 0) {
  return {
    state, currentStepIndex: Math.min(done, titles.length - 1),
    steps: titles.map((title, index) => ({
      id: `step-${index + 1}`, title, prompt: `${title}.`,
      status: index < done ? "done" : index === done && state === "running" ? "running" : "pending",
    })),
  };
}

// Three rounds, the cap: a first that asked for a fix, a second that approved with warnings, and the fix for
// those brought in a blocker. The decision card is shown after the third round.
const REVIEW_ROUND_0 = {
  id: "review-cart-0", revision: 1, round: 1, commitSha: "0b1d3f5a7c9e2ac4e6f81b3d5f7a9c0e2a4c6e8f",
  model: MODELS[1].id, authorModel: MODELS[0].id, status: "completed", verdict: "changes_requested",
  summary: "The cart write endpoint accepts a negative quantity.",
  riskLevel: "medium", lane: "standard", effort: "standard",
  findings: [
    { severity: "blocker", file: "api/cart/write.ts", line: 18, title: "A negative quantity is accepted", detail: "Reject a quantity below one." },
  ],
  screenshots: [], messages: [], startedAt: ago(200), finishedAt: ago(196), sentBackAt: ago(190), error: null,
};

const REVIEW_ROUND_1 = {
  id: "review-cart-1", revision: 1, round: 2, commitSha: "2ac4e6f81b3d5f7a9c0e2a4c6e8f0b1d3f5a7c9e",
  model: MODELS[1].id, authorModel: MODELS[0].id, status: "completed", verdict: "approve",
  summary: "The cart endpoints work. Two things to tidy before this grows.",
  riskLevel: "medium", lane: "standard", effort: "standard",
  findings: [
    { severity: "warning", file: "api/cart/totals.ts", line: 42, title: "Totals are rounded per line", detail: "Rounding each line before summing can differ from the order total by a cent." },
    { severity: "warning", file: "api/cart/shipping.ts", line: 9, title: "The shipping threshold is a magic number", detail: "Read it from the store settings." },
  ],
  screenshots: [], messages: [], startedAt: ago(120), finishedAt: ago(116), sentBackAt: ago(110), error: null,
};

const REVIEW_RUN = {
  id: "review-cart-2", revision: 1, round: 3, commitSha: "4be1c07d9a3f5e2b6c8d0a1f2e3b4c5d6e7f8a90",
  model: MODELS[1].id, authorModel: MODELS[0].id, status: "completed", verdict: "changes_requested",
  summary: "Both warnings are fixed, but the new settings read lets an empty cart through as free shipping eligible.",
  coderReply: "Both review findings are fixed: totals are rounded once on the order, and the threshold comes from the store settings.",
  riskLevel: "medium", lane: "standard", effort: "standard",
  changeGroups: [
    { title: "Cart totals", summary: "Totals are computed on the server and returned with each cart read.", files: ["api/cart/totals.ts"] },
    { title: "Shipping rule", summary: "Orders over the threshold ship free.", files: ["api/cart/shipping.ts"] },
  ],
  findings: [
    { severity: "blocker", file: "api/cart/shipping.ts", line: 18, title: "An empty cart qualifies for free shipping", detail: "The threshold check runs before the empty-cart guard, so a cart with no items reports free shipping." },
  ],
  screenshots: [], messages: [], startedAt: ago(52), finishedAt: ago(48), error: null,
};

// An approved task whose base was merged in with a conflict: the second run looked only at the resolution.
const CONFLICT_CHECK_ROUND_1 = {
  id: "review-alerts-1", revision: 1, round: 1, commitSha: "9d2f4a6c8e0b1d3f5c7e9a1b3d5f7a9c1e3b5d7f",
  model: MODELS[1].id, authorModel: MODELS[0].id, status: "completed", verdict: "approve",
  summary: "Shoppers can ask to be told when an item is back, and the alert is sent once.",
  riskLevel: "low", lane: "standard", effort: "standard", findings: [],
  screenshots: [], messages: [], startedAt: ago(90), finishedAt: ago(86), error: null,
};
const CONFLICT_CHECK_RUN = {
  id: "review-alerts-2", revision: 1, round: 1, kind: "conflict_check", commitSha: REVIEW_RUN.commitSha,
  incrementalFrom: CONFLICT_CHECK_ROUND_1.commitSha,
  model: MODELS[1].id, authorModel: MODELS[0].id, status: "completed", verdict: "approve",
  summary: "The merge kept both changes to the stock query: the alert subscription and the new warehouse filter.",
  riskLevel: "low", lane: "standard", effort: "standard", findings: [],
  screenshots: [], messages: [], startedAt: ago(20), finishedAt: ago(18), error: null,
};
const CONFLICT_CHECK_SUMMARY = {
  id: CONFLICT_CHECK_RUN.id, revision: 1, commitSha: CONFLICT_CHECK_RUN.commitSha, model: CONFLICT_CHECK_RUN.model, status: "completed",
  verdict: "approve", findingCount: 0, blockerCount: 0, warningCount: 0, nitCount: 0, round: 1, kind: "conflict_check",
  stale: false, finishedAt: CONFLICT_CHECK_RUN.finishedAt,
};

// A review that finished while the task was working again: a kept result of the older commit, out of date.
const MOVED_ON_RUN = {
  id: "review-labels-1", revision: 1, round: 1, commitSha: "4e6a8c0e2b4d6f8a0c2e4b6d8f0a2c4e6b8d0f2a", changedDuring: "task",
  model: MODELS[1].id, authorModel: MODELS[0].id, status: "completed", verdict: "approve",
  summary: "The label prints from the order page and carries the right return address.",
  riskLevel: "low", lane: "standard", effort: "standard", findings: [],
  screenshots: [], messages: [], startedAt: ago(6), finishedAt: ago(4), error: null,
};
const MOVED_ON_SUMMARY = {
  id: MOVED_ON_RUN.id, revision: 1, commitSha: MOVED_ON_RUN.commitSha, model: MOVED_ON_RUN.model, status: "completed",
  verdict: "approve", findingCount: 0, blockerCount: 0, warningCount: 0, nitCount: 0, round: 1, changedDuring: "task",
  stale: true, finishedAt: MOVED_ON_RUN.finishedAt,
};
// An approval of a commit while the task had a file it had not committed: said quietly, as the task's own.
const LOOSE_RUN = {
  id: "review-order-notes-1", revision: 1, round: 1, commitSha: REVIEW_RUN.commitSha,
  model: MODELS[1].id, authorModel: MODELS[0].id, status: "completed", verdict: "approve",
  summary: "Staff can add a note to an order and it shows on the packing slip.",
  riskLevel: "low", lane: "standard", effort: "standard", findings: [],
  dirtyWarning: `The task has uncommitted changes (CHANGELOG.md). This review covers only ${REVIEW_RUN.commitSha.slice(0, 7)}.`,
  screenshots: [], messages: [], startedAt: ago(14), finishedAt: ago(12), error: null,
};
const LOOSE_SUMMARY = {
  id: LOOSE_RUN.id, revision: 1, commitSha: LOOSE_RUN.commitSha, model: LOOSE_RUN.model, status: "completed",
  verdict: "approve", findingCount: 0, blockerCount: 0, warningCount: 0, nitCount: 0, round: 1,
  stale: false, finishedAt: LOOSE_RUN.finishedAt,
};

// An approval of the commit a task is on: what an automatic merge needs.
const AUTO_APPROVED_RUN = {
  id: "review-auto-1", revision: 1, round: 1, commitSha: REVIEW_RUN.commitSha,
  model: MODELS[1].id, authorModel: MODELS[0].id, status: "completed", verdict: "approve",
  summary: "The change does what was asked and its tests cover the new cases.",
  riskLevel: "low", lane: "standard", effort: "standard", findings: [],
  screenshots: [], messages: [], startedAt: ago(34), finishedAt: ago(30), error: null,
};
const AUTO_APPROVED_SUMMARY = {
  id: AUTO_APPROVED_RUN.id, revision: 1, commitSha: AUTO_APPROVED_RUN.commitSha, model: AUTO_APPROVED_RUN.model, status: "completed",
  verdict: "approve", findingCount: 0, blockerCount: 0, warningCount: 0, nitCount: 0, round: 1,
  stale: false, finishedAt: AUTO_APPROVED_RUN.finishedAt,
};
const AUTO_APPROVED_TASKS = [TASK_AUTO_CHECKS, TASK_AUTO_STOPPED, TASK_AUTO_HELD];

// The phone states: a first review that asked for a fix and was not sent back yet, a clean approval, and a
// review that is still running.
const STEP_FINDINGS_RUN = {
  id: "review-promo-1", revision: 1, round: 1, commitSha: REVIEW_RUN.commitSha,
  model: MODELS[1].id, authorModel: MODELS[0].id, status: "completed", verdict: "changes_requested",
  summary: "The banner shows, but it also shows after the promotion has ended.",
  riskLevel: "medium", lane: "standard", effort: "standard",
  findings: [
    { severity: "blocker", file: "src/promo/Banner.tsx", line: 31, title: "The banner ignores the end date", detail: "Compare the end date with the shop's clock before showing it." },
    { severity: "blocker", file: "src/promo/Banner.tsx", line: 54, title: "Dismissing it is not remembered", detail: "Save the dismissal, or it comes back on every page." },
  ],
  screenshots: [], messages: [], startedAt: ago(9), finishedAt: ago(7), error: null,
};
const STEP_FINDINGS_SUMMARY = {
  id: STEP_FINDINGS_RUN.id, revision: 1, commitSha: STEP_FINDINGS_RUN.commitSha, model: STEP_FINDINGS_RUN.model, status: "completed",
  verdict: "changes_requested", findingCount: 2, blockerCount: 2, warningCount: 0, nitCount: 0, round: 1,
  stale: false, finishedAt: STEP_FINDINGS_RUN.finishedAt,
};
const STEP_UNWORKED_STANDING = { state: "stopped", at: ago(4), how: "failed", cause: "the tool exited before it answered (exit code 1)" };
const STEP_UNWORKED_RUN = {
  ...STEP_FINDINGS_RUN, id: "review-gift-1",
  summary: "The balance shows, but a card that has run out still reads as usable.",
  findings: [
    { severity: "blocker", file: "src/giftcards/Balance.tsx", line: 22, title: "An empty card still says it can be used", detail: "Show a card with nothing left as used up, and refuse it at checkout." },
  ],
  sentBackAt: STEP_UNWORKED_STANDING.at, sentBackMessageId: "gc-4",
};
const STEP_UNWORKED_SUMMARY = {
  ...STEP_FINDINGS_SUMMARY, id: STEP_UNWORKED_RUN.id, findingCount: 1, blockerCount: 1,
  sentBackAt: STEP_UNWORKED_STANDING.at, sentBackCommit: STEP_UNWORKED_RUN.commitSha, sendBack: STEP_UNWORKED_STANDING,
};
const STEP_APPROVED_RUN = {
  id: "review-tracking-1", revision: 1, round: 1, commitSha: REVIEW_RUN.commitSha,
  model: MODELS[1].id, authorModel: MODELS[0].id, status: "completed", verdict: "approve",
  summary: "The tracking link opens the carrier's page for the right parcel, and an order without one says so.",
  riskLevel: "low", lane: "standard", effort: "standard", findings: [],
  screenshots: [], messages: [], startedAt: ago(8), finishedAt: ago(6), error: null,
};
const stepSummary = (run) => ({
  id: run.id, revision: 1, commitSha: run.commitSha, model: run.model, status: run.status,
  verdict: run.verdict, findingCount: 0, blockerCount: 0, warningCount: 0, nitCount: 0, round: 1,
  stale: false, finishedAt: run.finishedAt,
});
const STEP_CONFLICT_RUN = { ...STEP_APPROVED_RUN, id: "review-tax-1", summary: "Tax is worked out per region and shown on its own line." };
const STEP_CHECKS_RUN = { ...STEP_APPROVED_RUN, id: "review-shipping-bar-1", summary: "The bar counts down to free shipping and hides once the basket qualifies." };
const STEP_REVIEWING_RUN = { ...STEP_APPROVED_RUN, id: "review-barcode-1", status: "running", verdict: null, summary: "", finishedAt: null };
const STEP_RUNS = {
  [TASK_STEP_FINDINGS]: STEP_FINDINGS_RUN, [TASK_STEP_APPROVED]: STEP_APPROVED_RUN,
  [TASK_STEP_CONFLICT]: STEP_CONFLICT_RUN, [TASK_STEP_REVIEWING]: STEP_REVIEWING_RUN,
  [TASK_STEP_CHECKS]: STEP_CHECKS_RUN,
  [TASK_STEP_CHECKS_RUNNING]: { ...STEP_APPROVED_RUN, id: "review-store-pickup-1", summary: "Store pickup is offered at checkout for stores that have the basket in stock." },
  [TASK_STEP_MERGE_REFUSED]: { ...STEP_APPROVED_RUN, id: "review-reorder-button-1", summary: "A past order can be put back in the basket with one button." },
  [TASK_STEP_UNWORKED]: STEP_UNWORKED_RUN,
};
const STEP_TASKS = [TASK_STEP_UNREVIEWED, TASK_STEP_FINDINGS, TASK_STEP_APPROVED, TASK_STEP_CONFLICT, TASK_STEP_CHECKS, TASK_STEP_CHECKS_RUNNING, TASK_STEP_MERGE_REFUSED, TASK_STEP_WAITING, TASK_STEP_REVIEWING, TASK_STEP_UNWORKED];

const REVIEW_SUMMARY = {
  id: REVIEW_RUN.id, revision: 1, commitSha: REVIEW_RUN.commitSha, model: REVIEW_RUN.model, status: "completed",
  verdict: "changes_requested", findingCount: 1, blockerCount: 1, warningCount: 0, nitCount: 0, round: 3,
  stale: false, finishedAt: REVIEW_RUN.finishedAt,
};

const SESSIONS = [
  { id: "main", title: "Project chat", model: MODELS[0].id, provider: "claude", kind: "project-chat", branch: "main", folder: "/work/orchard", running: false, commits: 0, pr: null, landed: false, messageCount: 4, createdAt: ago(9_000), updatedAt: ago(30), lastTurnAt: ago(30) },
  session(TASK_UI, "Checkout 2/4: Order summary panel", { commits: 2, lastCommitModel: MODELS[0].id, lastAssistantMessageId: "ui-4", lastTurnAt: ago(6) }),
  session(TASK_REVIEWED, "Checkout 1/4: Cart API", {
    commits: 3, lastCommitModel: MODELS[0].id, latestReview: REVIEW_SUMMARY, lastTurnAt: ago(55),
    pr: { number: 212, url: "https://example.com/orchard/pull/212", state: "open", base: "main" },
  }),
  session(TASK_DRAFT, "Checkout 3/4: Receipt email", { draft: true, branch: null, folder: null, draftPrompt: "Send a receipt email when an order is placed.", messageCount: 0, lastTurnAt: ago(200) }),
  session(TASK_PLAN_DRAFT, "Gift cards: buy, send and redeem at checkout", {
    draft: true, branch: null, folder: null, draftPrompt: "Add gift cards to checkout.", messageCount: 0, lastTurnAt: ago(180),
    plan: plan("idle", ["Gift card model", "Purchase flow", "Delivery email", "Redeem at checkout", "Balance page", "Refund rules"]),
  }),
  session(TASK_PLAN_RUNNING, "Saved addresses for returning shoppers", {
    running: true, commits: 1, lastCommitModel: MODELS[0].id, lastTurnAt: ago(2),
    pr: { number: 215, url: "https://example.com/orchard/pull/215", state: "open", base: "main" },
    plan: plan("running", ["Address book API", "Address picker", "Default address"], 1),
  }),
  session(TASK_PLAN_PARALLEL, "Wishlist with sharing", {
    running: true, commits: 0, lastTurnAt: ago(1),
    // Three independent steps of one wave running at once, and a fourth waiting on all of them.
    plan: {
      state: "running", currentStepIndex: 0,
      steps: [
        { id: "1a", title: "Wishlist model", prompt: "Wishlist model.", status: "running", dependsOn: [] },
        { id: "1b", title: "Share link", prompt: "Share link.", status: "running", dependsOn: [] },
        { id: "1c", title: "Heart button", prompt: "Heart button.", status: "running", dependsOn: [] },
        { id: "2", title: "Wishlist page", prompt: "Wishlist page.", status: "pending", dependsOn: ["1a", "1b", "1c"] },
      ],
    },
  }),
  session(TASK_PLAN_FAILED, "Coupons at checkout", {
    commits: 3, lastCommitModel: MODELS[0].id, lastTurnAt: ago(6),
    // A wave where one step could not be merged: three steps are on the branch and one is not.
    plan: {
      state: "failed", currentStepIndex: 1,
      steps: [
        { id: "1a", title: "Coupon model", prompt: "Coupon model.", status: "done", dependsOn: [] },
        { id: "1b", title: "Apply at checkout", prompt: "Apply at checkout.", status: "failed", dependsOn: [], error: "Merge conflict in src/checkout/Checkout.tsx while applying the discount to the order total. Resolve the conflicting changes before retrying." },
        { id: "1c", title: "Coupon admin", prompt: "Coupon admin.", status: "done", dependsOn: [] },
        { id: "1d", title: "Expiry rules", prompt: "Expiry rules.", status: "done", dependsOn: [] },
      ],
    },
  }),
  session(TASK_COMMIT_BLOCKED, "Loyalty points at checkout", { commits: 0, lastTurnAt: ago(7), commitFailure: COMMIT_REFUSED }),
  session(TASK_CHECKS_CHANGED, "Faster gate before a push", { commits: 0, lastTurnAt: ago(9), commitFailure: CHECKS_CHANGED }),
  // Someone checked out main inside the task's copy: its commits are on its branch, the copy is not.
  session(TASK_OFF_BRANCH, "Gift wrap option", { commits: 3, lastCommitModel: MODELS[0].id, lastTurnAt: ago(12), offBranch: { on: "main" } }),
  session(TASK_BLOCKED_STEP, "Newsletter signup", {
    commits: 3, lastCommitModel: MODELS[0].id, lastTurnAt: ago(9),
    // The last step's own session said it could not do the step: it is blocked, not failed, and not counted.
    plan: {
      state: "failed", currentStepIndex: 2,
      steps: [
        { id: "step-1", title: "Signup form", prompt: "Signup form.", status: "done" },
        { id: "step-2", title: "Confirmation email", prompt: "Confirmation email.", status: "done" },
        { id: "step-3", title: "Publish the release", prompt: "Publish the release.", status: "failed", blocked: true,
          error: "A release needs this plan's branch merged first." },
      ],
    },
  }),
  // A message was sent while the review ran, and the task is still working on it.
  session(TASK_REVIEW_MOVED_ON, "Printable return labels", { running: true, commits: 2, lastCommitModel: MODELS[0].id, latestReview: MOVED_ON_SUMMARY, lastTurnAt: ago(1) }),
  // The shared test slots: one task holds one (and has a second command in line), one only waits.
  session(TASK_RUNNING_TESTS, "Faster product search", { running: true, commits: 1, lastCommitModel: MODELS[0].id, lastTurnAt: ago(1), runningTests: true }),
  session(TASK_WAITING_TESTS, "Order export to CSV", {
    running: true, commits: 1, lastCommitModel: MODELS[0].id, lastTurnAt: ago(1), waitingForTests: true, testSlots: { inUse: 3, limit: 3 },
  }),
  session(TASK_REVIEW_LOOSE, "Notes on an order", { commits: 2, lastCommitModel: MODELS[0].id, latestReview: LOOSE_SUMMARY, lastTurnAt: ago(15) }),
  session(TASK_CONFLICT_CHECK, "Back-in-stock alerts", { commits: 3, lastCommitModel: MODELS[0].id, latestReview: CONFLICT_CHECK_SUMMARY, lastTurnAt: ago(18) }),
  session(TASK_AUTO_REVIEWING, "Gift notes at checkout", {
    commits: 2, lastCommitModel: MODELS[0].id, lastTurnAt: ago(3), autoBase: { autoReview: "on", autoSendFindings: "blockers" },
    latestReview: { ...AUTO_APPROVED_SUMMARY, id: "review-notes-1", status: "running", verdict: null, finishedAt: null },
    automationStatus: { state: "reviewing" },
  }),
  session(TASK_AUTO_CHECKS, "Loyalty tiers", {
    commits: 3, lastCommitModel: MODELS[0].id, lastTurnAt: ago(16), autoBase: AUTOMATION_ALL, latestReview: AUTO_APPROVED_SUMMARY,
    // The checks are running, as the Bridge reports them with the status it saved.
    pr: { number: 231, url: "https://example.com/orchard/pull/231", state: "open", base: "main", mergeableHead: REVIEW_RUN.commitSha,
      checks: { state: "pending", headSha: REVIEW_RUN.commitSha, failed: [] } },
    automationStatus: { state: "waiting_checks", detail: "its checks are still running" },
  }),
  session(TASK_AUTO_PAUSED, "Size guide on product pages", {
    commits: 2, lastCommitModel: MODELS[0].id, lastTurnAt: ago(22), autoBase: { autoReview: "on", autoSendFindings: "blockers_and_warnings" },
    autoPaused: { reason: "You stopped the task.", at: ago(22) },
    // An open pull request nobody reviewed: the row still has to say the task is paused, and why.
    pr: { number: 232, url: "https://example.com/orchard/pull/232", state: "open", base: "main" },
  }),
  session(TASK_AUTO_STOPPED, "Delivery slots", {
    commits: 3, lastCommitModel: MODELS[0].id, lastTurnAt: ago(40), autoBase: AUTOMATION_ALL, latestReview: AUTO_APPROVED_SUMMARY,
    // Approved and mergeable, and the checks of that commit failed: the step is the checks, not the merge.
    pr: { number: 233, url: "https://example.com/orchard/pull/233", state: "open", base: "main", mergeableHead: REVIEW_RUN.commitSha,
      checks: { state: "failed", headSha: REVIEW_RUN.commitSha, failed: ["unit tests"] } },
    autoPaused: { reason: "Checks failed on pull request #233: unit tests.", at: ago(38), by: "automation" },
  }),
  session(TASK_AUTO_HELD, "Wishlist badge in the header", {
    commits: 3, lastCommitModel: MODELS[0].id, lastTurnAt: ago(28), autoBase: AUTOMATION_ALL, latestReview: AUTO_APPROVED_SUMMARY,
  }),
  session(TASK_AUTO_MANUAL_REVIEW, "Recently viewed products", {
    commits: 2, lastCommitModel: MODELS[0].id, lastTurnAt: ago(6), autoBase: { autoSendFindings: "blockers_and_warnings" },
    // An open pull request at a commit nobody reviewed, with GitHub's checks still running on it.
    pr: { number: 234, url: "https://example.com/orchard/pull/234", state: "open", base: "main",
      checks: { state: "pending", headSha: REVIEW_RUN.commitSha, failed: [] } },
  }),
  session(TASK_STEP_UNREVIEWED, "Search suggestions", { commits: 2, lastCommitModel: MODELS[0].id, lastTurnAt: ago(5) }),
  session(TASK_STEP_FINDINGS, "Promo banner", { commits: 2, lastCommitModel: MODELS[0].id, latestReview: STEP_FINDINGS_SUMMARY, lastTurnAt: ago(11) }),
  session(TASK_STEP_UNWORKED, "Gift card balance", {
    commits: 2, lastCommitModel: MODELS[0].id, latestReview: STEP_UNWORKED_SUMMARY, lastTurnAt: ago(4),
    lastTurn: { outcome: "failed", at: ago(4), failure: STEP_UNWORKED_STANDING.cause },
  }),
  session(TASK_STEP_APPROVED, "Order tracking link", { commits: 2, lastCommitModel: MODELS[0].id, latestReview: stepSummary(STEP_APPROVED_RUN), lastTurnAt: ago(10) }),
  session(TASK_STEP_CONFLICT, "Tax by region", {
    commits: 3, lastCommitModel: MODELS[0].id, latestReview: stepSummary(STEP_CONFLICT_RUN), lastTurnAt: ago(13),
    pr: { number: 240, url: "https://example.com/orchard/pull/240", state: "open", base: "main", conflicted: true },
  }),
  session(TASK_STEP_CHECKS, "Free shipping bar", {
    commits: 2, lastCommitModel: MODELS[0].id, latestReview: stepSummary(STEP_CHECKS_RUN), lastTurnAt: ago(9),
    // "static analysis" failed on the reviewed commit, which a task can fix; nothing was sent to it yet.
    pr: { number: 241, url: "https://example.com/orchard/pull/241", state: "open", base: "main", mergeableHead: REVIEW_RUN.commitSha,
      checks: { state: "failed", headSha: REVIEW_RUN.commitSha, failed: ["static analysis"], fixable: ["static analysis"] } },
  }),
  session(TASK_STEP_CHECKS_RUNNING, "Store pickup", {
    commits: 2, lastCommitModel: MODELS[0].id, latestReview: stepSummary(STEP_RUNS[TASK_STEP_CHECKS_RUNNING]), lastTurnAt: ago(7),
    pr: { number: 242, url: "https://example.com/orchard/pull/242", state: "open", base: "main", mergeableHead: REVIEW_RUN.commitSha,
      checks: { state: "pending", headSha: REVIEW_RUN.commitSha, failed: [] } },
  }),
  session(TASK_STEP_MERGE_REFUSED, "Reorder button", {
    commits: 2, lastCommitModel: MODELS[0].id, latestReview: stepSummary(STEP_RUNS[TASK_STEP_MERGE_REFUSED]), lastTurnAt: ago(6),
    // What GitHub said, kept as it was said: the screen explains it and shows this under the explanation.
    pr: { number: 243, url: "https://example.com/orchard/pull/243", state: "open", base: "main", mergeableHead: REVIEW_RUN.commitSha,
      checks: { state: "passed", headSha: REVIEW_RUN.commitSha, failed: [] },
      mergeError: "GraphQL: Base branch was modified. Review and try the merge again. (mergePullRequest)" },
  }),
  // The task's last reply ended by asking the person something.
  // It has commits too: answering is still the next step, in the bar and on its row.
  session(TASK_STEP_WAITING, "Shipping estimates", { commits: 1, lastCommitModel: MODELS[0].id, lastTurnAt: ago(4), waitingFor: "Which carrier's rates should the estimate use?" }),
  session(TASK_STEP_REVIEWING, "Barcode scanner", { commits: 2, lastCommitModel: MODELS[0].id, latestReview: stepSummary(STEP_REVIEWING_RUN), lastTurnAt: ago(3) }),
  session(TASK_OUTSIDE_MERGE, "Low-stock badges", { commits: 3, lastCommitModel: MODELS[0].id, lastTurnAt: ago(14), outsideMerge: OUTSIDE_MERGE }),
  session(TASK_PLAN_DONE, "Order history page with reorder", {
    commits: 4, landed: true, done: true, branch: null, folder: null, completedAt: ago(2_900), lastTurnAt: ago(2_900),
    pr: { number: 201, url: "https://example.com/orchard/pull/201", state: "merged", base: "main", mergedAt: ago(2_900) },
    plan: plan("completed", ["Order list", "Order detail", "Reorder button"], 3),
  }),
  session(TASK_MERGED, "Show prices in the shopper's currency", {
    commits: 1, landed: true, done: true, branch: null, folder: null, completedAt: ago(1_500), lastTurnAt: ago(1_500),
    pr: { number: 207, url: "https://example.com/orchard/pull/207", state: "merged", base: "main", mergedAt: ago(1_500) },
  }),
];

/*
 * The walk through "Needs you": one task for every way a task can need a person, shown together in place of
 * the usual list (`walkScene.on`). Each is opened in turn and looked at as someone who has never seen the
 * product would: what happened, what do I press, what happens next. `row` is what the task's row carries,
 * `review` its latest review, `status` what Details reads beyond the row; `words` is what the row must say
 * and `press` the one highlighted button. An entry with `base` is one of the usual tasks, kept as it is.
 */
const walkScene = { on: false, refuseSend: "", fixingCommit: false, turns: false };
const WALK_HEAD = REVIEW_RUN.commitSha;
const WALK_OLD = "0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f";
const walkPr = (number, extra = {}) => ({ number, url: `https://example.com/orchard/pull/${number}`, state: "open", base: "main", mergeableHead: WALK_HEAD, ...extra });
const walkChecks = (state, failed = [], extra = {}) => ({ state, headSha: WALK_HEAD, failed, ...extra });
const walkStop = (reason, cause) => ({ reason, at: ago(20), by: "automation", ...(cause ? { cause } : {}) });
const WALK_COMMIT_REFUSED = { commitFailure: { ...COMMIT_REFUSED, output: COMMIT_REFUSED_OUTPUT }, uncommitted: [" M USER-GUIDE.md", " M src/checkout/OrderSummary.tsx", "?? docs/loyalty.md", "?? src/loyalty/points.ts"] };
const walkApproved = (id) => ({ ...STEP_APPROVED_RUN, id, summary: "The change does what was asked and its tests cover the new cases." });
const walkFindings = (id, extra = {}) => ({ ...STEP_UNWORKED_RUN, id, sentBackAt: undefined, sentBackMessageId: undefined, ...extra });
const walkSummary = (run, extra = {}) => ({
  ...stepSummary(run), round: run.round ?? 1,
  findingCount: run.findings.length, blockerCount: run.findings.filter((finding) => finding.severity === "blocker").length, ...extra,
});
const WALK_AUTO = { autoReview: "on", autoMerge: "on" };
const WALK_NO_ACCOUNT = "No account is left for this request. Claude (work) reached its usage limit. Claude (spare) is not signed in on this computer. Fix one in Settings → Accounts, or change the model.";
const COMMIT_STILL_REFUSED = "The project's pre-commit check still refuses the commit after the task tried to fix it twice: “2 matches in 2 files. Commit refused.” Let it try again, or look yourself?";
const walkDecision = [REVIEW_RUN, REVIEW_ROUND_1, REVIEW_ROUND_0].map((run) => ({ ...run, id: `walk-${run.id}` }));
const WALK = [
  { slug: "not-reviewed", title: "Product zoom on hover", row: { commits: 2 }, words: "Not reviewed · 2 commits", press: "Run Review" },
  { slug: "findings-to-send", title: "Promo code field", review: walkFindings("walk-review-promo"), row: { commits: 2 }, words: "Changes requested", press: "Send findings to task" },
  { slug: "findings-not-worked-on", title: "Gift receipt option",
    review: walkFindings("walk-review-receipt", { sentBackAt: STEP_UNWORKED_STANDING.at, sentBackMessageId: "walk-handoff" }), sendBack: STEP_UNWORKED_STANDING,
    row: { commits: 2 }, summary: { sentBackAt: STEP_UNWORKED_STANDING.at, sentBackCommit: WALK_HEAD, sendBack: STEP_UNWORKED_STANDING },
    words: "Stopped · 1 blocker · send again", press: "Send findings again" },
  { slug: "review-failed", title: "Stock count on product pages",
    review: { ...walkApproved("walk-review-stock"), status: "failed", verdict: null, summary: "", error: "The reviewer stopped before it gave a verdict." },
    row: { commits: 2 }, words: "Review failed", press: "Re-review" },
  { slug: "decision", title: "Cart API for the mobile app", review: walkDecision[0], history: walkDecision, row: { commits: 3 }, words: "Blocker · decide", press: "One more targeted fix" },
  { slug: "approved", title: "Order tracking page", review: walkApproved("walk-review-tracking"), row: { commits: 2 }, words: "Approved · ready to merge", press: "Ship & Merge" },
  { slug: "checks-failed", title: "Shipping cost preview", review: walkApproved("walk-review-shipping"),
    row: { commits: 2, pr: walkPr(301, { checks: walkChecks("failed", ["unit tests"], { fixable: ["unit tests"] }) }) },
    words: "PR #301 · checks failed", press: "Send failed checks to task" },
  { slug: "checks-fail-on-main-too", title: "Saved payment methods", review: walkApproved("walk-review-payment"),
    row: {
      commits: 2,
      pr: walkPr(302, { checks: walkChecks("failed", ["lint"], { fixable: ["lint"] }), checksOnBase: { headSha: WALK_HEAD, base: "main", failed: ["lint"] } }),
    },
    words: "PR #302 · checks failed", press: "View failed checks" },
  { slug: "main-passes-again", title: "Wishlist sharing link", review: walkApproved("walk-review-wishlist"),
    row: {
      commits: 2,
      pr: walkPr(312, { checks: walkChecks("failed", ["lint"], { fixable: ["lint"] }), checksOnBase: { headSha: WALK_HEAD, base: "main", failed: ["lint"], basePassed: true } }),
    },
    words: "PR #312 · checks failed", press: "Merge PR" },
  { slug: "checks-never-finished", title: "Store locator map", review: walkApproved("walk-review-locator"),
    row: { commits: 2, pr: walkPr(303, { checks: walkChecks("pending", [], { overdue: true }) }) },
    words: "PR #303 · checks still running", press: "View checks" },
  { slug: "checks-wait-ran-out", title: "Bulk discount rules", review: walkApproved("walk-review-bulk"),
    row: { commits: 2, autoBase: AUTOMATION_ALL, pr: walkPr(304, { checks: walkChecks("pending") }), autoPaused: walkStop("The checks of pull request #304 had not finished after 30 minutes.") },
    words: "Checks did not finish", press: "Resume automation" },
  { slug: "check-failed-again-after-rerun", title: "Abandoned basket email", review: walkApproved("walk-review-basket"),
    row: {
      commits: 2, autoBase: WALK_AUTO, pr: walkPr(305, { checks: walkChecks("failed", ["unit tests"], { fixable: ["unit tests"] }) }),
      autoPaused: walkStop("Checks failed on pull request #305: unit tests.", { kind: "checks_failed", pr: 305, head: WALK_HEAD, failed: ["unit tests"] }),
    },
    words: "PR #305 · checks failed", press: "Send failed checks to task" },
  { slug: "checks-fail-after-two-fixes", title: "Returns portal", review: walkApproved("walk-review-returns"),
    row: {
      commits: 4, autoBase: AUTOMATION_ALL, pr: walkPr(306, { checks: walkChecks("failed", ["end-to-end tests"], { fixable: ["end-to-end tests"] }) }),
      autoPaused: walkStop("The check “end-to-end tests” still fails on pull request #306 after the task tried to fix it twice. Let it try again, merge anyway, or leave it?",
        { kind: "checks_failed", pr: 306, head: WALK_HEAD, failed: ["end-to-end tests"] }),
    },
    words: "PR #306 · checks failed", press: "Send failed checks to task" },
  { slug: "conflict", title: "Tax-inclusive prices", review: walkApproved("walk-review-tax"), row: { commits: 3, pr: walkPr(307, { conflicted: true }) }, words: "PR #307 · conflict", press: "Resolve conflicts" },
  { slug: "conflict-not-settled", title: "Subscription orders", review: walkApproved("walk-review-subscriptions"),
    row: {
      commits: 3, autoBase: AUTOMATION_ALL, pr: walkPr(308, { conflicted: true }),
      autoPaused: walkStop("The pull request still conflicts after 2 automatic attempts to resolve it.", { kind: "conflict", pr: 308, head: WALK_HEAD }),
    },
    words: "PR #308 · conflict", press: "Resolve conflicts" },
  { slug: "conflict-in-the-copy", title: "Basket in the header", row: { commits: 2, hasLocalConflicts: true }, status: { conflictingFiles: ["src/header/Basket.tsx"] }, words: "Merge conflict", press: "Ask the task to fix conflicts" },
  { slug: "uncommitted-edits", title: "Loyalty tier badges", row: { commits: 2, hasUncommitted: true }, status: { uncommitted: [" M src/loyalty/Badge.tsx", "?? src/loyalty/tiers.ts"] },
    words: "Uncommitted edits · ask to finish", press: "Ask the task to finish" },
  { slug: "merge-refused", title: "Guest checkout", review: walkApproved("walk-review-guest"),
    row: { commits: 2, pr: walkPr(309, { checks: walkChecks("passed"), mergeError: "Pull request #309 is not mergeable: the base branch policy prohibits the merge." }) },
    words: "PR #309 · blocked by a branch rule", press: "View PR" },
  { slug: "commit-needs-ok", base: TASK_CHECKS_CHANGED, title: "Faster gate before a push", words: "Needs your OK", press: "Allow and commit" },
  { slug: "commit-refused", base: TASK_COMMIT_BLOCKED, title: "Loyalty points at checkout", words: "Commit blocked", press: "Send to task" },
  // Automation sent it back twice and the check still says no: its question is what the card asks.
  { slug: "commit-still-refused", title: "Store opening hours",
    row: { commits: 1, commitFailure: COMMIT_REFUSED, autoBase: AUTOMATION_ALL, autoPaused: { ...walkStop(COMMIT_STILL_REFUSED), commitRefused: true } },
    status: WALK_COMMIT_REFUSED, words: "Commit blocked", press: "Send to task" },
  { slug: "off-its-branch", title: "Gift message on the slip", row: { commits: 3, offBranch: { on: "main" } }, words: "Copy off its branch", press: "Return to task branch" },
  { slug: "plan-paused", title: "Product reviews", row: { commits: 1, plan: { ...plan("paused", ["Review model", "Review form", "Star summary"], 1), state: "paused" } }, words: "Plan paused · resume", press: "Resume" },
  { slug: "plan-step-failed", title: "Size charts",
    row: { commits: 2, plan: { state: "failed", currentStepIndex: 1, steps: [
      { id: "step-1", title: "Chart data", prompt: "Chart data.", status: "done" },
      { id: "step-2", title: "Chart on product pages", prompt: "Chart on product pages.", status: "failed", error: "The step's reply failed before it finished." },
      { id: "step-3", title: "Unit switch", prompt: "Unit switch.", status: "pending" },
    ] } },
    words: "Plan step failed", press: "Retry step" },
  // The step's work is finished and only its commit waits: the card says what the OK does to the plan.
  { slug: "plan-step-needs-ok", title: "Faster checks before a push",
    row: { commits: 1, commitFailure: CHECKS_CHANGED, plan: { state: "failed", currentStepIndex: 1, steps: [
      { id: "step-1", title: "Time each check", prompt: "Time each check.", status: "done" },
      { id: "step-2", title: "Run only what changed", prompt: "Run only what changed.", status: "failed", commitWaiting: true, error: "Its changes wait for your OK to commit (see Pull Request)." },
      { id: "step-3", title: "Say what was skipped", prompt: "Say what was skipped.", status: "pending" },
      { id: "step-4", title: "Write it up", prompt: "Write it up.", status: "pending" },
    ] } },
    status: { commitFailure: CHECKS_CHANGED, uncommitted: [" M .githooks/pre-push", " M package.json", " M scripts/gate.mjs"] },
    words: "Needs your OK", press: "Allow and commit" },
  // The step's work is finished and only its commit was refused: one thing to press, and no Retry beside it.
  { slug: "plan-step-commit-refused", title: "Loyalty points on every order",
    row: { commits: 1, commitFailure: COMMIT_REFUSED, plan: { state: "failed", currentStepIndex: 1, steps: [
      { id: "step-1", title: "Points model", prompt: "Points model.", status: "done" },
      { id: "step-2", title: "Points at checkout", prompt: "Points at checkout.", status: "failed", commitRefused: true, error: "Its work is finished, but its commit was refused (see Pull Request)." },
      { id: "step-3", title: "Points on the receipt", prompt: "Points on the receipt.", status: "pending" },
      { id: "step-4", title: "Write it up", prompt: "Write it up.", status: "pending" },
    ] } },
    status: WALK_COMMIT_REFUSED, words: "Commit blocked", press: "Send to task" },
  { slug: "plan-step-blocked", title: "Spring sale launch",
    row: { commits: 3, plan: { state: "failed", currentStepIndex: 2, steps: [
      { id: "step-1", title: "Sale prices", prompt: "Sale prices.", status: "done" },
      { id: "step-2", title: "Sale banner", prompt: "Sale banner.", status: "done" },
      { id: "step-3", title: "Publish the release", prompt: "Publish the release.", status: "failed", blocked: true, error: "A release needs this plan's branch merged first." },
    ] } },
    words: "Plan step blocked", press: "Retry step" },
  { slug: "question", title: "Delivery estimates", row: { commits: 1, waitingFor: "Which carrier's rates should the estimate use?" }, words: "Waiting for your answer", press: "Reply" },
  { slug: "question-before-any-work", title: "Currency rounding", row: { commits: 0, waitingFor: "Should totals round to the nearest cent or the nearest five?" }, status: { commits: [], changedFiles: [] }, words: "Waiting for your answer", press: "Reply" },
  { slug: "approval", base: TASK_UI, title: "Order summary panel", row: { title: "Order summary panel", running: true, needsAttention: true }, permission: true, words: "Needs approval", press: "Answer" },
  { slug: "paused-by-you", title: "Search filters", row: { commits: 2, autoBase: AUTOMATION_ALL, autoPaused: { reason: "Paused by you.", at: ago(12) } }, words: "Paused by you", press: "Run Review" },
  { slug: "no-account-left", title: "Order confirmation page", row: { commits: 2, autoBase: AUTOMATION_ALL, autoPaused: walkStop(WALK_NO_ACCOUNT) },
    words: "No account left", press: "Open Accounts" },
  { slug: "no-account-left-before-any-work", title: "Wishlist reminders", row: { commits: 0, autoBase: AUTOMATION_ALL, autoPaused: walkStop(WALK_NO_ACCOUNT) }, status: { commits: [], changedFiles: [] },
    words: "No account left", press: "Open Accounts" },
  { slug: "answered-without-a-commit", title: "Coupon stacking",
    review: walkFindings("walk-review-stacking", { sentBackAt: ago(30), sentBackMessageId: "walk-handoff-2" }), sendBack: { state: "answered", at: ago(30) }, replied: true,
    summary: { sentBackAt: ago(30), sentBackCommit: WALK_HEAD, sendBack: { state: "answered", at: ago(30) }, repliedAfterSendBack: true },
    row: { commits: 2, autoBase: AUTOMATION_ALL, autoPaused: walkStop("The task answered the findings without a new commit.") },
    words: "Task replied · no new commit", press: "Review updates" },
  { slug: "older-stop-review-owed", title: "Price history chart", review: { ...walkApproved("walk-review-history"), commitSha: WALK_OLD }, stale: true,
    summary: { headSha: WALK_HEAD, stale: true },
    row: {
      commits: 3, autoBase: AUTOMATION_ALL, lastTurnAt: ago(5), pr: walkPr(310, { checks: walkChecks("pending") }),
      autoPaused: walkStop("Checks failed on pull request #310: unit tests.", { kind: "checks_failed", pr: 310, head: WALK_OLD, failed: ["unit tests"] }),
    },
    words: "PR #310 · review out of date · re-review", press: "Review updates" },
  { slug: "older-stop-nothing-else", title: "Recently ordered list", review: walkApproved("walk-review-recent"),
    row: {
      commits: 3, autoBase: AUTOMATION_ALL, pr: walkPr(311, { checks: walkChecks("pending") }),
      autoPaused: walkStop("Checks failed on pull request #311: unit tests.", { kind: "checks_failed", pr: 311, head: WALK_OLD, failed: ["unit tests"] }),
    },
    words: "Resume automation", press: "Resume automation" },
  { slug: "project-not-on-github", title: "Store locator", review: walkApproved("walk-review-locator"), row: { commits: 2 }, status: { noRemote: true },
    words: "Approved · ready to merge", press: "Connect to GitHub" },
].map((entry) => ({ ...entry, id: entry.base ?? `walk-${entry.slug}` }));
/*
 * A list with every turn in it (`walkScene.turns`): the agent at work, Meridian with the next step, and the
 * person's turn. `automationStatus` is what the Bridge says automation is doing; `words` is what the row says,
 * `who` whose turn its icon shows, and `path` the line its tooltip and the card in Details give.
 */
const TURNS_REVIEW = { autoReview: "on", autoSendFindings: "blockers_and_warnings" };
const TURNS = [
  { slug: "at-work", title: "Express checkout", row: { running: true, commits: 1, autoBase: AUTOMATION_ALL, lastTurnAt: ago(1) }, who: "agent", words: "Working" },
  { slug: "next-review", title: "Stock alerts by email", row: { commits: 2, autoBase: AUTOMATION_ALL, automationStatus: { state: "looking", next: "review" } },
    who: "meridian", words: "Next: review", path: "Built. In line for review. Then checks, then merge unless UI files changed." },
  { slug: "in-line", title: "Order search by date", row: { commits: 3, autoBase: AUTOMATION_ALL, automationStatus: { state: "review_queue", ahead: 2 } },
    who: "meridian", words: "Next: review (2 ahead)", path: "Built. In line for review, 2 ahead. Then checks, then merge unless UI files changed." },
  { slug: "in-review", title: "Bulk price editor", review: { ...walkApproved("turns-review-price"), status: "running", verdict: null, summary: "", finishedAt: null },
    row: { commits: 2, autoBase: TURNS_REVIEW, automationStatus: { state: "reviewing" } }, who: "meridian", words: "Reviewing…", path: "Built. In review. Then you merge." },
  { slug: "sending", title: "Refund reasons", review: walkFindings("turns-review-refund"), row: { commits: 2, autoBase: AUTOMATION_ALL, automationStatus: { state: "sending" } },
    who: "meridian", words: "Sending findings back", path: "Built and reviewed. Sending the findings back. Then the fix, then review, then checks, then merge unless UI files changed." },
  { slug: "opening-pr", title: "Gift wrapping", review: walkApproved("turns-review-wrap"), row: { commits: 2, autoBase: AUTOMATION_ALL, automationStatus: { state: "opening_pr" } },
    who: "meridian", words: "Opening pull request", path: "Built and approved. Opening the pull request. Then checks, then merge." },
  { slug: "checks", title: "Local pickup times", review: walkApproved("turns-review-pickup"),
    row: { commits: 2, autoBase: AUTOMATION_ALL, pr: walkPr(321, { checks: walkChecks("pending") }), automationStatus: { state: "waiting_checks", detail: "its checks are still running" } },
    who: "meridian", words: "Waiting for checks, then merges", path: "Built and approved. Waiting for checks. Then merge." },
  { slug: "question", title: "Delivery estimates", row: { commits: 1, autoBase: AUTOMATION_ALL, waitingFor: "Which carrier's rates should the estimate use?" }, who: "person", words: "Waiting for your answer" },
  { slug: "yours-to-merge", title: "Compare products", review: walkApproved("turns-review-compare"), row: { commits: 2, autoBase: TURNS_REVIEW }, who: "person", words: "Approved · ready to merge" },
  { slug: "stalled", title: "Customer notes",
    row: { commits: 2, autoBase: AUTOMATION_ALL, automationStatus: { state: "stalled", brief: "Review gave no result", detail: "Meridian already started a review of 9c0f2ab, and there is no result of it. Start one yourself." } },
    who: "person", words: "Review gave no result" },
  { slug: "pull-request", title: "Store hours", review: walkApproved("turns-review-hours"),
    row: { commits: 2, pr: walkPr(322, { checks: walkChecks("passed") }) }, who: "person", words: "PR #322 · approved" },
  { slug: "not-reviewed", title: "Size filter", row: { commits: 1 }, who: "person", words: "Not reviewed · 1 commit" },
].map((entry) => ({ ...entry, id: `turns-${entry.slug}` }));
/*
 * A list with a waiting draft in every state (`draftScene.on`), behind the first task of a numbered piece of work.
 * `text` is what the row says and `state` how it is coloured; `choice` is what its menu and its editor show as
 * chosen, for the drafts that still have the choice.
 */
const draftScene = { on: false, holds: {} };
const RETURNS_FIRST = { title: "Returns 1/3: Request form", session: "drafts-first" };
const RETURNS_SECOND = { title: "Returns 2/3: Print the label", session: "drafts-one" };
const waitingDraft = (id, title, draftDependency, start, extra = {}) => ({
  start: { able: true, hold: false, holdBy: "title", state: "waiting", ...start }, id: `drafts-${id}`, title, row: { draftDependency, ...extra },
});
const DRAFTS = [
  { ...waitingDraft("one", RETURNS_SECOND.title, "Waiting for 1/3 to merge", { after: [RETURNS_FIRST] }), text: "Starts after 1/3 merges", state: "next", choice: "Start by itself" },
  { ...waitingDraft("two", "Returns 3/3: Refund the order", "Waiting for 1/3 and 2/3 to merge", { after: [RETURNS_FIRST, RETURNS_SECOND] }), text: "Starts after 2 tasks merge", state: "next", choice: "Start by itself" },
  { ...waitingDraft("starting", "Refund emails", "Ready to start", { state: "starting", after: [{ title: "Email templates", merged: true }] }), text: "Starting", state: "next", group: "Working" },
  { ...waitingDraft("ready", "Loyalty points", "Ready to start", { state: "ready", after: [{ title: "Customer accounts", merged: true }], stayed: { why: "held", at: ago(20) }, hold: true, holdBy: "choice" }), text: "Ready, waiting for you", state: "ready" },
  { ...waitingDraft("held", "Discount codes", "Waiting for Tax by region to merge", { hold: true, holdBy: "choice", after: [{ title: "Tax by region", session: "elsewhere" }] }), text: "Waiting for Tax by region, then for you", state: "waiting", choice: "Wait for me" },
  { ...waitingDraft("release", "Release the returns page", "Waiting for 3/3 to merge", { hold: true, after: [{ title: "Returns 3/3: Refund the order", session: "drafts-two" }] }), text: "Waiting for Returns 3/3: Refund the ord…, then for you", state: "waiting", choice: "Wait for me" },
  { ...waitingDraft("off", "Barcode labels", "Waiting for Shelf numbers to merge", { after: [{ title: "Shelf numbers", session: "elsewhere" }] }, { autoBase: {} }), text: "Waiting for Shelf numbers, then for you", state: "waiting", choice: "Start by itself" },
  { ...waitingDraft("check", "Courier pickup", "Check: Confirm the courier's account", { able: false, check: true }), text: "You start it · Check: Confirm the courier's account", state: "waiting" },
  { ...waitingDraft("failed", "Store credit", "Ready to start", { state: "ready", after: [{ title: "Gift balance", merged: true }], stayed: { why: "failed", at: ago(4), reason: "No Claude account has usage left until 18:00." } }), text: "Could not start", state: "failed", group: "Needs you" },
].map((entry) => ({ ...entry, shown: entry.title.replace(/ \d\/\d:/, ":") }));
function draftRows() {
  const automation = { ...TURNS_REVIEW, autoStartDrafts: "on" };
  return [session(RETURNS_FIRST.session, RETURNS_FIRST.title, { commits: 2, lastCommitModel: MODELS[0].id, autoBase: automation, automationStatus: { state: "looking", next: "review" } }),
    ...DRAFTS.map(({ id, title, start, row }) => session(id, title, {
      draft: true, branch: null, folder: null, draftPrompt: `${title.replace(/^.*: /, "")}, as the plan describes it.`, messageCount: 0, autoBase: automation, ...row,
      draftStart: { ...start, ...(id in draftScene.holds ? { hold: draftScene.holds[id], holdBy: "choice" } : {}) },
    }))];
}
const WALK_BY_ID = Object.fromEntries([...WALK, ...TURNS].map((entry) => [entry.id, entry]));
/** The walk's tasks as rows: the usual ones as they are, the others made from the table. */
function walkRows() {
  return (walkScene.turns ? TURNS : WALK).map((entry) => entry.base ? { ...SESSIONS.find((row) => row.id === entry.base), ...entry.row }
    : session(entry.id, entry.title, {
      // The task's last reply came before anything automation stopped for.
      lastCommitModel: MODELS[0].id, lastTurnAt: ago(45),
      ...(entry.review ? { latestReview: walkSummary(entry.review, entry.summary) } : {}),
      ...entry.row,
    }));
}

/** A long run of reads and searches with one failure in the middle: more rows than the activity window shows at once. */
const UI_SURVEY = [
  ["Read", "/work/orchard/src/checkout/Checkout.tsx", 320],
  ["Read", "/work/orchard/src/cart/useCart.ts", 280],
  ["Grep", "shippingThreshold", 840],
  ["Read", "/work/orchard/src/cart/totals.ts", 260],
  ["Glob", "src/checkout/**/*.test.tsx", 410],
  ["Read", "/work/orchard/src/checkout/Checkout.test.tsx", 300],
  ["Bash", "pnpm ls --depth 0 --filter @orchard/web", 2_300],
  ["Read", "/work/orchard/src/checkout/legacy/Summary.tsx", 0, "failed"],
  ["Grep", "formatMoney\\(", 760],
  ["Read", "/work/orchard/src/lib/money.ts", 240],
  ["Read", "/work/orchard/src/checkout/checkout.css", 290],
  ["Grep", "@media \\(max-width", 910],
  ["Read", "/work/orchard/src/theme/breakpoints.ts", 250],
  ["Bash", "git log --oneline -5 -- src/checkout", 1_100],
].map(([name, arg, durationMs, status = "completed"], index) => ({
  id: `ui-survey-${index}`, role: "tool", title: `${name}: ${arg}`, status, durationMs,
  text: status === "failed" ? "File does not exist." : name === "Bash" ? `$ ${arg}` : "",
}));

/** The conversation Project Chat held before it was cleared, and how the snapshot lists it. */
const EARLIER_MESSAGES = [
  { id: "e-1", role: "user", text: "Which pages does a shopper pass through between the cart and the receipt?" },
  { id: "e-2", role: "assistant", model: MODELS[0].id, text: "Three: the cart, the order summary and the payment page. The receipt is an email, not a page." },
  { id: "e-3", role: "user", text: "Good. Checkout is the next piece of work then." },
];
const EARLIER_SESSION = { id: "7d1f0c52-3b8e-4a6f-9c1d-2e5a8b4f6071", endedAt: "2026-03-02T16:20:00.000Z", messageCount: EARLIER_MESSAGES.length, model: MODELS[0].id };
/** Each session's context reading, one per state of the composer's ring: green on the task that opens
 *  first, amber on the reviewed task, red from a CLI's own gauge in Project Chat, which stands at 83%: a
 *  chat full enough to be told so. Every other session has none, which is the ring's unknown state. */
const reading = (used, extra = {}) => ({
  used, window: 200_000, basis: "request", input: 1_200, cacheRead: used - 5_200, cacheWrite: 4_000,
  model: MODELS[0].id, at: ago(4), ...extra,
});
const CONTEXT = {
  [TASK_UI]: reading(76_800),
  [TASK_REVIEWED]: reading(131_000),
  main: { used: 166_000, window: 200_000, basis: "gauge", model: MODELS[0].id, at: ago(30) },
};

const stepTalk = (key, asked, answered) => [
  { id: `${key}-1`, role: "user", text: asked },
  { id: `${key}-2`, role: "assistant", model: MODELS[0].id, text: answered },
];
const TRANSCRIPTS = {
  [TASK_STEP_UNREVIEWED]: [...stepTalk("ss", "Suggest products as the shopper types in the search box.", "Suggestions appear after two letters, from the product names and categories, and the arrow keys move through them.\n\nThe list is capped at eight and closes on Escape."), { id: "ss-3", role: "notice", text: "Committed 4 files." }],
  [TASK_STEP_FINDINGS]: [...stepTalk("pb", "Show a banner for the spring promotion at the top of the shop.", "The banner is in, with the promotion's dates read from the shop settings and a button to dismiss it."), { id: "pb-3", role: "notice", text: "Committed 3 files." }],
  [TASK_STEP_UNWORKED]: [
    ...stepTalk("gc", "Show a gift card's balance on the account page.", "The account page lists each gift card with what is left on it."),
    { id: "gc-3", role: "notice", text: "Committed 3 files." },
    { id: "gc-4", role: "user", reviewId: STEP_UNWORKED_RUN.id, status: "interrupted", text: "Review findings to fix:\n\n1. Blocker · src/giftcards/Balance.tsx:22 · An empty card still says it can be used\nShow a card with nothing left as used up, and refuse it at checkout." },
    { id: "gc-5", role: "notice", text: "The task stopped: the tool exited before it answered (exit code 1)." },
  ],
  [TASK_STEP_APPROVED]: [...stepTalk("ot", "Add a tracking link to the order page.", "The order page links to the carrier's tracking page. An order that has not shipped says so in place of the link."), { id: "ot-3", role: "notice", text: "Committed 2 files." }],
  [TASK_STEP_CONFLICT]: [...stepTalk("tr", "Work out tax by the shopper's region.", "Tax is looked up by region and shown on its own line in the order summary."), { id: "tr-3", role: "notice", text: "Committed 5 files." }],
  [TASK_STEP_CHECKS_RUNNING]: [...stepTalk("sp", "Offer pickup from a store at checkout.", "Store pickup is offered for stores that have the whole basket in stock."), { id: "sp-3", role: "notice", text: "Committed 3 files." }],
  [TASK_STEP_MERGE_REFUSED]: [...stepTalk("rb", "Let shoppers order the same things again.", "A past order can be put back in the basket with one button."), { id: "rb-3", role: "notice", text: "Committed 5 files." }],
  [TASK_STEP_CHECKS]: [...stepTalk("fs", "Show how far the basket is from free shipping.", "A bar above the basket counts down to free shipping and hides once the basket qualifies."), { id: "fs-3", role: "notice", text: "Committed 4 files." }],
  [TASK_STEP_WAITING]: stepTalk("se", "Show a shipping estimate on the product page.", "I can show an estimate from the parcel's weight and the shopper's postcode, but the shop has two carriers set up and their rates differ.\n\nWhich carrier's rates should the estimate use?"),
  [TASK_STEP_REVIEWING]: [...stepTalk("bs", "Let staff scan a barcode to find a product.", "Staff can scan with the device's camera from the stock page; an unknown code offers to create the product."), { id: "bs-3", role: "notice", text: "Committed 6 files." }],
  [TASK_REVIEW_MOVED_ON]: [
    { id: "rl-1", role: "user", text: "Add a printable return label to the order page." },
    { id: "rl-2", role: "assistant", model: MODELS[0].id, text: "The label prints from the order page and carries the shop's return address." },
    { id: "rl-3", role: "notice", text: "Committed 3 files." },
    { id: "rl-4", role: "user", text: "Also add it to the changelog." },
    { id: "rl-5", role: "notice", status: "info", text: "A review is running. It will cover the work before this message." },
    { id: "rl-6", role: "assistant", model: MODELS[0].id, text: "Adding the entry under Unreleased." },
  ],
  main: [
    { id: "m-1", role: "user", text: "Plan the checkout work. Keep each step small enough to review on its own." },
    { id: "m-2", role: "assistant", model: MODELS[0].id, text: "Four steps, each its own task:\n\n1. **Cart API**: totals and the shipping rule on the server.\n2. **Order summary panel**: the panel shoppers see before paying.\n3. **Receipt email**: sent when an order is placed.\n4. **Payment errors**: what the shopper is told when a card is declined.\n\nStep 1 is running. Steps 2 and 3 are saved as drafts, each waiting on the one before it." },
    { id: "m-3", role: "user", text: "Start step 2 once the cart totals are in." },
    { id: "m-4", role: "assistant", model: MODELS[0].id, text: "Started. Step 2 reads the totals the Cart API returns, so it does not compute prices itself." },
  ],
  [TASK_UI]: [
    { id: "ui-1", role: "user", text: "Add the order summary panel to checkout: line items, shipping, tax and the total, with the total always visible on a phone." },
    { id: "ui-1a", role: "assistant", model: MODELS[0].id, text: "I'll read how the cart is loaded before adding the panel." },
    ...UI_SURVEY,
    { id: "ui-1b", role: "assistant", model: MODELS[0].id, text: "The cart read already carries shipping and tax. Adding the panel and its test." },
    { id: "ui-2", role: "tool", title: "Edit: /work/orchard/src/checkout/OrderSummary.tsx", text: "@@ line 1\n+ export function OrderSummary({ cart }: { cart: Cart }) {\n+   return (\n+     <aside className=\"order-summary\" aria-label=\"Order summary\">", status: "completed", durationMs: 310 },
    { id: "ui-2a", role: "tool", title: "Bash: pnpm test src/checkout", text: "$ pnpm test src/checkout\n FAIL  src/checkout/OrderSummary.test.tsx > shows Free over the threshold\nAssertionError: expected '$0.00' to be 'Free'\n[exit 1]", status: "failed", durationMs: 9_400 },
    { id: "ui-2b", role: "tool", title: "Edit: /work/orchard/src/checkout/shipping.ts", text: "@@ line 12\n- return formatMoney(0);\n+ return \"Free\";", status: "completed", durationMs: 240 },
    { id: "ui-2c", role: "tool", title: "Bash: pnpm dev --port 5199", text: "$ pnpm dev --port 5199", status: "interrupted" },
    { id: "ui-3", role: "tool", title: "Bash: pnpm test src/checkout", text: "$ pnpm test src/checkout\nTest Files  3 passed (3)\n     Tests  14 passed (14)", status: "completed", durationMs: 72_000 },
    { id: "ui-4", role: "assistant", model: MODELS[0].id, text: "The order summary panel is in.\n\n- **Line items** come from the cart read, with quantity and line total.\n- **Shipping and tax** are separate rows; shipping reads \"Free\" over the threshold.\n- **The total** sticks to the bottom of the screen on a phone.\n\nRun the checkout tests with:\n\n```sh\npnpm test src/checkout\n```\n\nTests pass. The screenshots in Review show the panel wide and narrow." },
    { id: "ui-5", role: "notice", text: "Committed 4 files." },
  ],
  [TASK_REVIEWED]: [
    { id: "c-1", role: "user", text: "Build the cart API: totals on the server and free shipping over the threshold." },
    { id: "c-2", role: "assistant", model: MODELS[0].id, text: "The cart endpoints return totals with each read, and orders over the threshold ship free. Tests cover a single item, several items and the threshold itself." },
    { id: "c-3", role: "notice", text: "Committed 6 files. Pull request #212 is open: https://example.com/orchard/pull/212" },
  ],
  [TASK_PLAN_FAILED]: [
    { id: "c-1", role: "user", text: "Add coupons to checkout." },
    { id: "c-2", role: "notice", text: "Step 1/4 (Coupon model) finished and merged." },
    { id: "c-3", role: "notice", status: "failed", text: "Parallel Step 2/4 (Apply at checkout) could not merge: Merge conflict in src/checkout/Checkout.tsx" },
    { id: "c-4", role: "notice", status: "failed", text: "Parallel wave finished with failed step(s). Retry failed step(s) sequentially or skip to continue." },
  ],
  [TASK_OFF_BRANCH]: [
    { id: "g-1", role: "user", text: "Let shoppers add gift wrap at checkout." },
    { id: "g-2", role: "assistant", model: MODELS[0].id, text: "Gift wrap is a checkbox on the order summary, priced per order." },
    { id: "g-3", role: "notice", text: "Committed 3 files." },
  ],
  [TASK_BLOCKED_STEP]: [
    { id: "n-1", role: "user", text: "Add a newsletter signup and publish it." },
    { id: "n-2", role: "assistant", model: MODELS[0].id, text: "I did not publish a release: a release is cut from the main branch, and this plan's branch is not merged yet." },
    { id: "n-3", role: "notice", status: "failed", text: "Plan stopped on Step 3/3 (Publish the release): blocked. A release needs this plan's branch merged first." },
  ],
  [TASK_OUTSIDE_MERGE]: [
    { id: "s-1", role: "user", text: "Show a low-stock badge when few are left." },
    { id: "s-2", role: "assistant", model: MODELS[0].id, text: "The badge shows on the product page as well as in the list." },
    { id: "s-3", role: "notice", text: "Committed 1 file." },
  ],
  [TASK_COMMIT_BLOCKED]: [
    { id: "l-1", role: "user", text: "Give shoppers loyalty points at checkout." },
    { id: "l-2", role: "assistant", model: MODELS[0].id, text: "Points are earned on each order and shown in the order summary. The guide has a new section on how they are worked out." },
    { id: "l-3", role: "notice", status: "failed", text: "This reply's changes could not be committed: 2 matches in 2 files. Commit refused." },
  ],
  [TASK_CHECKS_CHANGED]: [
    { id: "g-1", role: "user", text: "Make the gate before a push skip the suites that did not change." },
    { id: "g-2", role: "assistant", model: MODELS[0].id, text: "The gate now runs only the suites whose files changed, and the push hook passes it the pushed range." },
    // An earlier one, from a commit since made: the cockpit shows only the last, and only while it waits.
    { id: "g-0", role: "notice", status: "commit-wait", text: "Waiting for your OK to commit (see Pull Request)." },
    { id: "g-3", role: "notice", status: "commit-wait", text: "Waiting for your OK to commit (see Pull Request)." },
  ],
  [TASK_PLAN_PARALLEL]: [
    { id: "w-1", role: "user", text: "Add a wishlist shoppers can share." },
    { id: "w-2", role: "notice", status: "started", text: "Starting parallel wave (3 steps): 1. Wishlist model · 2. Share link · 3. Heart button." },
  ],
  [TASK_MERGED]: [
    { id: "p-1", role: "user", text: "Show prices in the shopper's currency." },
    { id: "p-2", role: "assistant", model: MODELS[0].id, text: "Prices now follow the shopper's locale. Merged in pull request #207." },
  ],
};

const UI_HEAD = "9d2f4a6c8e0b1d3f5a7c9e1b3d5f7a9c1e3b5d7f";

function taskStatus(id) {
  const row = listedSessions().find((entry) => entry.id === id);
  const project = { key: PROJECT, folder: "/work/orchard", branch: "main", uncommitted: [], uncommittedCount: 0, leftBehind: [] };
  if (!row || row.kind === "project-chat" || row.draft) return { project, task: null };
  const ui = id === TASK_UI;
  if (id === TASK_CHECKS_CHANGED) {
    return {
      project,
      task: {
        id, title: row.title, branch: row.branch, folder: row.folder, landed: false, pr: null,
        headSha: "7d9f1b3d5f7a9c1e3b5d7f9d2f4a6c8e0b1d3f5a", commits: [], changedFiles: [],
        uncommitted: [" M .githooks/pre-push", " M package.json", " M scripts/gate.mjs", " M scripts/gate.test.mjs", "?? scripts/changed-suites.mjs"],
        behindCount: 0, conflictingFiles: [], resolvingConflicts: null, cleanupError: null,
        commitFailure: CHECKS_CHANGED,
      },
    };
  }
  if (id === TASK_COMMIT_BLOCKED) {
    return {
      project,
      task: {
        id, title: row.title, branch: row.branch, folder: row.folder, landed: false, pr: null,
        headSha: "5c7e9a1b3d5f7a9c1e3b5d7f9d2f4a6c8e0b1d3f", commits: [], changedFiles: [],
        uncommitted: [" M USER-GUIDE.md", " M src/checkout/OrderSummary.tsx", "?? docs/loyalty.md", "?? src/loyalty/points.ts"],
        behindCount: 0, conflictingFiles: [], resolvingConflicts: null, cleanupError: null,
        commitFailure: { ...COMMIT_REFUSED, output: COMMIT_REFUSED_OUTPUT },
      },
    };
  }
  return {
    project,
    task: {
      id, title: row.title, branch: row.branch, folder: row.folder, landed: row.landed, pr: row.pr,
      headSha: row.landed ? null : ui ? UI_HEAD : REVIEW_RUN.commitSha,
      commits: ui
        ? [{ sha: UI_HEAD, subject: "Keep the total visible on narrow screens" }, { sha: "71c3e5a", subject: "Add the order summary panel" }]
        : row.landed ? [] : [{ sha: REVIEW_RUN.commitSha, subject: "Free shipping over the threshold" }, { sha: "2ac4e6f", subject: "Cart totals on the server" }, { sha: "0b1d3f5", subject: "Cart read and write endpoints" }],
      changedFiles: ui
        ? [{ status: "A", path: "src/checkout/OrderSummary.tsx" }, { status: "A", path: "src/checkout/orderSummary.css" }, { status: "M", path: "src/checkout/Checkout.tsx" }, { status: "A", path: "src/checkout/OrderSummary.test.tsx" }]
        : row.landed ? [] : [{ status: "A", path: "api/cart/totals.ts" }, { status: "A", path: "api/cart/shipping.ts" }, { status: "M", path: "api/routes.ts" }],
      uncommitted: id === TASK_REVIEW_LOOSE ? [" M CHANGELOG.md"] : [], behindCount: 0, conflictingFiles: [], resolvingConflicts: null, cleanupError: null,
      ...(row.offBranch ? { offBranch: row.offBranch } : {}),
      ...(row.outsideMerge ? { outsideMerge: row.outsideMerge } : {}),
      ...(row.mergeWhenChecksPass ? { mergeWhenChecksPass: row.mergeWhenChecksPass } : {}),
      ...(walkScene.on ? WALK_BY_ID[id]?.status : {}),
      ...(row.commitFailure?.automatic ? { commitFailure: { ...WALK_COMMIT_REFUSED.commitFailure, automatic: true } } : {}),
    },
  };
}

/** Unreviewed tasks whose review read agrees with their status read about the commit they are on. */
const PLAIN_TASKS = [TASK_OFF_BRANCH, TASK_BLOCKED_STEP, TASK_OUTSIDE_MERGE, TASK_CONFLICT_CHECK, TASK_REVIEW_MOVED_ON, TASK_REVIEW_LOOSE,
  TASK_RUNNING_TESTS, TASK_WAITING_TESTS,
  TASK_AUTO_REVIEWING, TASK_AUTO_CHECKS, TASK_AUTO_PAUSED, TASK_AUTO_STOPPED, TASK_AUTO_HELD, TASK_AUTO_MANUAL_REVIEW, ...STEP_TASKS];

/** The task list as the Bridge sends it: each task with its resolved automation and its pause. */
function listedSessions() {
  const shown = draftScene.on ? [SESSIONS[0], ...draftRows()] : !walkScene.on ? SESSIONS : [SESSIONS[0], ...walkRows().map((row) =>
    // The same refused step with automation on: it is about to be sent back, and is nobody else's to press.
    walkScene.fixingCommit && row.id === "walk-plan-step-commit-refused"
      ? { ...row, autoBase: AUTOMATION_ALL, commitFailure: { ...row.commitFailure, automatic: true }, automationStatus: { state: "sending_commit" } } : row)];
  return shown.map(({ autoBase, autoPaused, ...listed }) => {
    const row = listed.id === TASK_STEP_REVIEWING && stepScene.reviewFinished ? { ...listed, latestReview: stepSummary(finishedStepReview) }
      : listed.id === TASK_STEP_APPROVED && stepScene.conflicted
        ? { ...listed, pr: { number: 244, url: "https://example.com/orchard/pull/244", state: "open", base: "main", conflicted: true } }
        // No check ever ran on this approved pull request, so automation stopped short of the merge.
        : listed.id === TASK_STEP_CHECKS_RUNNING && stepScene.noChecks
          ? {
            ...listed, pr: { ...listed.pr, checks: { state: "none", headSha: REVIEW_RUN.commitSha, failed: [] } }, automation: resolvedAutomation(listed.id, AUTOMATION_ALL),
            automationPaused: {
              reason: `No checks ran on pull request #${listed.pr.number}, so Meridian did not merge it.`, at: ago(2), by: "automation",
              cause: { kind: "no_checks", pr: listed.pr.number, head: REVIEW_RUN.commitSha },
            },
          }
        // The person asked for this pull request to be merged when its checks pass.
        : listed.id === TASK_STEP_CHECKS_RUNNING && stepScene.mergeWaiting
          ? { ...listed, mergeWhenChecksPass: { since: ago(2), head: REVIEW_RUN.commitSha } }
          // The failed check was found failing on the base branch as well: it is not the task's to fix.
          : listed.id === TASK_STEP_CHECKS && stepScene.checksOnBase
            ? { ...listed, pr: { ...listed.pr, checksOnBase: { headSha: REVIEW_RUN.commitSha, base: "main", failed: ["static analysis"] } } }
            // The same, with automation watching the base for the task, for longer than the limit.
            : listed.id === TASK_STEP_CHECKS && stepScene.baseWaiting
              ? {
                ...listed, automationStatus: { state: "waiting_base", detail: "main" },
                pr: { ...listed.pr, checksOnBase: { headSha: REVIEW_RUN.commitSha, base: "main", failed: ["static analysis"], waiting: ago(40), overdue: true } },
              }
              : listed;
    if (row.kind !== "task" || row.draft && !row.draftStart || row.landed) return row;
    const paused = row.id in automationState.paused ? automationState.paused[row.id] : autoPaused;
    const automation = row.automation ?? resolvedAutomation(row.id, autoBase);
    // Approved, with UI files changed: the merge is the person's for as long as the hold is on.
    const held = row.id !== TASK_AUTO_HELD ? {} : { automationStatus: automation.values.holdUiChanges === "on"
      ? { state: "held", setting: "holdUiChanges", detail: `UI files changed, and ${mergeLeftBySetting(automation, "holdUiChanges")}` } : { state: "opening_pr" } };
    return { ...row, ...held, automation, ...(paused ? { automationPaused: paused } : {}) };
  });
}
function automationAnswer(id) {
  const row = listedSessions().find((item) => item.id === id);
  return { ok: true, overrides: automationState.tasks[id] ?? {}, automation: row?.automation, automationPaused: row?.automationPaused ?? null };
}

function reviewAnswer(id, query) {
  const snapshot = reviewSnapshot(id);
  return query.get("transcript") === "lazy" ? lazyTranscriptSnapshot(snapshot) : snapshot;
}

function reviewSnapshot(id) {
  const walk = walkScene.on && !WALK_BY_ID[id]?.base ? WALK_BY_ID[id] : null;
  if (walk) {
    return {
      latest: walk.review ?? null, history: walk.history ?? (walk.review ? [walk.review] : []),
      ...(walk.sendBack ? { sendBack: walk.sendBack } : {}), ...(walk.replied ? { repliedAfterSendBack: true } : {}),
      suggestedModel: MODELS[1].id, authorModel: MODELS[0].id, headSha: WALK_HEAD, uiFilesTouched: false, stale: Boolean(walk.stale),
      suggestedEffort: "standard", suggestedEffortReason: null, suggestedLane: "standard", suggestedLaneReason: null, laneOverride: null, lane: "standard",
    };
  }
  const reviewed = id === TASK_REVIEWED;
  const ui = id === TASK_UI;
  return {
    latest: reviewed ? REVIEW_RUN : id === TASK_STEP_REVIEWING && stepScene.reviewFinished ? finishedStepReview : STEP_RUNS[id] ? STEP_RUNS[id] : id === TASK_CONFLICT_CHECK ? CONFLICT_CHECK_RUN
      : id === TASK_REVIEW_MOVED_ON ? MOVED_ON_RUN : id === TASK_REVIEW_LOOSE ? LOOSE_RUN
      : AUTO_APPROVED_TASKS.includes(id) ? AUTO_APPROVED_RUN
      : id === TASK_AUTO_REVIEWING ? { ...AUTO_APPROVED_RUN, id: "review-notes-1", status: "running", verdict: null, summary: "", finishedAt: null } : null,
    history: reviewed ? [REVIEW_RUN, REVIEW_ROUND_1, REVIEW_ROUND_0] : id === TASK_STEP_REVIEWING && stepScene.reviewFinished ? [finishedStepReview] : STEP_RUNS[id] ? [STEP_RUNS[id]] : id === TASK_CONFLICT_CHECK ? [CONFLICT_CHECK_RUN, CONFLICT_CHECK_ROUND_1]
      : id === TASK_REVIEW_MOVED_ON ? [MOVED_ON_RUN] : id === TASK_REVIEW_LOOSE ? [LOOSE_RUN]
      : AUTO_APPROVED_TASKS.includes(id) ? [AUTO_APPROVED_RUN]
      : id === TASK_AUTO_REVIEWING ? [{ ...AUTO_APPROVED_RUN, id: "review-notes-1", status: "running", verdict: null, summary: "", finishedAt: null }] : [],
    ...(id === TASK_STEP_UNWORKED ? { sendBack: STEP_UNWORKED_STANDING } : {}),
    suggestedModel: MODELS[1].id,
    authorModel: MODELS[0].id,
    headSha: ui ? UI_HEAD : reviewed || PLAIN_TASKS.includes(id) ? REVIEW_RUN.commitSha : null,
    uiFilesTouched: ui,
    stale: id === TASK_REVIEW_MOVED_ON,
    suggestedEffort: "standard",
    suggestedEffortReason: null,
    suggestedLane: ui ? "fast" : "standard",
    suggestedLaneReason: ui ? "A small UI change that touches no core plumbing." : null,
    laneOverride: null,
    lane: ui ? "fast" : "standard",
  };
}

/** The screenshots the fixture task shows as its own visual proof: flat mock-ups, drawn here. */
const PROOF_SHOTS = [
  { name: "01-order-summary-wide.png", caption: "Order summary wide", wide: true },
  { name: "02-order-summary-narrow.png", caption: "Order summary narrow", wide: false },
];

function visualProof(id) {
  if (id !== TASK_UI && !(id === TASK_STEP_CHECKS_RUNNING && stepScene.noChecks)) return { ok: true, capture: null };
  return {
    ok: true,
    capture: {
      commitSha: id === TASK_UI ? UI_HEAD : REVIEW_RUN.commitSha, capturedAt: ago(5), stale: false,
      shots: PROOF_SHOTS.map(({ name, caption }) => ({ name, caption, bytes: 24_000 })),
    },
  };
}

function crc32(buffer) {
  let crc = ~0;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

function pngChunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

/** A small PNG of a page with a summary card, so the proof strip has real images to lay out. */
function mockShot(wide) {
  const width = wide ? 480 : 220;
  const height = 300;
  const rects = wide
    ? [[0, 0, 480, 34, [31, 41, 55]], [24, 58, 250, 16, [203, 213, 225]], [24, 88, 250, 120, [226, 232, 240]], [300, 58, 156, 190, [255, 255, 255]], [314, 74, 100, 10, [148, 163, 184]], [314, 96, 128, 8, [203, 213, 225]], [314, 114, 128, 8, [203, 213, 225]], [314, 132, 128, 8, [203, 213, 225]], [314, 204, 128, 28, [37, 99, 235]]]
    : [[0, 0, 220, 34, [31, 41, 55]], [16, 54, 188, 14, [203, 213, 225]], [16, 80, 188, 90, [226, 232, 240]], [16, 184, 188, 8, [203, 213, 225]], [16, 200, 140, 8, [203, 213, 225]], [0, 250, 220, 50, [255, 255, 255]], [16, 262, 188, 26, [37, 99, 235]]];
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 3 + 1);
    for (let x = 0; x < width; x += 1) {
      let color = [241, 245, 249];
      for (const [rx, ry, rw, rh, fill] of rects) if (x >= rx && x < rx + rw && y >= ry && y < ry + rh) color = fill;
      raw.set(color, row + 1 + x * 3);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header), pngChunk("IDAT", deflateSync(raw)), pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

const REVIEW_SETTINGS = { rankedModels: [MODELS[1].id, MODELS[0].id], excludeAuthorProvider: true, verifyUiByDefault: false, uiVerifyMode: "visible", instructions: "" };
const PROJECT_SETTINGS = {
  reviewLane: "deep",
  reviewInstructions: { mode: "append", text: "Check that cart totals include discounts and tax. Flag changes that could charge a customer twice." },
  task: { cli: "codex", effort: "high" }, projectChat: { cli: "claude", model: MODELS[0].id },
  baseBranch: "main", previewCommand: "pnpm dev --port {port}",
};

/**
 * The CLI update rows the pop-up and Settings are looked at with. `none` is what every other state reads:
 * nothing to update, so the button is not there. `available` has an update for four CLIs: Claude and
 * OpenCode are updated while in use and say the one line about running sessions, Codex needs a free
 * moment and another program is using it, and Grok failed last time. Antigravity is up to date with a
 * terminal tile open. No row is ever blocked. From there the page's own clicks move it on: Update when
 * free makes Codex wait (downloaded, waiting for the program), Update starts Claude, Cancel lets Codex
 * go, and `finishClaudeUpdate` is the swap ending.
 */
const KEEPS_OLD_VERSION = "Running sessions keep the old version until they are started again.";
const cliUpdatesScene = { on: false, claude: "available", codex: "in-use" };
export function setCliUpdatesScene(scene) {
  Object.assign(cliUpdatesScene, { on: scene !== "none", claude: "available", codex: "in-use" });
}
/**
 * What the Settings sections read from the Bridge when a state is about them: several accounts with
 * long names in every state, a GitHub sign-in, the app's own update standing against both channels,
 * and a diagnostics report with something to say in each card. Off, those requests go unanswered, as
 * they do for every other state.
 */
let settingsScene = false;
export function setSettingsScene(on) { settingsScene = on; }
function settingsAnswer(path, url) {
  const build = (sha) => ({ version: "0.4.1", sha, date: "2026-12-24", dirty: false, source: "stamped" });
  const health = (state, detail = null) => ({ state, checkedAt: ago(0), detail });
  const counts = (turns, input, output, cached) => ({ turns, input, output, cached, total: input + output });
  switch (path) {
    case "/github/status": return { body: { installed: true, authenticated: true, username: "orchard-maintainers-bot", host: "github.com" } };
    case "/app-update/status": return { body: {
      channel: "main", currentVersion: "0.4.1", currentSha: "b29590a8", currentTag: null,
      lastStableTag: "v0.4.1", commitsAheadOfStable: 5, latestStableTag: "v0.4.1", behindLatestStable: false,
      mainSha: "32b257d8", commitsBehindMain: 3, commitsAheadOfMain: 0, commitsAwaitingRebuild: 0,
      targetVersion: null, targetRef: "origin/main", targetSha: "32b257d8", releaseUrl: null, releaseNotes: null,
      updateAvailable: true, commitsLostByUpdate: 0, switchBack: { tag: "v0.4.1", commitsRemoved: 5 },
      checking: false, updating: false, checkedAt: ago(4), lastError: null, dirtyWorkingTree: false,
      willRestart: { ui: true, bridge: true, runtime: false }, activeWork: 2, activeChatTurns: 1, activeReviews: 1,
    } };
    case "/diagnostics": return { body: {
      schema: "meridian-diagnostics/v1",
      operations: {
        terminals: [{ id: "term-7f3a91c2", harness: "claude" }, { id: "term-02bd44e0", harness: "codex" }],
        previews: [{ project: PROJECT, session: TASK_UI, port: 51734, pid: 20412 }],
        recentErrors: [
          { at: ago(12), kind: "cli_spawn", message: "Antigravity could not be started: the program was not found on PATH." },
          { at: ago(95), kind: "runtime_check", message: "The Runtime did not answer its health check within 3 seconds." },
        ],
        bridgeSource: { ui: "32b257d8", bridge: "32b257d8" },
      },
      build: { ui: build("32b257d8"), bridge: build("32b257d8"), runtime: build("c0f62083") },
      health: {
        bridgeHttp: health("ok"), runtimeHttp: health("mismatch", "The Runtime was built from an older commit than the Bridge."),
        runtimeWs: health("ok"),
      },
      freshness: { lastActivityRefreshAt: ago(1), state: "ok" },
      lifecycle: { replayResyncCount: 2, lastResyncAt: ago(40), lastError: null },
      unsupported: [{ source: "runtime-build", reason: "Runtime build c0f62083 differs from Bridge build 32b257d8." }],
      generatedAt: ago(0),
    } };
    case "/diagnostics/token-usage": return { body: {
      period: url.searchParams.get("period") ?? "today", since: ago(600), asOf: ago(0), incomplete: false,
      totals: counts(148, 18_420_000, 412_300, 16_900_000),
      byModel: [
        { provider: "claude", model: "claude-opus-5-6[1m]", ...counts(71, 11_900_000, 268_000, 11_100_000) },
        { provider: "codex", model: "gpt-6.1-codex-max-900k", ...counts(52, 5_340_000, 121_000, 4_900_000) },
        { provider: "antigravity", model: "gemini-4-hydrogen-high", ...counts(25, 1_180_000, 23_300, 900_000) },
      ],
      byProject: [
        { project: PROJECT, ...counts(109, 14_100_000, 330_100, 13_000_000) },
        { project: "lighthouse-customer-portal", ...counts(39, 4_320_000, 82_200, 3_900_000) },
      ],
    } };
    case "/diagnostics/task-disk": return { body: {
      taskHome: "D:\\Users\\dev\\AppData\\Roaming\\com.smelterlabs.meridian\\tasks",
      projects: [
        { projectKey: PROJECT, copyCount: 14, bytes: 38_400_000_000 },
        { projectKey: "lighthouse-customer-portal", copyCount: 6, bytes: 9_750_000_000 },
      ],
      totalTaskBytes: 48_150_000_000, totalCopies: 20,
      drive: { path: "D:\\", totalBytes: 512_000_000_000, freeBytes: 41_000_000_000, usedBytes: 471_000_000_000, usedPercent: 92 },
      warning: true, warningThresholdBytes: 51_200_000_000, measuredAt: ago(0), projectsMeasuredAt: ago(3), refreshing: false,
    } };
    case "/accounts": {
      const accounts = [
        ["claude_personal", "claude", "Personal", "ready"],
        ["claude_work_team_seat", "claude", "Work: shared team seat (billing owner)", "exhausted"],
        ["claude_spare", "claude", "Spare", "login_required"],
        ["codex_personal", "codex", "Personal", "ready"],
        ["codex_contract_client", "codex", "Contract client, long-running migrations", "temporary_failure"],
      ];
      return { body: {
        policy: { schemaVersion: 1, revision: 7, enabled: true, policies: [
          { provider: "claude", primary: "claude_personal", automaticFallback: true, fallbackOrder: ["claude_work_team_seat", "claude_spare"] },
          { provider: "codex", primary: "codex_personal", automaticFallback: false, fallbackOrder: ["codex_contract_client"] },
        ] },
        accounts: accounts.map(([id, provider, label, state]) => ({
          id, provider, label, state, checkedAt: ago(2), resetAt: state === "exhausted" ? ago(-180) : null, identityVerified: state === "ready" || state === "exhausted",
        })),
        singleLoginProviders: [
          { provider: "grok", installed: true, authentication: "configured" },
          { provider: "antigravity", installed: true, authentication: "missing" },
          { provider: "opencode", installed: true, authentication: "unknown" },
          { provider: "muse", installed: false, authentication: "unknown" },
        ],
      } };
    }
  }
  return null;
}

/**
 * What a phone state asks the page to find: `projects` ("none" for a new install, "down" for a project
 * list that cannot be read), `deploy` (an update built and waiting), `rich` (a reply with a wide table,
 * a long line of code and a picture), `working` (a reply in progress) and `permission` (a tool asking).
 */
let phoneScene = {};
export function setPhoneScene(scene) { phoneScene = scene; }
const RICH_MESSAGES = () => [
  { id: "rich-1", role: "user", text: "Here is the mock-up. Compare the shipping rates in a table.", images: [{ name: "order-summary-mockup.png", mediaType: "image/png", base64: Buffer.from(mockShot(true)).toString("base64") }] },
  { id: "rich-2", role: "assistant", model: MODELS[0].id, text: [
    "The rates, as the carrier API returns them:", "",
    "| Carrier and service | Zone | Up to 1 kg | Up to 5 kg | Up to 20 kg | Delivery estimate | Tracking |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    "| Tidewater Express Overnight | Domestic | 9.40 | 14.80 | 31.20 | Next working day before noon | Yes, with signature |",
    "| Tidewater Standard | Domestic | 4.10 | 7.90 | 18.60 | 2 to 4 working days | Yes |",
    "| Harbour Freight International Economy | Rest of world | 18.90 | 44.00 | 121.50 | 7 to 21 working days | Partial |", "",
    "The call that reads them is one long line:", "",
    "```ts",
    "const rates = await carrierClient.shipping.rates.list({ origin: warehouse.postcode, destination: order.shippingAddress.postcode, parcels: order.lines.map(toParcel), currency: store.currency });",
    "```", "",
    "See https://carrier.example.com/docs/reference/shipping/rates/list?include=estimates&include=tracking&currency=EUR for every field.",
  ].join("\n") },
];
const PERMISSION = {
  id: "perm-1", title: "Claude wants to run a command",
  details: [
    { label: "Command", text: "pnpm --filter @orchard/checkout exec vitest run src/checkout/OrderSummary.test.tsx --reporter=verbose --coverage" },
    { label: "Folder", text: "D:\\Users\\dev\\AppData\\Roaming\\com.smelterlabs.meridian\\tasks\\orchard\\checkout-order-summary-panel-4f2a" },
  ],
  options: [
    { id: "allow", label: "Allow once", kind: "allow_once" }, { id: "always", label: "Always allow this command", kind: "allow_always" },
    { id: "reject", label: "Deny", kind: "reject_once" },
  ],
};

/** The models a CLI started to offer that nobody has marked seen. None, unless a state asks for some. */
const newModelsScene = { models: [] };
export function setNewModelsScene(count) {
  newModelsScene.models = [
    { provider: "claude", id: "claude-sonnet-5-8", label: "Claude Sonnet 5.8" },
    { provider: "codex", id: "gpt-6.3-nova", label: "GPT-6.3 Nova" },
  ].slice(0, count);
}
export function finishClaudeUpdate() {
  cliUpdatesScene.claude = "updated";
}
function cliUpdates() {
  const scene = cliUpdatesScene;
  const row = (id, name, version, patch = {}) => ({
    id, name, version, previousVersion: null, latestVersion: version, updateAvailable: false,
    installation: `D:\\Users\\dev\\AppData\\Roaming\\npm\\${id}`, state: "current", detail: "Up to date",
    canUpdate: false, activeSessions: 0, ...patch,
  });
  const available = (latestVersion, patch = {}) =>
    ({ latestVersion, updateAvailable: true, state: "ready", detail: "Ready to update", canUpdate: true, ...patch });
  if (!scene.on) {
    return {
      schema: "meridian-cli-updates/v1", checkedAt: ago(1), running: false, jobId: null, startedAt: null, finishedAt: null, error: null,
      rows: [row("claude", "Claude", "3.4.1"), row("codex", "Codex", "0.61.0"), row("opencode", "OpenCode", "2.8.0"),
        row("grok", "Grok", "1.9.2"), row("antigravity", "Antigravity", "1.4.0"), row("muse", "Muse", "0.9.0-R2")],
    };
  }
  const swapped = { whileInUse: true, detail: KEEPS_OLD_VERSION };
  // Two terminal tiles are open on Claude and a reply is running: neither is said, because neither matters.
  const claude = scene.claude === "available" ? available("3.4.3", { ...swapped, activeSessions: 2 })
    : scene.claude === "running" ? available("3.4.3", { ...swapped, state: "running", detail: "Downloading 3.4.3...", canUpdate: false, activeSessions: 2 })
      : {
          previousVersion: "3.4.1", latestVersion: "3.4.3", updateAvailable: false, state: "updated", canUpdate: false, whileInUse: true,
          detail: "Updated from 3.4.1 to 3.4.3. Running sessions keep 3.4.1 until they are started again.", activeSessions: 2,
        };
  const using = { kind: "outside", program: "Code.exe", pid: 18244 };
  const codex = scene.codex === "in-use"
    ? available("0.62.0", { whenFree: true, detail: "In use by Code.exe. The update waits for a free moment.", blocker: using })
    : available("0.62.0", {
        state: "waiting", canUpdate: false, blocker: using,
        detail: "Version 0.62.0 is downloaded and checked. Waiting for Code.exe to stop using Codex.",
      });
  const running = scene.claude === "running";
  return {
    schema: "meridian-cli-updates/v1", checkedAt: ago(1), running, jobId: running ? "review-ui" : null,
    startedAt: running ? ago(0) : null, finishedAt: null, error: null,
    rows: [
      row("claude", "Claude", scene.claude === "updated" ? "3.4.3" : "3.4.1", claude),
      row("codex", "Codex", "0.61.0", codex),
      row("opencode", "OpenCode", "2.8.0", available("2.9.0", swapped)),
      row("grok", "Grok", "1.9.2", available("1.9.4", {
        state: "failed", detail: "The update ended with an error (exit code 1). Nothing else was changed.",
      })),
      // Up to date, with a terminal tile open on it: nothing to install, so nothing is said about the tile.
      row("antigravity", "Antigravity", "1.4.0", { activeSessions: 1 }),
      row("muse", "Muse", "0.9.0-R2"),
    ],
  };
}

const ndjson = (events) => ({ body: events.map((event) => JSON.stringify(event)).join("\n") + "\n", contentType: "application/x-ndjson" });

/** The Bridge's answer to one request, or null when the fixtures have none. */
/** Every write the page asked for since the last reset, as `path` and the body sent: what a tap really did. */
const posted = [];
/** The review of the "Barcode scanner" task: running until a state says it has finished. */
const stepScene = { reviewFinished: false, conflicted: false, mergeWaiting: false, checksOnBase: false, baseWaiting: false, noChecks: false };
/**
 * What `GET /usage` answers. Nothing, unless a state is about the quota strip: then the reading of
 * that state, as the Bridge would send it (the last reading at once, dated when it was taken).
 */
const usageScene = { roster: null };
export function setUsageScene(name) {
  // The strip counts resets down from the clock of the browser it is drawn in, so these times are real ones.
  const now = Date.now();
  const at = (minutesAgo) => new Date(now - minutesAgo * 60_000).toISOString();
  const window = (pct, hours) => ({ pct, resetAt: new Date(now + hours * 3600_000).toISOString() });
  const meter = (accountId, provider, label, weeklyPct, extra) => ({
    accountId, provider, label, status: "ok", weekly: window(weeklyPct, 150), fiveHour: window(8, 3), credits: null,
    note: null, source: "fetched", capped: null, unknownWindows: [], ...extra,
  });
  const accounts = (extra) => [
    meter("claude_personal", "claude", "Personal", 41, extra),
    meter("claude_work", "claude", "Work", 92, extra),
    meter("codex_personal", "codex", "Personal", 17, extra),
  ];
  if (name === "old") {
    // Read twelve minutes ago and answered now: a Bridge just started, with the new reading still on its way.
    usageScene.roster = { at: at(0), refreshedAt: at(12), accounts: accounts({ readAt: at(12) }), profiles: [] };
  } else if (name === "stale") {
    // No network since a restart: the reading is of this minute, and every figure in it is two days old.
    usageScene.roster = { at: at(0), refreshedAt: at(0), profiles: [],
      accounts: accounts({ status: "stale", note: "fetch failed", readAt: at(2 * 24 * 60) }) };
  } else {
    usageScene.roster = null;
  }
}

export function resetStepScene() {
  posted.length = 0;
  usageScene.roster = null;
  stepScene.reviewFinished = false;
  stepScene.conflicted = false;
  stepScene.mergeWaiting = false;
  stepScene.checksOnBase = false;
  walkScene.on = false;
  walkScene.refuseSend = "";
  walkScene.fixingCommit = false;
  walkScene.turns = false;
  Object.assign(draftScene, { on: false, holds: {} });
  stepScene.baseWaiting = false;
  stepScene.noChecks = false;
  moreProjectsScene.on = false;
  moreProjectsScene.waiting = false;
}
const finishedStepReview = { ...STEP_REVIEWING_RUN, status: "completed", verdict: "approve", summary: "A scan finds the product, and an unknown code offers to create it.", finishedAt: ago(0) };

export function answerRequest(method, url, postData) {
  const path = url.pathname.replace(/^\/chat(?=\/)/, "");
  if (method === "POST") posted.push({ path, body: postData ?? "" });
  const query = url.searchParams;
  const id = query.get("session") ?? "main";
  const known = query.get("project") === PROJECT;

  if (method === "POST" && path === "/models/local/plan") {
    return { body: {
      token: "review-ui", endpointId: "default:11434", endpointName: "Ollama", model: "heron:latest", action: "swap",
      loaded: ["sparrow:7b"], unload: ["sparrow:7b"], load: "heron:latest", activeTurns: [], needsAllowActiveTurns: false,
      blocked: null, message: "Ollama will unload sparrow:7b, then load heron:latest.",
    } };
  }
  if (method === "POST" && path === "/models/local/apply") {
    return { body: { endpointId: "default:11434", model: "heron:latest", action: "swap", loaded: ["heron:latest"] } };
  }
  // This page is taken to be on another device, which may not change the servers.
  if (method === "PUT" && path === "/models/local/endpoints") {
    return { status: 403, body: {
      error: "Model servers can be added, changed or removed only from a browser on the computer Meridian runs on.", code: "endpoints_local_only",
    } };
  }
  const sent = () => { try { return JSON.parse(postData ?? "{}"); } catch { return {}; } };
  // Saved for the page that sent it, as the Bridge answers; the accounts read again are the scene's own.
  if (method === "PUT" && path === "/accounts/policy") {
    const { policy } = sent();
    return { body: { ok: true, applies: "next_turn", policy: { ...policy, revision: policy.revision + 1 } } };
  }
  if (method === "PUT" && path === "/review/settings") {
    automationState.global = { ...automationState.global, ...sent().automation };
    return { body: { ...REVIEW_SETTINGS, automation: automationState.global } };
  }
  if (method === "PATCH" && path === "/projects/settings") {
    const patch = sent();
    if ("automation" in patch) automationState.project = patch.automation === null ? {} : patched(automationState.project, patch.automation);
    return { body: { ...PROJECT_SETTINGS, ...(Object.keys(automationState.project).length ? { automation: automationState.project } : {}) } };
  }
  if (method === "POST" && path === "/project-chat/checks/diff") return { body: { ok: true, diff: CHECKS_CHANGED_DIFF } };
  if (method === "POST" && path === "/project-chat/automation") {
    const { session: task, automation } = sent();
    automationState.tasks[task] = patched(automationState.tasks[task] ?? {}, automation);
    return { body: automationAnswer(task) };
  }
  if (method === "POST" && path === "/project-chat/session/draft" && typeof sent().hold === "boolean") {
    draftScene.holds[sent().session] = sent().hold;
    return { body: { ok: true, session: listedSessions().find((row) => row.id === sent().session) } };
  }
  if (method === "POST" && path === "/models/new/seen") {
    const marked = new Set((sent().models ?? []).map((model) => model.provider + ":" + model.id));
    newModelsScene.models = newModelsScene.models.filter((model) => !marked.has(model.provider + ":" + model.id));
    return { body: { models: newModelsScene.models } };
  }
  if (method === "POST" && path === "/project-chat/automation/pause") {
    const { session: task, paused } = sent();
    automationState.paused[task] = paused ? { reason: "Paused by you.", at: ago(0) } : null;
    return { body: automationAnswer(task) };
  }
  if (method === "POST" && path.startsWith("/cli-updates/")) {
    const ids = sent().ids ?? [];
    if (path === "/cli-updates/run" && ids.includes("codex")) cliUpdatesScene.codex = "waiting";
    if (path === "/cli-updates/run" && ids.includes("claude")) cliUpdatesScene.claude = "running";
    if (path === "/cli-updates/cancel") cliUpdatesScene.codex = "in-use";
    return { body: cliUpdates() };
  }
  // A merge asked for while the checks run is remembered, as the Bridge remembers it, and can be cancelled.
  if (method === "POST" && path === "/project-chat/pr" && (postData ?? "").includes(TASK_STEP_CHECKS_RUNNING)
    && (postData ?? "").includes("\"merge\":true") && !(postData ?? "").includes("\"overChecks\":true")) {
    stepScene.mergeWaiting = true;
    return { body: { ok: true, waitingForChecks: true, message: "Waiting for checks: they are still running on pull request #242. Meridian merges it when they pass; nothing is needed from you." } };
  }
  if (method === "POST" && path === "/project-chat/pr/merge/cancel") {
    stepScene.mergeWaiting = false;
    return { body: { ok: true, cancelled: true } };
  }
  if (method === "POST" && path === "/project-chat/send" && walkScene.refuseSend) return { status: 409, body: { error: walkScene.refuseSend } };
  // A check for updates answers with the status; where no state is about updates, neither has an answer.
  if (method === "POST" && path === "/app-update/check") return settingsScene ? settingsAnswer("/app-update/status", url) : null;
  if (method === "POST" && path === "/ws-ticket") return { body: { ticket: "review-ui", expiresInMs: 30_000 } };
  if (method === "POST") {
    // Nothing else is changed by a capture run: every other write is accepted and forgotten.
    return { body: { ok: true } };
  }
  if (settingsScene) {
    const answer = settingsAnswer(path, url);
    if (answer) return answer;
  }
  switch (path) {
    case "/sessions": return { body: { sessions: [
      { id: "this", label: "Chrome on Windows (this computer)", createdAt: ago(60 * 24 * 40), lastSeenAt: ago(0), current: true },
      { id: "phone", label: "Safari on iPhone (remote)", createdAt: ago(60 * 24 * 12), lastSeenAt: ago(125), current: false },
      { id: "tablet", label: "Firefox on Android (remote)", createdAt: ago(60 * 24 * 90), lastSeenAt: ago(60 * 24 * 3), current: false },
    ] } };
    case "/health": return { body: { service: "meridian-bridge", version: "0.0.0", ready: true, chatTurns: 0, ui: { served: true } } };
    case "/projects":
      if (phoneScene.projects === "down") return { status: 503, body: { error: "The project registry could not be read." } };
      return { body: phoneScene.projects === "none" ? [] : moreProjectsScene.on ? [...PROJECTS, ...MORE_PROJECTS] : PROJECTS };
    case "/test-capacity": return { body: { limit: 3, running: 0, waiting: 0 } };
    case "/tools/settings": return { body: {
      approvals: { claude: "ask", codex: "auto", antigravity: "ask", grok: "ask", opencode: "ask", muse: "ask" },
      passApiKeys: false,
    } };
    case "/clock/settings": return { body: { zones: ["UTC"] } };
    case "/notifications": return { body: { publicKey: "", devices: [] } };
    case "/projects/starter-docs": return { body: { existingFolders: false, files: ["AGENTS.md", ".gitignore"], custom: false } };
    case "/projects/folder": return { body: { folder: "D:\\Users\\dev\\Projects", defaultFolder: "D:\\Users\\dev\\Projects", saved: false } };
    case "/projects/settings": return { body: known
      ? { ...PROJECT_SETTINGS, ...(Object.keys(automationState.project).length ? { automation: automationState.project } : {}) } : {} };
    case "/models/local": return { body: LOCAL_MODELS };
    case "/models/local/operations": return { body: { operations: [], turns: [], settings: LOCAL_SETTINGS } };
    case "/models/local/settings": return { body: LOCAL_SETTINGS };
    case "/models/local/commands": return { body: LOCAL_COMMANDS };
    case "/models/new": return { body: { models: newModelsScene.models } };
    case "/usage": return usageScene.roster ? { body: usageScene.roster } : null;
    case "/models/inventory": {
      const ids = ["claude", "codex", "grok", "antigravity", "opencode", "muse"];
      const entries = ids.map(id => {
        const model = MODELS.find(m => m.id.startsWith(id + ":"));
        return [id, model ? [{ ...model, id: model.id.split(":")[1], efforts: ["medium", "high"] }] : []];
      });
      return { body: {
        schema: "meridian-model-fleet/v1", refreshedAt: null, lastChanges: [],
        harnesses: Object.fromEntries(entries.map(([id, models]) => [id, { models, source: "static", error: null }])),
        defaults: Object.fromEntries(entries.map(([id, models]) => [id, { model: models[0]?.id ?? "default", effort: "high" }])),
      } };
    }
    case "/accounts": {
      const policies = ["claude", "codex"].map(provider => ({
        provider, primary: provider + "_personal",
        ...(accountsState.refused && provider === "claude"
          ? { automaticFallback: true, fallbackOrder: ["claude_work"] } : { automaticFallback: false, fallbackOrder: [] }),
      }));
      const accounts = policies.map(({ provider, primary }) => ({
        id: primary, provider, label: "Personal", state: "ready", checkedAt: null, resetAt: null, identityVerified: true,
      }));
      if (accountsState.refused) {
        // The primary's payment was refused on a real request; work has moved to the fallback.
        Object.assign(accounts[0], { state: "payment_required", checkedAt: "2026-12-07T09:00:00.000Z" });
      }
      if (accountsState.refused || accountsState.second) {
        accounts.push({ id: "claude_work", provider: "claude", label: "Work", state: "ready", checkedAt: "2026-12-07T09:00:00.000Z", resetAt: null, identityVerified: true });
      }
      return { body: {
        policy: { schemaVersion: 1, revision: 1, enabled: true, policies },
        accounts,
        ...(accountsState.refused ? { launchAccounts: { claude: "claude_work", codex: "codex_personal" } } : {}),
      } };
    }
    case "/pty/list_sessions": return { body: [] };
    case "/cli-updates": return { body: cliUpdates() };
    case "/deploy/status": return phoneScene.deploy
      ? { body: { ok: true, building: { ui: false, bridge: false, runtime: false }, pending: { ui: 3, bridge: 2, runtime: 1 }, chatTurns: 2, restartBlockers: { projectChats: 1, reviews: 1, shipping: 0, tasks: 0 } } }
      : { body: { ok: true, pending: [], bridge: null, ui: null, runtime: null } };
    case "/review/settings": return { body: { ...REVIEW_SETTINGS, automation: automationState.global } };
    case "/project-chat/sessions": return { body: { ok: true, sessions: known ? listedSessions() : moreProjectsScene.on ? [moreProjectsChat(query.get("project"))] : [] } };
    case "/project-chat/status": return { body: { ok: true, ...taskStatus(known ? id : "") } };
    // As the Bridge answers: the short form when it is asked for, and one run's transcript on its own route.
    case "/project-chat/review": return { body: reviewAnswer(known ? id : "", query) };
    case "/project-chat/review/stream": return ndjson([{ type: "snapshot", snapshot: reviewAnswer(known ? id : "", query) }]);
    case "/project-chat/review/transcript": {
      const run = reviewSnapshot(known ? id : "").history.find((entry) => entry.id === query.get("review"));
      return run ? { body: { reviewId: run.id, messages: run.messages } } : null;
    }
    case "/project-chat/preview/status": return { body: { ok: true, state: "stopped", url: null, port: null, command: null, commandSource: null, startedAt: null, detail: null, log: "" } };
    case "/project-chat/visual-proof": return { body: visualProof(known ? id : "") };
    case "/project-chat/visual-proof/image": {
      const shot = PROOF_SHOTS.find((entry) => entry.name === query.get("name"));
      return shot ? { body: mockShot(shot.wide), contentType: "image/png" } : null;
    }
    case "/project-chat/stream": return ndjson([{
      type: "snapshot", messages: [...((known && TRANSCRIPTS[id]) || []), ...(known && id === TASK_UI && phoneScene.rich ? RICH_MESSAGES() : [])], models: MODELS,
      model: MODELS[0].id, turnId: known && id === TASK_UI && (phoneScene.working || phoneScene.permission) ? "turn-phone" : null, interrupting: false,
      permission: known && id === TASK_UI && phoneScene.permission ? PERMISSION : null,
      // Project Chat was started over once: the conversation before that is listed above the current one.
      ...(known && id === "main" ? { earlier: [EARLIER_SESSION] } : {}),
      context: (known && CONTEXT[id]) || null,
    }]);
    case "/project-chat/earlier":
      return known && id === "main" && query.get("id") === EARLIER_SESSION.id ? { body: { ok: true, messages: EARLIER_MESSAGES } } : null;
    default: return null;
  }
}

/** Saved choices the cockpit starts from: the fixture task selected with its Details open. */
export const FIXTURE_STORAGE = {
  "meridian.theme": "celestial",
  "meridian.selectedTask": JSON.stringify({ projectKey: PROJECT, sessionId: TASK_UI }),
  "meridian.taskDetailsOpen": "1",
  "meridian.projectChat.detailsWidth": "480",
};

/**
 * A fixture answer is a whole body, so a chat stream ends as soon as it is read and the page shows the chat
 * as reconnecting, with everything that needs a live chat disabled. For a state that needs one, the chat
 * streams opened after this call are held open once their fixture lines have been read, as the Bridge's are.
 * A message the page then sends comes back on the open stream with the turn it starts, as it does from the Bridge.
 */
async function holdChatStreamsOpen(page, { running = false } = {}) {
  await page.evaluate(`(() => {
    const real = window.fetch;
    // With "running", each held stream ends on a reply that has started and not finished.
    let more = ${running ? `[JSON.stringify({ type: "turn", turnId: "fixture-turn", state: "running" }) + "\\n"]` : "[]"};
    let open = null;
    window.fetch = async (input, init) => {
      const response = await real(input, init);
      const url = String(typeof input === "string" || input instanceof URL ? input : input.url);
      if (url.endsWith("/project-chat/send") && response.ok) for (const event of [
        { type: "message", mode: "replace", message: { id: "sent-" + Date.now(), role: "user", text: JSON.parse(init.body).text } },
        { type: "turn", turnId: "sent-turn", state: "running" },
      ]) open?.enqueue(new TextEncoder().encode(JSON.stringify(event) + "\\n"));
      if (!url.includes("/project-chat/stream") || !response.body) return response;
      const reader = response.body.getReader();
      const after = [...more];
      const held = new ReadableStream({
        async pull(controller) {
          const { done, value } = await reader.read();
          if (!done) return controller.enqueue(value);
          if (after.length) return controller.enqueue(new TextEncoder().encode(after.shift()));
          open = controller;
          return new Promise(() => {});
        },
      });
      return new Response(held, { status: response.status, headers: response.headers });
    };
  })()`);
}

/**
 * A Project Chat that is nearly full, measured: the header button's words, the one amber line above the
 * message box, and Clear chat in the ring's pinned detail. Returns what is wrong, or nothing.
 */
const checkFullChat = ({ phone }) => `(() => {
  const box = (el) => el.getBoundingClientRect();
  const button = document.querySelector(".project-chat-clear-btn");
  const label = button.querySelector(".project-chat-clear-btn-label");
  const words = ${phone} ? "Clear" : "Clear chat";
  const read = getComputedStyle(button.querySelector(".project-chat-new-btn-rest")).display === "none" ? "Clear" : label.textContent;
  if (read !== words) return 'the header button reads "' + read + '", not "' + words + '"';
  if (button.querySelector("svg path").getAttribute("d").startsWith("M8 3.25")) return "the header button still shows a plus";
  if (${phone} && (box(button).height < 44 || box(button).width < 44)) return "the header button is " + Math.round(box(button).width) + " by " + Math.round(box(button).height) + ", too small for a finger";
  const header = box(document.querySelector(".project-chat-header"));
  if (box(button).right > header.right + 1 || box(button).left < header.left) return "the header button leaves the header";
  const line = document.querySelector("[data-testid='clear-chat-nudge']");
  const text = line.querySelector("span").textContent;
  if (text !== "This chat is 83% full. Clear it to start fresh; the conversation is kept.") return 'the line reads "' + text + '"';
  const composer = box(document.querySelector(".project-chat-bottom .project-chat-composer-card"));
  if (box(line).bottom > composer.top + 1) return "the line is not above the message box";
  if (box(line).left < 0 || box(line).right > innerWidth) return "the line is wider than the screen";
  if (box(line).height > (${phone} ? 72 : 44)) return "the line is " + Math.round(box(line).height) + "px tall: more than a line";
  if (document.querySelectorAll(".project-chat-bottom > .project-chat-status").length !== 1) return "more than one bar stands above the message box";
  for (const el of line.querySelectorAll("button")) {
    if (box(el).right > box(line).right + 1) return "a button of the line is cut off";
    if (${phone} && box(el).height < 40) return "a button of the line is too small for a finger";
  }
  const panel = document.querySelector(".context-ring-panel");
  const clear = panel.querySelector(".context-ring-clear");
  if (clear.textContent.trim() !== "Clear chat") return 'the detail offers "' + clear.textContent + '"';
  const head = box(panel.querySelector("[data-testid='context-ring-headline']"));
  if (box(clear).top > head.bottom || box(clear).bottom < head.top) return "Clear chat is not beside the share in use";
  if (box(clear).right > box(panel).right || box(panel).right > innerWidth || box(panel).left < 0 || box(panel).top < 0) return "the detail or its button is cut off";
  if (${phone} && box(clear).height < 40) return "Clear chat in the detail is too small for a finger";
  if (!panel.textContent.includes("83% used")) return "the detail does not give the share";
  if (panel.querySelector("[data-testid='context-ring-task-note']")) return "a Project Chat's detail has the line meant for a task";
  return "";
})()`;

/** Selects a task row by its title, the way a person would. */
/** The size the phone states are captured at. They run in the desktop sweep and the phone sweep, not on a tablet. */
const PHONE = { width: 384, height: 832, phone: true };

/** A press as the device makes it: a finger's tap on a touch screen, a click otherwise. */
const press = (page, selector) => (page.touch ? page.tap(selector) : page.click(selector));

/** Presses the button with this accessible name or text, wherever it is in the updates sheet. */
async function pressNamed(page, name) {
  const found = await page.evaluate(`(() => {
    document.querySelector("[data-review-press]")?.removeAttribute("data-review-press");
    const button = [...document.querySelectorAll(".project-chat-updates-popover button")]
      .find((el) => !el.disabled && (el.getAttribute("aria-label") === ${JSON.stringify(name)} || el.textContent.trim() === ${JSON.stringify(name)}));
    button?.setAttribute("data-review-press", "");
    return Boolean(button);
  })()`);
  if (!found) throw new Error(`The updates sheet has no "${name}" to press.`);
  await press(page, "[data-review-press]");
}

async function sheetSays(page, words) {
  for (let i = 0; i < 80; i++) {
    if ((await page.evaluate(`document.querySelector(".project-chat-updates-popover")?.textContent ?? ""`)).includes(words)) return;
    await new Promise((done) => setTimeout(done, 50));
  }
  throw new Error(`The updates sheet does not say "${words}": ${await page.evaluate(`document.querySelector(".project-chat-updates-popover")?.textContent ?? "(closed)"`)}`);
}

async function gone(page, selector, message) {
  for (let i = 0; i < 40; i++) {
    if (!(await page.evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`))) return;
    await new Promise((done) => setTimeout(done, 50));
  }
  throw new Error(message);
}

/** The updates list on a phone is a sheet: on top of everything, as wide as the screen, on the bar, finger-sized. */
async function phoneUpdatesSheet(page) {
  await page.settle();
  const fault = await page.evaluate(`(() => {
    const sheet = document.querySelector(".project-chat-updates-popover");
    if (!sheet) return "it is not open";
    const box = sheet.getBoundingClientRect();
    const bar = (document.querySelector(".phone-pane-bar").getClientRects().length ? (document.querySelector(".phone-pane-bar").getClientRects().length ? document.querySelector(".phone-pane-bar").getBoundingClientRect() : { top: innerHeight, bottom: innerHeight, height: 0 }) : { top: innerHeight, bottom: innerHeight, height: 0 });
    if (Math.abs(box.left) > 1 || Math.abs(box.right - innerWidth) > 1) return "it spans " + Math.round(box.left) + " to " + Math.round(box.right);
    if (Math.abs(box.bottom - bar.top) > 1) return "its bottom is at " + Math.round(box.bottom) + ", the bar's top at " + Math.round(bar.top);
    if (box.top < 40 || box.height < 120) return "it is " + Math.round(box.height) + "px tall from " + Math.round(box.top);
    for (const y of [box.top + 14, box.top + box.height / 2, box.bottom - 14]) {
      const top = document.elementFromPoint(innerWidth / 2, y);
      if (!top || !sheet.contains(top)) return "it is covered at " + Math.round(y) + " by " + (top ? top.tagName.toLowerCase() + "." + top.className : "nothing");
    }
    const body = sheet.querySelector(".project-chat-updates-body");
    if (getComputedStyle(body).overflowY !== "auto") return "its list does not scroll";
    const small = [...sheet.querySelectorAll("button"), document.querySelector(".project-chat-updates-btn")].filter((el) => {
      const size = el.getBoundingClientRect();
      return size.width < 44 || size.height < 44;
    }).map((el) => el.getAttribute("aria-label") || el.textContent.trim());
    if (small.length) return "these are smaller than 44px: " + small.join(", ");
    if (document.documentElement.scrollWidth > innerWidth + 1) return "the page scrolls sideways";
    return "";
  })()`);
  if (fault) throw new Error(`The updates sheet on a phone: ${fault}.`);
}

/** Opens the updates sheet from the task list of a phone, on four CLI updates and two new models. */
async function openPhoneUpdates(page) {
  setCliUpdatesScene("available");
  setNewModelsScene(2);
  await phoneTab(page, "Tasks");
  await page.waitFor(".project-chat-session");
  await page.evaluate(`document.dispatchEvent(new Event("visibilitychange"))`);
  await page.waitFor(".project-chat-updates-btn .project-chat-updates-dot");
  await page.settle();
  const button = await page.evaluate(`(() => {
    const el = document.querySelector(".project-chat-updates-btn");
    const box = el.getBoundingClientRect();
    const bar = (document.querySelector(".phone-pane-bar").getClientRects().length ? (document.querySelector(".phone-pane-bar").getClientRects().length ? document.querySelector(".phone-pane-bar").getBoundingClientRect() : { top: innerHeight, bottom: innerHeight, height: 0 }) : { top: innerHeight, bottom: innerHeight, height: 0 });
    return { reach: box.top >= 0 && box.bottom <= bar.top + 1, badge: el.querySelector(".project-chat-updates-badge")?.textContent ?? "", label: el.getAttribute("aria-label") };
  })()`);
  // On a screen with little height the foot of the list scrolls with the list, by design.
  if (!button.reach && (await page.evaluate(`innerHeight`)) > 520) throw new Error("The updates button is not on screen until the task list is scrolled to its end.");
  if (button.badge !== "4" || button.label !== "4 updates available, 2 new models") {
    throw new Error(`The updates button reads ${button.badge} ("${button.label}") with 4 CLI updates and 2 new models.`);
  }
  await press(page, ".project-chat-updates-btn");
  await page.waitFor(".project-chat-updates-popover .project-chat-updates-item");
  await phoneUpdatesSheet(page);
}

/**
 * What is wrong with the Settings page a phone is showing, as a list of sentences (none: nothing). The
 * page fills the screen, nothing in it is wider than the screen or cut off at its side, no two controls
 * share a spot, and every control is at least 44px under the finger. A switch, tick box or radio is
 * measured by the label that is pressed for it.
 */
const PHONE_SETTINGS_FAULTS = `(() => {
  const faults = [];
  const win = document.querySelector(".settings-window");
  if (!win) return ["Settings is not open"];
  const box = win.getBoundingClientRect();
  if (Math.abs(box.left) > 1 || Math.abs(box.top) > 1 || Math.abs(box.right - innerWidth) > 1 || Math.abs(box.bottom - innerHeight) > 1) {
    faults.push("the page is at " + [box.left, box.top, box.right, box.bottom].map(Math.round).join(",") + ", not the whole screen");
  }
  const bar = win.querySelector(".settings-phone-bar");
  const close = win.querySelector(".settings-close");
  if (!bar || !close || !bar.contains(close) || Math.abs(bar.getBoundingClientRect().top) > 1) faults.push("Close is not in a bar at the top");
  // Only the section scrolls. Anything else that has moved has taken the bar off the screen with it.
  for (const el of [win, win.parentElement, win.querySelector(".settings-content"), document.scrollingElement]) {
    if (el && (el.scrollTop > 0 || el.scrollHeight > el.clientHeight + 1)) faults.push((el.className || el.tagName) + " can scroll: " + el.scrollTop + " of " + (el.scrollHeight - el.clientHeight));
  }
  if (document.documentElement.scrollWidth > innerWidth + 1) faults.push("the page scrolls sideways");
  const name = (el) => (el.getAttribute("aria-label") || el.getAttribute("title") || el.textContent || el.getAttribute("placeholder") || el.className || el.tagName).trim().replace(/\\s+/g, " ").slice(0, 40) + " <" + el.tagName.toLowerCase() + ">";
  const shown = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && Number(s.opacity) > 0.05; };
  for (const el of win.querySelectorAll("*")) {
    if (!shown(el)) continue;
    const r = el.getBoundingClientRect();
    // Something that reaches past the side of the screen, unless a scroller of its own holds it.
    if (r.right > innerWidth + 1 || r.left < -1) {
      let held = false;
      for (let up = el.parentElement; up && up !== win; up = up.parentElement) {
        const o = getComputedStyle(up).overflowX;
        if ((o === "auto" || o === "scroll") && up.getBoundingClientRect().right <= innerWidth + 1) { held = true; break; }
      }
      if (!held && !el.closest("svg")) faults.push("off the side: " + name(el));
    }
    // One line of text that is cut off with nothing to show the rest.
    const style = getComputedStyle(el);
    if (el.children.length === 0 && r.width > 2 && el.scrollWidth > el.clientWidth + 1 && style.overflowX === "hidden" && style.textOverflow !== "ellipsis" && el.textContent.trim()) {
      faults.push("text cut off: " + name(el));
    }
    // A column squeezed to about a word wide.
    if (el.children.length === 0 && el.textContent.trim().length > 30 && r.width < 90 && r.height > 60 && !el.closest("svg")) faults.push("crushed to " + Math.round(r.width) + "px: " + name(el));
  }
  // A control that has scrolled out of its pane is not on screen: it is measured when it scrolls in.
  const pane = win.querySelector(".settings-section, .settings-phone-list")?.getBoundingClientRect();
  const onScreen = (el) => {
    if (!pane || !el.closest(".settings-section, .settings-phone-list")) return true;
    const r = el.getBoundingClientRect();
    return r.top + r.height / 2 >= pane.top && r.top + r.height / 2 <= pane.bottom;
  };
  const controls = [...win.querySelectorAll("button, select, input, textarea, a[href], [role='button'], [role='switch'], [role='radio'], summary")].filter(shown).filter(onScreen);
  for (const el of controls) {
    if (el.disabled && el.tagName === "INPUT") continue;
    const kind = el.getAttribute("type");
    const pressed = (kind === "checkbox" || kind === "radio") ? (el.closest("label") || el) : el;
    const r = pressed.getBoundingClientRect();
    if (r.height < 43.5 || r.width < 43.5) faults.push("too small (" + Math.round(r.width) + "x" + Math.round(r.height) + "): " + name(el));
  }
  for (let i = 0; i < controls.length; i++) for (let j = i + 1; j < controls.length; j++) {
    const a = controls[i], b = controls[j];
    if (a.contains(b) || b.contains(a) || a.closest("label")?.contains(b) || b.closest("label")?.contains(a)) continue;
    // What shows of each: a control partly scrolled under the bar is only as tall as its pane lets it be.
    const seen = (el) => {
      const r = el.getBoundingClientRect();
      const within = pane && el.closest(".settings-section, .settings-phone-list");
      return { left: r.left, right: r.right, top: within ? Math.max(r.top, pane.top) : r.top, bottom: within ? Math.min(r.bottom, pane.bottom) : r.bottom };
    };
    const x = seen(a), y = seen(b);
    if (Math.min(x.right, y.right) - Math.max(x.left, y.left) > 2 && Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top) > 2) faults.push("overlap: " + name(a) + " and " + name(b));
  }
  return [...new Set(faults)];
})()`;

const UPDATE_BUTTON = ".meridian-app-update-pill";

/** What is wrong with the title bar while an update is on offer, or "": its items in order, whole, apart and on screen. */
const UPDATE_BAR_FAULT = `(() => {
  const bar = document.querySelector(".meridian-titlebar").getBoundingClientRect();
  const items = [...document.querySelectorAll(".meridian-titlebar-clock, .meridian-titlebar > button")]
    .map((el) => ({ name: el.textContent.trim(), box: el.getBoundingClientRect(), cut: el.scrollWidth > el.clientWidth + 1 }))
    .filter((item) => item.box.width);
  if (!items.some((item) => item.name === "Update available")) return "the button does not say Update available";
  for (const [index, { name, box, cut }] of items.entries()) {
    if (cut) return "'" + name + "' is cut short";
    if (box.left < bar.left || box.right > innerWidth + 0.5 || box.top < bar.top || box.bottom > bar.bottom + 0.5) return "'" + name + "' does not fit the bar at " + innerWidth + "px";
    if (index && box.left < items[index - 1].box.right) return "'" + name + "' overlaps '" + items[index - 1].name + "' at " + innerWidth + "px";
  }
  return "";
})()`;

/** The update button's text on its fill as painted (WCAG ratio), its fill, and its outline and animation. */
const UPDATE_BUTTON_LOOK = `(() => {
  const style = getComputedStyle(document.querySelector("${UPDATE_BUTTON}"));
  const canvas = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d");
  const light = (color) => {
    canvas.fillStyle = color;
    canvas.fillRect(0, 0, 1, 1);
    const [r, g, b] = [...canvas.getImageData(0, 0, 1, 1).data].map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [low, high] = [light(style.color), light(style.backgroundColor)].sort((a, b) => a - b);
  return { ratio: (high + 0.05) / (low + 0.05), fill: style.backgroundColor, outline: style.outlineStyle, animation: style.animationName };
})()`;

async function checkUpdateButton(page, theme) {
  await page.waitFor(UPDATE_BUTTON);
  // Before any press: focus set after one is taken for the mouse's, which draws no ring.
  await page.windowFocus(true);
  await page.evaluate(`document.querySelector("${UPDATE_BUTTON}").focus()`);
  const focused = await page.evaluate(UPDATE_BUTTON_LOOK);
  await page.snap(`74-update-button-${theme}-focus`);
  await page.evaluate("document.activeElement.blur()");
  await page.windowFocus(false);
  if (focused.outline !== "solid") throw new Error("The update button shows no focus ring.");
  await page.mouseTo(1, 300);
  await page.settle();
  const rest = await page.evaluate(UPDATE_BUTTON_LOOK);
  const at = await page.evaluate(`(() => { const r = document.querySelector("${UPDATE_BUTTON}").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  await page.mouseTo(at.x, at.y);
  await page.settle();
  const hover = await page.evaluate(UPDATE_BUTTON_LOOK);
  await page.snap(`74-update-button-${theme}-hover`);
  const letGo = await page.holdDown(UPDATE_BUTTON);
  await page.settle();
  const down = await page.evaluate(UPDATE_BUTTON_LOOK);
  await page.snap(`74-update-button-${theme}-pressed`);
  await letGo();
  if (await page.evaluate(`Boolean(document.querySelector(".app-update-dialog"))`)) throw new Error("Letting go beside the update button opened its dialog.");
  for (const [state, look] of Object.entries({ rest, hover, down })) {
    if (look.ratio < 4.5) throw new Error(`The update button's text is ${look.ratio.toFixed(2)}:1 on its fill (${state}).`);
  }
  if (new Set([rest.fill, hover.fill, down.fill]).size !== 3) throw new Error(`The update button looks alike at rest, under the pointer and held down: ${rest.fill}, ${hover.fill}, ${down.fill}.`);
  // This browser asks for reduced motion, and the update is new to it.
  if (rest.animation !== "none") throw new Error("The update button glows with reduced motion on.");
  if (page.touch) {
    const missed = await page.evaluate(`(() => {
      const button = document.querySelector("${UPDATE_BUTTON}");
      const r = button.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
      return [y - 21.5, y + 21.5].filter((at) => !button.contains(document.elementFromPoint(x, at)));
    })()`);
    if (missed.length) throw new Error("The update button is less than 44px tall under a finger.");
  }
  // As many extra clocks as Settings allows, which is as full as the bar gets.
  if (!page.touch) await page.evaluate(`(() => {
    const zone = document.querySelector(".meridian-titlebar-clock > :last-child");
    for (let n = 0; n < 3; n += 1) zone.after(Object.assign(zone.cloneNode(true), { id: "extra-clock-" + n }));
  })()`);
  for (const width of page.touch ? [] : [1024, 800, 700]) {
    await page.viewport(width, 900);
    await page.settle();
    const fault = await page.evaluate(UPDATE_BAR_FAULT);
    if (fault) throw new Error(`The title bar: ${fault}.`);
  }
  if (!page.touch) {
    await page.evaluate(`document.querySelectorAll("[id^='extra-clock-']").forEach((el) => el.remove())`);
    await page.viewport(601, 900);
    await page.settle();
    const narrow = await page.evaluate(UPDATE_BAR_FAULT);
    if (narrow) throw new Error(`The title bar: ${narrow}.`);
    await page.viewport(1440, 900);
  }
  const fault = await page.evaluate(UPDATE_BAR_FAULT);
  if (fault) throw new Error(`The title bar: ${fault}.`);
}

/** Opens Settings from the title bar, as a phone shows it: the full-screen list of sections. */
async function openPhoneSettings(page) {
  await page.waitFor(".project-chat-transcript");
  const found = await page.evaluate(`(() => {
    const gear = [...document.querySelectorAll(".meridian-titlebar button")].find((el) => el.textContent.trim() === "Settings");
    gear?.setAttribute("data-review-press", "");
    return Boolean(gear);
  })()`);
  if (!found) throw new Error("The title bar has no Settings button.");
  await press(page, "[data-review-press]");
  await page.waitFor(".settings-window-phone .settings-phone-list");
}

/** Scrolls the open section from top to bottom and collects what is wrong at each screenful. */
async function phoneSettingsFaults(page) {
  await page.settle();
  const all = new Set();
  for (let step = 0; step < 30; step++) {
    for (const fault of await page.evaluate(PHONE_SETTINGS_FAULTS)) all.add(fault);
    const more = await page.evaluate(`(() => {
      const pane = document.querySelector(".settings-window-phone .settings-section, .settings-window-phone .settings-phone-list");
      if (!pane || pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 2) return false;
      pane.scrollTop += Math.round(pane.clientHeight * 0.8);
      return true;
    })()`);
    if (!more) break;
    await new Promise((done) => setTimeout(done, 60));
  }
  await page.evaluate(`document.querySelector(".settings-window-phone .settings-section, .settings-window-phone .settings-phone-list")?.scrollTo(0, 0)`);
  await page.settle();
  return [...all];
}

/** Presses the control of the open Settings section with this accessible name or text. */
async function pressInSettings(page, name) {
  const found = await page.evaluate(`(() => {
    document.querySelector("[data-review-press]")?.removeAttribute("data-review-press");
    const control = [...document.querySelectorAll(".settings-window button, .app-update-dialog button")]
      .find((el) => !el.disabled && el.getClientRects().length && (el.getAttribute("aria-label") === ${JSON.stringify(name)} || el.textContent.trim() === ${JSON.stringify(name)}));
    control?.setAttribute("data-review-press", "");
    control?.scrollIntoView({ block: "center" });
    return Boolean(control);
  })()`);
  if (!found) throw new Error(`Settings has no "${name}" to press.`);
  await press(page, "[data-review-press]");
}

/**
 * What a section holds beyond its first view: a project's four categories, and the forms that open
 * inside a section. Each is opened with a finger and held to the same rules as the section itself.
 */
const PHONE_SETTINGS_MORE = {
  projects: ["Automation", "Models", "Workspace", "Review"],
  accounts: ["+ Add account"],
  "local-models": ["Add endpoint", "Start/stop commands for osprey-9b"],
};

/** Opens one section of Settings on a phone from the list, waits for it, and fails on anything wrong with it. */
async function phoneSettingsSection(page, id, ready) {
  await openPhoneSettings(page);
  await press(page, `.settings-phone-list [data-settings-section='${id}']`);
  await page.waitFor(`.settings-window-phone[data-phone-view='section'] ${ready}`);
  const faults = (await phoneSettingsFaults(page)).map((fault) => `${fault}`);
  for (const name of PHONE_SETTINGS_MORE[id] ?? []) {
    await pressInSettings(page, name);
    faults.push(...(await phoneSettingsFaults(page)).map((fault) => `after "${name}": ${fault}`));
  }
  if (id === "updates") {
    // The question before the app updates itself is a dialog over the page: it fits the screen too.
    await pressInSettings(page, "Update Meridian");
    await page.waitFor(".app-update-dialog");
    await page.settle();
    faults.push(...(await page.evaluate(`(() => {
      const out = [];
      const box = document.querySelector(".app-update-dialog").getBoundingClientRect();
      if (box.left < -1 || box.right > innerWidth + 1 || box.top < -1 || box.bottom > innerHeight + 1) out.push("the update dialog is at " + [box.left, box.top, box.right, box.bottom].map(Math.round).join(","));
      for (const el of document.querySelectorAll(".app-update-dialog :is(button, a[href])")) {
        const r = el.getBoundingClientRect();
        if (r.width && (r.height < 43.5 || r.width < 43.5)) out.push("in the update dialog, too small (" + Math.round(r.width) + "x" + Math.round(r.height) + "): " + el.textContent.trim());
        if (r.right > innerWidth + 1) out.push("in the update dialog, off the side: " + el.textContent.trim());
      }
      return out;
    })()`)));
    await pressInSettings(page, "Cancel");
  }
  faults.push(...(await phoneSettingsFaults(page)).map((fault) => `at the end: ${fault}`));
  if (faults.length) throw new Error(`Settings on a phone, ${id}:\n    ${[...new Set(faults)].join("\n    ")}`);
}

/** Fails with what is wrong with the page as a phone shows it at this step; keeps a picture of the step when named. */
async function phoneOk(page, what, picture) {
  await page.settle();
  if (picture) await page.snap(picture);
  const faults = await page.faults();
  if (faults.length) throw new Error(`On a phone, ${what}:\n    ${faults.join("\n    ")}`);
}

/** Closes the open themed menu the way a finger does: a press outside it. */
async function closeMenu(page) {
  await page.evaluate(`document.querySelector(".ctx-menu")?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
  await gone(page, ".ctx-menu", "The menu stayed open.");
}

/** Presses a button of the bar along the bottom of a phone. */
async function phoneTab(page, label) {
  // In the page is enough: with the keyboard up the bar is not drawn, and its buttons still answer.
  for (let i = 0; i < 200 && !(await page.evaluate(`Boolean(document.querySelector(".phone-pane-bar"))`)); i++) await new Promise((done) => setTimeout(done, 100));
  const pressed = await page.evaluate(`(() => {
    const tab = ${PHONE_TAB}(${JSON.stringify(label)});
    if (!tab || tab.disabled) return false;
    tab.click();
    return true;
  })()`);
  if (!pressed) throw new Error(`The phone bar has no "${label}" to press.`);
}

/** A finger on whatever the expression finds. */
async function tapFound(page, find, what) {
  const found = await page.evaluate(`(() => {
    document.querySelectorAll("[data-review-tap]").forEach((el) => el.removeAttribute("data-review-tap"));
    const el = ${find};
    if (!el || el.disabled) return false;
    el.setAttribute("data-review-tap", "");
    return true;
  })()`);
  if (!found) throw new Error(`Nothing to tap: ${what}.`);
  // With the keyboard up the bar along the bottom is not drawn. Its buttons still answer, so a state
  // that moves between panes there presses them without a finger.
  const drawn = await page.evaluate(`Boolean(document.querySelector("[data-review-tap]").getClientRects().length)`);
  if (drawn) await page.tap("[data-review-tap]");
  else await page.evaluate(`document.querySelector("[data-review-tap]").click()`);
}
const tapPhoneTab = (page, label) => tapFound(page, `${PHONE_TAB}(${JSON.stringify(label)})`, `the bar's ${label}`);

/** Opens a task from the list with a finger, the way it is opened on a phone. */
async function tapTask(page, title) {
  await tapPhoneTab(page, "Tasks");
  await page.waitFor(".project-chat-session");
  await tapFound(page, `[...document.querySelectorAll(".project-chat-session")]
    .find((el) => el.querySelector(".project-chat-session-title")?.textContent?.trim() === ${JSON.stringify(title)})`, `the task "${title}"`);
  await page.settle();
}

/** What the next-step bar above the message box shows, and whether it sits where it should. */
async function stepBar(page) {
  await page.settle();
  return page.evaluate(`(() => {
    const bar = document.querySelector("[data-testid='phone-next-step']");
    if (!bar || !bar.getClientRects().length) return null;
    const box = bar.getBoundingClientRect();
    const composer = document.querySelector(".project-chat-shell .project-chat-composer").getBoundingClientRect();
    const transcript = document.querySelector(".project-chat-shell .project-chat-transcript").getBoundingClientRect();
    const buttons = [...bar.querySelectorAll("button")].map((el) => el.getBoundingClientRect());
    const faults = [];
    if (box.bottom > composer.top + 1) faults.push("it overlaps the message box");
    if (box.top < transcript.bottom - 1) faults.push("it covers the conversation");
    if (box.left < 0 || box.right > innerWidth + 1) faults.push("it is wider than the screen");
    if (buttons.some((b) => b.height < 44 || b.width < 44)) faults.push("a button is smaller than 44 px");
    if (document.documentElement.scrollWidth > innerWidth + 1) faults.push("the page scrolls sideways");
    return {
      spinner: Boolean(bar.querySelector(".project-chat-task-spinner")),
      kind: bar.dataset.kind, tone: bar.dataset.tone, compact: bar.dataset.compact === "true", height: Math.round(box.height),
      words: bar.querySelector(".phone-next-step-state").textContent.trim(),
      detail: bar.querySelector(".phone-next-step-detail")?.textContent.trim() ?? "",
      label: bar.querySelector("[data-testid='phone-next-step-action']")?.textContent.trim() ?? "",
      details: Boolean(bar.querySelector("[data-testid='phone-next-step-details']")),
      faults,
    };
  })()`);
}

/** The bar says these words, offers this button and sits clear of the message box and the conversation. */
async function expectStepBar(page, want) {
  const bar = await stepBar(page);
  if (!bar) throw new Error("There is no next-step bar above the message box.");
  for (const [key, value] of Object.entries(want)) {
    if (bar[key] !== value) throw new Error(`The next-step bar's ${key} is ${JSON.stringify(bar[key])}, not ${JSON.stringify(value)}.`);
  }
  if (bar.faults.length) throw new Error(`The next-step bar: ${bar.faults.join("; ")}.`);
  return bar;
}

/** The bar's badges: the number on Tasks, which is the list's own Needs you count, and the dot on Details. */
async function expectBadges(page, { details }) {
  const seen = await page.evaluate(`(() => ({
    tasks: document.querySelector("[data-testid='phone-badge-tasks']")?.textContent.trim() ?? "",
    details: Boolean(document.querySelector("[data-testid='phone-badge-details']")),
    list: [...document.querySelectorAll(".project-chat-filter-pill")].find((el) => el.textContent.includes("Needs you"))
      ?.querySelector(".project-chat-filter-count")?.textContent.trim() ?? "",
    said: [...document.querySelectorAll(".phone-pane-tab")].map((el) => el.textContent.trim()).join(" | "),
  }))()`);
  if (!seen.tasks || seen.tasks !== seen.list) throw new Error(`The Tasks badge reads "${seen.tasks}" and the list's Needs you count "${seen.list}".`);
  // The whole number is inside the badge, on one line.
  const cut = await page.evaluate(`(() => {
    const badge = document.querySelector("[data-testid='phone-badge-tasks']");
    const range = document.createRange();
    range.selectNodeContents(badge);
    const text = range.getBoundingClientRect();
    const box = badge.getBoundingClientRect();
    return text.height > box.height + 1 || text.right > box.right + 1 || text.left < box.left - 1;
  })()`);
  if (cut) throw new Error(`The Tasks badge does not show all of "${seen.tasks}".`);
  if (seen.details !== details) throw new Error(`The Details badge is ${seen.details ? "shown" : "not shown"}.`);
  if (!/tasks? needs? you/.test(seen.said)) throw new Error(`The Tasks badge has no words for a screen reader: ${seen.said}.`);
}

/** With the list grouped by status: the task's row is in Working with these amber words, and the Needs you
 *  filter counts exactly the rows of the Needs you group, so it leaves this one out. */
async function expectWaitingRow(page, title, words) {
  await page.settle();
  const seen = await page.evaluate(`(() => {
    const row = [...document.querySelectorAll(".project-chat-session")]
      .find((el) => el.querySelector(".project-chat-session-title")?.textContent?.trim() === ${JSON.stringify(title)});
    const toned = row?.closest("[data-tone]") ?? row?.querySelector("[data-tone]");
    row?.scrollIntoView({ block: "center" });
    return {
      text: row?.textContent ?? "",
      group: row?.closest("section.project-chat-group")?.getAttribute("aria-label") ?? "",
      tone: toned?.getAttribute("data-tone") ?? "",
      spinner: Boolean(row?.querySelector(".project-chat-task-spinner")),
      needsYou: document.querySelectorAll("section.project-chat-group[aria-label='Needs you'] .project-chat-session").length,
      counted: [...document.querySelectorAll(".project-chat-filter-pill")].find((el) => el.textContent.includes("Needs you"))
        ?.querySelector(".project-chat-filter-count")?.textContent.trim() ?? "",
    };
  })()`);
  if (!seen.text.includes(words)) throw new Error(`The task's row reads "${seen.text}", not "${words}".`);
  if (seen.group !== "Working") throw new Error(`The task waiting for its checks is in the group "${seen.group}", not Working.`);
  if (seen.tone !== "attention") throw new Error(`The row's colour is "${seen.tone}", not amber.`);
  if (seen.spinner) throw new Error("The row shows the spinner of a working agent.");
  if (seen.counted !== String(seen.needsYou)) throw new Error(`The Needs you filter counts ${seen.counted} and its group holds ${seen.needsYou}.`);
}

/** Details says the findings were not worked on, offers sending them again, and does not lead with a merge. */
async function expectNotWorkedOn(page) {
  const seen = await page.evaluate(`(() => {
    const send = document.querySelector("[data-testid='review-lifecycle-send-back-btn']");
    const merge = [...document.querySelectorAll("[data-testid='pr-ship-btn'], [data-testid='pr-merge-btn']")];
    return {
      send: send?.textContent.trim() ?? "", disabled: Boolean(send?.disabled),
      details: document.querySelector(".project-chat-details")?.textContent ?? "",
      primaryMerge: merge.some((el) => /primary/.test(el.className)),
    };
  })()`);
  if (seen.send !== "Send findings again" || seen.disabled) throw new Error(`The send button reads "${seen.send}"${seen.disabled ? " and is disabled" : ""}.`);
  if (!seen.details.includes("Findings not worked on · 1 blocker open")) throw new Error("Details does not say the findings were not worked on.");
  if (!seen.details.includes("exit code 1")) throw new Error("Details does not say why the task stopped.");
  if (seen.primaryMerge) throw new Error("A merge button is styled as the next step over an open blocker.");
}

/** Arrived in Details: it is the pane on screen, and the card's button can be pressed without scrolling or opening
 *  anything. The section the step belongs to is open and first, and does not draw its own button for it again. */
async function expectArrival(page, sectionButton, section, { folded = false } = {}) {
  await page.waitFor("[data-testid='task-answer-primary']");
  await onePhonePane(page, ".project-chat-details");
  const fault = await page.evaluate(`(() => {
    if (document.querySelector(${JSON.stringify(sectionButton)})?.getClientRects().length) return "the section draws the card's button a second time";
    const button = document.querySelector("[data-testid='task-answer-primary']");
    const box = button.getBoundingClientRect();
    const bar = (document.querySelector(".phone-pane-bar").getClientRects().length ? document.querySelector(".phone-pane-bar").getBoundingClientRect() : { top: innerHeight, bottom: innerHeight, height: 0 });
    if (box.height < 1 || box.top < 0 || box.bottom > bar.top) return "the button is not on screen (top " + Math.round(box.top) + ", bottom " + Math.round(box.bottom) + ", bar at " + Math.round(bar.top) + ")";
    if (box.height < 44) return "the button is " + Math.round(box.height) + " px high";
    const sections = [...document.querySelectorAll(".right-rail-section")];
    const at = sections.find((el) => el.dataset.recommendedSection === "true");
    if (!at || at.dataset.sectionId !== ${JSON.stringify(section)}) return "the open section is " + (at?.dataset.sectionId ?? "none");
    if ((at.dataset.collapsed === "true") !== ${folded}) return "the section is " + (at.dataset.collapsed === "true" ? "" : "not ") + "folded";
    if (sections[0] !== at) return "the section is not first";
    return "";
  })()`);
  if (fault) throw new Error(`Arriving in Details: ${fault}.`);
}

/** One failed plan step has one Retry on the screen, wherever that screen keeps its next step. */
async function expectOneRetry(page) {
  const shown = await page.evaluate(`[...document.querySelectorAll("button")].filter((el) => el.getClientRects().length && /^Retry/.test(el.textContent.trim())).length`);
  if (shown !== 1) throw new Error(`Retry is on the screen ${shown} times.`);
}

/** The writes the page asked for that match, since the page was opened. */
const postedTo = (path, includes = "") => posted.filter((entry) => entry.path === path && entry.body.includes(includes)).length;

/** Finds a tab of the phone's bottom bar by the label it shows; a badge and the words said for it are not part of that. */
export const PHONE_TAB = `((label) => [...document.querySelectorAll(".phone-pane-tab")].find((el) => el.querySelector(":scope > span:not(.phone-pane-tab-icon):not(.phone-visually-hidden)")?.textContent.trim() === label))`;
const STEP_STORAGE = { "meridian.taskDetailsOpen": "0" };

/** On a phone exactly one pane is on screen, between the title bar and the bar, and nothing scrolls sideways. */
async function onePhonePane(page, shown) {
  await page.settle();
  const fault = await page.evaluate(`(() => {
    const seen = [".project-chat-sessions", ".project-chat-shell", ".project-chat-details"]
      .filter((selector) => document.querySelector(".project-chat-workspace > " + selector)?.getClientRects().length);
    if (seen.join() !== ${JSON.stringify(shown)}) return "shows " + (seen.join(" and ") || "no pane");
    const pane = document.querySelector(".project-chat-workspace > " + ${JSON.stringify(shown)}).getBoundingClientRect();
    const bar = (document.querySelector(".phone-pane-bar").getClientRects().length ? (document.querySelector(".phone-pane-bar").getClientRects().length ? document.querySelector(".phone-pane-bar").getBoundingClientRect() : { top: innerHeight, bottom: innerHeight, height: 0 }) : { top: innerHeight, bottom: innerHeight, height: 0 });
    if (Math.abs(pane.width - innerWidth) > 1) return "pane is " + Math.round(pane.width) + "px wide";
    if (Math.abs(bar.bottom - innerHeight) > 1 || Math.abs(pane.bottom - bar.top) > 1) return "bar is not under the pane";
    if (document.querySelector(".quick-task-docked")?.getClientRects().length) return "Quick Task is docked";
    if (document.documentElement.scrollWidth > innerWidth + 1) return "page scrolls sideways";
    return "";
  })()`);
  if (fault) throw new Error(`A phone should show only ${shown}: ${fault}.`);
}

/** Picks a choice in one of the automation selects, the way a person does: the select changes and says so. */
async function choose(page, testId, value, within = "") {
  await page.evaluate(`(() => {
    const select = document.querySelector(${JSON.stringify(`${within}[data-testid='${testId}']`)});
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(select, ${JSON.stringify(value)});
    select.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
}

/**
 * What the shared rule recommends, as the answer card at the top of Details carries it: the rule's button
 * label on the card, and the rule's own reason as the first line behind its disclosure. An expression for
 * the page, read back in the rule's form (`Recommended: <label>. <reason>`).
 */
const RULE_LINE = `(() => {
  const card = document.querySelector("[data-testid='task-answer'][data-action]");
  return card ? "Recommended: " + card.getAttribute("data-label") + ". " + (card.querySelector("[data-testid='task-answer-rule']")?.textContent ?? "") : "";
})()`;

/** What the answer card says and offers, and every control in Details drawn as the one to press. An expression for the page. */
const ANSWER_SEEN = `(() => {
  const card = document.querySelector("[data-testid='task-answer']");
  const said = (part) => card?.querySelector("[data-testid='task-answer-" + part + "']")?.textContent?.trim() ?? "";
  return {
    needsYou: card?.getAttribute("data-needs-you") ?? "",
    happened: said("happened"), needed: said("needed"), after: said("after"), primary: said("primary"),
    choices: [...(card?.querySelectorAll(".task-answer-alt") ?? [])].map((el) => el.textContent.trim()).join(" | "),
    highlighted: [...document.querySelectorAll(".project-chat-details .project-chat-pr-primary, .project-chat-details .is-primary, .project-chat-details [data-primary='true']")]
      .map((el) => el.textContent.trim()).join(" | "),
  };
})()`;

/** What is wrong, if anything, at the top of Details for a task that waits for a review nobody started
 *  while its pull request's checks run: the words, and that none of them is cut short or off the screen. */
const MANUAL_REVIEW_FAULT = `(() => {
  const card = document.querySelector("[data-testid='task-answer']");
  const strip = document.querySelector("[data-testid='task-automation']");
  const line = strip?.querySelector("[data-testid='task-automation-line']");
  const said = ["happened", "needed", "after"].map((part) => card?.querySelector("[data-testid='task-answer-" + part + "']"));
  const primary = card?.querySelector("[data-testid='task-answer-primary']");
  const badges = [...document.querySelectorAll(".project-chat-pr-review-row > *")];
  const words = badges.map((el) => el.textContent.trim());
  if (said[1]?.textContent.trim() !== "Review is manual: press Run Review.") return "the card asks '" + (said[1]?.textContent ?? "") + "'";
  if (primary?.textContent.trim() !== "Run Review") return "the card's button reads '" + (primary?.textContent ?? "") + "'";
  if (line?.textContent.trim() !== "Automatic: send findings back") return "the strip under the card reads '" + (line?.textContent ?? "") + "'";
  if (words.join(" | ") !== "Checks running | Not reviewed | Standard lane") return "the badges read '" + words.join(" | ") + "'";
  const step = ${RULE_LINE};
  if (!step.startsWith("Recommended: Run Review.")) return "the recommendation reads '" + step + "'";
  for (const el of [...said, primary, line, ...badges, ...strip.querySelectorAll("button")]) {
    const box = el.getBoundingClientRect();
    if (!box.width || box.left < 0 || box.right > innerWidth + 1) return "'" + el.textContent.trim() + "' is off the screen";
    if (el.scrollWidth > el.clientWidth + 1) return "'" + el.textContent.trim() + "' is cut short";
  }
  if (document.documentElement.scrollWidth > innerWidth) return "the page scrolls sideways";
  return "";
})()`;

/** What a task's automation shows: the card's answer, the strip's line and buttons in Details, and its row in the sidebar. */
async function automationSeen(page, title) {
  return page.evaluate(`(() => {
    const card = document.querySelector("[data-testid='task-automation']");
    const row = [...document.querySelectorAll(".project-chat-session")]
      .find((el) => el.querySelector(".project-chat-session-title")?.textContent?.trim() === ${JSON.stringify(title)});
    const stand = row?.querySelector(".project-chat-task-stand");
    const answer = ${ANSWER_SEEN};
    return {
      answer,
      said: (answer.needsYou === "true" ? [answer.happened, answer.needed, answer.after] : [answer.needed, answer.happened, answer.after]).filter(Boolean).join(" "),
      tone: card?.getAttribute("data-tone") ?? "",
      line: card?.querySelector("[data-testid='task-automation-line']")?.textContent?.trim() ?? "",
      buttons: [...(card?.querySelectorAll(".task-automation-head button") ?? [])].map((el) => el.textContent.trim()).join(", "),
      row: stand?.textContent?.trim() ?? "",
      marked: Boolean(stand?.querySelector("[data-testid='task-auto-mark']")),
    };
  })()`);
}

async function openTask(page, title) {
  // A phone shows one pane at a time: the task list is behind the bar's Tasks button.
  // (With the keyboard up the bar is not drawn; its buttons still answer.)
  await page.evaluate(`(document.querySelector(".phone-pane-bar")?.getClientRects().length || matchMedia("(max-width: 600px)").matches) && document.querySelector(".phone-pane-tab")?.click()`);
  await page.waitFor(".project-chat-session");
  const clicked = await page.evaluate(`(() => {
    const row = [...document.querySelectorAll(".project-chat-session")]
      .find((el) => el.querySelector(".project-chat-session-title")?.textContent?.trim() === ${JSON.stringify(title)});
    if (!row) return false;
    row.click();
    return true;
  })()`);
  if (!clicked) throw new Error(`No task row reads "${title}".`);
}

/** Types into the task's message box the way a keyboard does, without sending. */
async function typeMessage(page, text) {
  await page.evaluate(`(() => {
    const input = document.querySelector(".project-chat-shell textarea[aria-label='Message']");
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(input, ${JSON.stringify(text)});
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
}

/**
 * The three lines of the sidebar that can fold away something that waits for the person: "More projects",
 * the Project Chats heading and a date group. Folded, each carries the marks of what it hides, inside its own
 * line and apart from its count; open, it carries none, because the rows do.
 */
async function checkFoldedGroups(page, name) {
  const more = ".project-chat-more-projects-toggle";
  const heading = (label) => `.project-chat-group[aria-label='${label}'] > .project-chat-group-head > .project-chat-group-toggle`;
  const look = (selector) => page.evaluate(`(() => {
    const line = document.querySelector(${JSON.stringify(selector)});
    const box = line.getBoundingClientRect();
    const marks = [...line.querySelectorAll(".project-chat-attention-badge, [data-kind='waiting']")];
    const texts = [...line.querySelectorAll(".project-chat-group-name, .project-chat-group-count, .project-chat-more-projects-name")];
    const out = (inner) => inner.left < box.left || inner.right > box.right + 0.5 || inner.top < box.top || inner.bottom > box.bottom + 0.5;
    const meet = (a, b) => a.left < b.right && b.left < a.right;
    return {
      height: box.height,
      said: line.getAttribute("aria-label") ?? "", tooltip: line.getAttribute("title") ?? "",
      marks: marks.map((el) => el.textContent.trim()),
      colours: marks.map((el) => getComputedStyle(el).backgroundColor),
      fault: marks.some((el) => out(el.getBoundingClientRect())) ? "a mark leaves the line"
        : marks.some((el) => texts.some((text) => meet(el.getBoundingClientRect(), text.getBoundingClientRect()))) ? "a mark covers the line's text"
          : marks.length && box.right - marks.at(-1).getBoundingClientRect().right > 40 ? "the marks are not at the right" : "",
    };
  })()`);
  const expectLine = async (what, selector, marks, said) => {
    const seen = await look(selector);
    if (seen.fault || JSON.stringify(seen.marks) !== JSON.stringify(marks) || seen.said !== said || seen.tooltip !== said) {
      throw new Error(`${what} (${name}): ${seen.fault || "not what was expected"}: ${JSON.stringify(seen)}`);
    }
    return seen;
  };
  await page.waitFor(more);
  const quiet = await expectLine("More projects with nothing waiting", more, [], "");
  moreProjectsScene.waiting = true;
  await page.waitFor(`${more} .project-chat-attention-badge`);
  const waiting = "1 chat needs you in Beacon, 1 unread reply in Atlas";
  const folded = await expectLine("More projects, folded", more, ["!", "1"], `More projects, 6 projects, ${waiting}`);
  if (folded.height !== quiet.height) throw new Error(`More projects grows from ${quiet.height}px to ${folded.height}px when something waits.`);
  await press(page, more);
  await page.waitFor(".project-chat-more-projects .project-chat-session-list");
  await expectLine("More projects, open", more, [], "");
  const rowColours = await page.evaluate(`[...document.querySelectorAll(".project-chat-more-projects .project-chat-session-list .project-chat-attention-badge")].map((el) => getComputedStyle(el).backgroundColor)`);
  if (rowColours.length !== 2 || folded.colours.some((colour) => !rowColours.includes(colour))) {
    throw new Error(`The marks on the line are ${folded.colours}, and on the rows ${rowColours}.`);
  }
  await page.snap(`74-more-projects-open-${name}`);
  await press(page, more);
  await press(page, heading("Project Chats"));
  await expectLine("Project Chats, folded", heading("Project Chats"), ["!", "1"], `Project Chats, 7 projects, ${waiting}`);
  await page.snap(`74-project-chats-folded-${name}`);
  await press(page, heading("Project Chats"));
  await expectLine("Project Chats, open", heading("Project Chats"), [], "");
  await press(page, heading("Older"));
  const older = await look(heading("Older"));
  if (older.fault || older.marks.length !== 1 || !/^Older, \d+ tasks, \d+ need you$/.test(older.said)) throw new Error(`Older, folded (${name}): ${JSON.stringify(older)}`);
  await page.evaluate(`document.querySelector(".project-chat-section-chats").scrollIntoView({ block: "start" })`);
}

/**
 * Every sidebar row, measured the way a person meets it: at rest, under the pointer and holding keyboard
 * focus. The controls, the labels on a row's first line and its second line must each have their own space inside the row,
 * and the title must keep some of it. Returns one sentence per fault found.
 */
const MEASURE_ROWS = `((state) => {
  const faults = [];
  const shown = (el) => {
    const box = el.getBoundingClientRect();
    if (box.width < 1 || box.height < 1) return null;
    // A label that no longer fits line one is wrapped below it, out of sight.
    const line = el.closest(".project-chat-row-line1")?.getBoundingClientRect();
    if (line && box.top >= line.bottom) return null;
    for (let at = el; at && at.nodeType === 1; at = at.parentElement) {
      const style = getComputedStyle(at);
      if (style.visibility === "hidden" || Number(style.opacity) < 0.05) return null;
    }
    return box;
  };
  const rows = [...document.querySelectorAll(".project-chat-task > .project-chat-session-row")];
  // Rows scrolled out of the list are measured, but nothing can be clicked there.
  const list = document.querySelector(".project-chat-groups").getBoundingClientRect();
  for (const row of rows) {
    const title = row.querySelector(".project-chat-session-title")?.textContent ?? "";
    const frame = row.querySelector(".project-chat-session").getBoundingClientRect();
    const parts = [...row.querySelectorAll([
      ".project-chat-session-title", ".project-chat-plan-badge", ".project-chat-pr-pill", ".project-chat-conflict-badge",
      ".project-chat-step-chip", ".project-chat-draft-start", ".project-chat-row-end button", ".project-chat-row-end input",
      // Line two as a whole: it runs under the end slot on a task row and must stop short of it on a project's row.
      ".project-chat-row-line2",
    ].join(","))].map((el) => ({ el, name: el.getAttribute("aria-label") ?? el.className, box: shown(el) })).filter((part) => part.box);
    for (const { el, name, box } of parts) {
      // A control is its own click target: what the pointer meets at its middle is the control itself.
      const control = el.matches("button, input");
      const inView = box.top >= list.top && box.bottom <= list.bottom;
      if (control && inView && getComputedStyle(el).pointerEvents !== "none" && !el.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))) {
        faults.push(state + ": '" + name + "' is covered on the row '" + title + "'");
      }
      if (box.left < frame.left - 0.5 || box.right > frame.right + 0.5 || box.top < frame.top - 0.5 || box.bottom > frame.bottom + 0.5) {
        faults.push(state + ": '" + name + "' leaves the row '" + title + "'");
      }
    }
    for (let a = 0; a < parts.length; a += 1) for (let b = a + 1; b < parts.length; b += 1) {
      const one = parts[a].box, two = parts[b].box;
      if (Math.min(one.right, two.right) - Math.max(one.left, two.left) > 0.5 && Math.min(one.bottom, two.bottom) - Math.max(one.top, two.top) > 0.5) {
        faults.push(state + ": '" + parts[a].name + "' overlaps '" + parts[b].name + "' on the row '" + title + "'");
      }
    }
    const label = row.querySelector(".project-chat-session-title").getBoundingClientRect();
    if (label.width < 30) faults.push(state + ": the title of '" + title + "' is left " + Math.round(label.width) + "px");
  }
  return { faults, rows: rows.length };
})`;

async function checkSidebarRows(page) {
  await page.waitFor(".project-chat-plan-toggle");
  // The Done group is folded shut until asked for.
  await page.evaluate(`document.querySelector(".project-chat-completed-toggle[aria-expanded='false']")?.click()`);
  await page.settle();
  const faults = [];
  const measure = async (state) => {
    const found = await page.evaluate(`${MEASURE_ROWS}(${JSON.stringify(state)})`);
    faults.push(...found.faults);
    return found.rows;
  };
  const count = await measure("at rest");
  if (count < 6) throw new Error(`Only ${count} sidebar rows are on screen.`);
  for (let index = 0; index < count; index += 1) {
    const row = `[...document.querySelectorAll(".project-chat-task > .project-chat-session-row")][${index}]`;
    const at = await page.evaluate(`(() => {
      const el = ${row};
      el.scrollIntoView({ block: "nearest" });
      const box = el.getBoundingClientRect();
      return { x: box.left + 30, y: box.top + box.height / 2 };
    })()`);
    await page.mouseTo(at.x, at.y);
    await measure("under the pointer");
    await page.mouseTo(0, 0);
    await page.evaluate(`${row}.querySelector(".project-chat-session").focus()`);
    await measure("with keyboard focus");
    await page.evaluate(`document.activeElement?.blur()`);
  }
  // Last, and what the picture of a failure shows: the draft plan open, with the pointer on its row.
  await page.click(".project-chat-task[data-draft='true'] .project-chat-plan-toggle");
  await page.waitFor(".project-chat-plan-drawer");
  const at = await page.evaluate(`(() => {
    const box = document.querySelector(".project-chat-task[data-draft='true'] .project-chat-plan-toggle").closest(".project-chat-session-row").getBoundingClientRect();
    return { x: box.left + 30, y: box.top + box.height / 2 };
  })()`);
  await page.mouseTo(at.x, at.y);
  await measure("open, under the pointer");
  if (faults.length) throw new Error([...new Set(faults)].join("; "));

  // At a short size the entire pane scrolls. Both the actions and the
  // first chat must still be reachable, without scrolling sideways.
  for (const [width, height] of [[1440, 900], [980, 540]]) {
    await page.viewport(width, height);
    await page.settle();
    const clipped = await page.evaluate(`(() => {
      const pane = document.querySelector(".project-chat-sessions").getBoundingClientRect();
      const card = document.querySelector(".quick-task-docked");
      if (card.scrollWidth > card.clientWidth) return "composer";
      for (const selector of [".quick-task-project", ".quick-task-input", ".quick-task-docked .chat-model-trigger",
        ".quick-task-actions .project-chat-save-draft-btn", ".quick-task-actions .project-chat-send-btn",
        ".project-chat-section-chats .project-chat-group-toggle"]) {
        const control = document.querySelector(selector);
        control.scrollIntoView({block: "center"});
        const rect = control.getBoundingClientRect();
        if (!rect.width || rect.left < pane.left || rect.right > pane.right || rect.top < pane.top || rect.bottom > pane.bottom
          || !control.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))) return selector;
      }
    })()`);
    if (clipped) throw new Error(`${width}×${height} clipped ${clipped}`);
  }
}

/**
 * The cockpit states captured, in order. `prepare` drives the page to the state and returns once
 * what the screenshot is for is on screen. A state marked `checkOnly` is driven and measured the same
 * way but leaves a picture only when it fails, which keeps the run short.
 */
/** Opens the updates pop-up on the given rows. The page read `none` as it loaded, so it is asked to look again. */
async function openCliUpdates(page, scene) {
  setCliUpdatesScene(scene);
  await page.waitFor(".project-chat-session");
  await page.evaluate(`document.dispatchEvent(new Event("visibilitychange"))`);
  await page.click(".project-chat-updates-btn");
  await page.waitFor(".project-chat-updates-popover .project-chat-updates-item");
}

/** What the pop-up says: its rows as text, its buttons, and the badge on the button that opens it. */
const cliUpdatesSeen = (page) => page.evaluate(`(() => {
  const rows = [...document.querySelectorAll(".project-chat-updates-popover section[aria-label='CLI updates'] .project-chat-updates-item")];
  return {
    badge: document.querySelector(".project-chat-updates-badge")?.textContent ?? "",
    rows: rows.map((row) => row.querySelector(".project-chat-updates-item-title span").textContent),
    text: rows.map((row) => row.textContent).join(" || "),
    buttons: rows.flatMap((row) => [...row.querySelectorAll("button")].map((button) => button.getAttribute("aria-label") + (button.disabled ? " (off)" : ""))),
    clipped: rows.filter((row) => row.scrollWidth > row.clientWidth + 1).length,
  };
})()`);

async function expectCliUpdates(page, want) {
  let seen;
  for (let i = 0; i < 60; i++) {
    seen = await cliUpdatesSeen(page);
    if (JSON.stringify(seen.buttons) === JSON.stringify(want.buttons)) break;
    await new Promise((done) => setTimeout(done, 50));
  }
  if (JSON.stringify(seen.buttons) !== JSON.stringify(want.buttons)) throw new Error(`The pop-up's buttons are ${JSON.stringify(seen.buttons)}.`);
  if (JSON.stringify(seen.rows) !== JSON.stringify(want.rows)) throw new Error(`The pop-up lists ${seen.rows.join(", ")}.`);
  if (seen.badge !== want.badge) throw new Error(`The badge reads ${seen.badge}; the pop-up lists ${want.badge} updates.`);
  for (const words of want.says) if (!seen.text.includes(words)) throw new Error(`The pop-up does not say "${words}": ${seen.text}`);
  for (const words of ["External process", "Up to date", "Antigravity", "Muse", ...(want.never ?? [])]) {
    if (seen.text.includes(words)) throw new Error(`The pop-up says "${words}".`);
  }
  if (seen.clipped) throw new Error("A row of the pop-up is wider than the pop-up.");
}

/** Terminals, from the title bar, with the quota strip at its foot. */
async function openTerminals(page) {
  await page.waitFor(".meridian-titlebar");
  await page.evaluate(`[...document.querySelectorAll(".meridian-titlebar button")].find((el) => el.textContent.trim() === "Terminals")?.click()`);
  await page.waitFor(".mc-root");
  await page.waitFor("[data-testid='mc-usage-strip']");
}

/**
 * What is wrong, if anything, with a task of the walk through "Needs you" as it is shown: its card asks for
 * one thing in three sentences, exactly one button in Details is highlighted and it is the card's, the row
 * says the words it should, and none of it is cut short, off the screen or under something else.
 * An expression for the page.
 */
const walkFault = (entry) => `(() => {
  const want = ${JSON.stringify({ title: entry.title, words: entry.words, press: entry.press })};
  const seen = ${ANSWER_SEEN};
  if (seen.needsYou !== "true") return "the card does not ask for anything (" + seen.needed + ")";
  for (const part of ["happened", "needed", "after"]) if (!/[.?!]$/.test(seen[part])) return "the card's '" + part + "' reads '" + seen[part] + "'";
  if (seen.primary !== want.press) return "the card's button reads '" + seen.primary + "'";
  if (seen.highlighted !== want.press) return "highlighted in Details: '" + seen.highlighted + "'";
  const card = document.querySelector("[data-testid='task-answer']");
  const parts = [...card.querySelectorAll("[data-testid^='task-answer-']")].filter((el) => el.getClientRects().length && !el.closest("details:not([open])"));
  for (const el of parts) {
    const box = el.getBoundingClientRect();
    const name = "'" + el.textContent.trim().slice(0, 40) + "'";
    if (box.left < 0 || box.right > innerWidth + 1) return name + " is off the screen";
    if (el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX !== "visible") return name + " is cut short";
  }
  if (card.scrollHeight > card.clientHeight + 1) return "the card scrolls inside itself";
  if (document.documentElement.scrollWidth > innerWidth + 1) return "the page scrolls sideways";
  const row = [...document.querySelectorAll(".project-chat-session")].find((el) => el.querySelector(".project-chat-session-title")?.textContent?.trim() === want.title);
  const stand = row?.querySelector(".project-chat-task-stand");
  if (!stand) return "the task has no row";
  if (stand.textContent.trim() !== want.words) return "the row reads '" + stand.textContent.trim() + "'";
  const group = row.closest(".project-chat-group")?.getAttribute("aria-label");
  if (group !== "Needs you") return "the row is under " + group + ", not Needs you";
  if (stand.getClientRects().length && (stand.scrollWidth > stand.clientWidth + 1 || stand.scrollHeight > stand.clientHeight + 1)) return "the row's words are cut short: '" + stand.textContent.trim() + "'";
  return "";
})()`;
const walkStart = (entry) => () => {
  walkScene.on = true;
  if (entry.permission) setPhoneScene({ permission: true });
};
/** Opens a task of the walk with its chat connected, so that a message can be sent to it. */
async function openWithLiveChat(page, title) {
  await page.waitFor(".project-chat-transcript");
  await holdChatStreamsOpen(page);
  if (page.touch) await tapTask(page, title);
  else await openTask(page, title);
  // On a phone a task whose step is in Details opens there; the message box is on the Chat page.
  if (await page.evaluate(`matchMedia("(max-width: 600px)").matches`)) await phoneTab(page, "Chat");
  // The model can be changed only while the chat is connected and nothing runs.
  await page.waitFor(".project-chat-shell .project-chat-composer .chat-model-trigger:enabled");
}
const showWalkRow = (page, title) => page.evaluate(`[...document.querySelectorAll(".project-chat-session")]
  .find((el) => el.querySelector(".project-chat-session-title")?.textContent?.trim() === ${JSON.stringify(title)})?.scrollIntoView({ block: "center" })`);

/**
 * Every row of the turns list as a person meets it: its group, whose turn its icon shows, its words and its
 * tooltip. The three turns differ by the icon's shape, the words are readable and whole, and the icon of a task
 * that only waits does not move.
 */
/** In the page: how far a node's words stand out from what is really behind them. */
const CONTRAST = `const lum = (rgb) => { const [r, g, b] = rgb.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const dot = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  const rgba = (css) => { dot.clearRect(0, 0, 1, 1); dot.fillStyle = css; dot.fillRect(0, 0, 1, 1); const d = dot.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
  const behind = (el) => {
    const layers = [];
    for (let at = el; at; at = at.parentElement) { const c = rgba(getComputedStyle(at).backgroundColor); if (c[3] > 0) layers.push(c); if (c[3] >= 0.999) break; }
    return layers.reverse().reduce((under, over) => under.map((v, i) => over[i] * over[3] + v * (1 - over[3])), [255, 255, 255]);
  };
  const contrast = (el) => { const [a, b] = [lum(rgba(getComputedStyle(el).color)), lum(behind(el))]; return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05); };`;
const TURNS_FAULT = `((turns) => {
  ${CONTRAST}
  const shapes = {};
  for (const want of turns) {
    const row = [...document.querySelectorAll(".project-chat-session")].find((el) => el.querySelector(".project-chat-session-title")?.textContent.trim() === want.title);
    if (!row) return want.title + " is not listed";
    const stand = row.querySelector(".project-chat-task-stand"), icon = row.querySelector(".project-chat-task-status");
    const group = row.closest(".project-chat-group")?.getAttribute("aria-label");
    const said = want.title + ": ";
    if (group !== (want.who === "person" ? "Needs you" : "Working")) return said + "is under " + group;
    if (stand.textContent.trim() !== want.words) return said + "reads '" + stand.textContent.trim() + "'";
    if (stand.scrollWidth > stand.clientWidth + 1 || stand.scrollHeight > stand.clientHeight + 1) return said + "its words are cut short";
    const heard = { agent: "The agent is working: ", meridian: "Meridian has the next step: ", person: "Your turn: " }[want.who];
    if (!icon.getAttribute("aria-label").startsWith(heard)) return said + "a screen reader hears '" + icon.getAttribute("aria-label") + "'";
    if (want.path && (stand.title !== want.path || !row.title.endsWith(want.path))) return said + "its tooltip is '" + row.title + "' and '" + stand.title + "'";
    if (contrast(stand) < 4.5) return said + "the contrast of its words is " + contrast(stand).toFixed(2);
    if (contrast(icon) < 4.5) return said + "the contrast of its icon is " + contrast(icon).toFixed(2);
    const moving = [icon, ...icon.querySelectorAll("*")].some((el) => getComputedStyle(el).animationName !== "none");
    if (moving !== (want.who === "agent")) return said + (moving ? "its icon moves" : "its icon stands still");
    (shapes[want.who] ??= new Set()).add(icon.innerHTML);
  }
  if (shapes.agent.size !== 1 || shapes.meridian.size !== 1) return "a turn has more than one icon";
  const all = Object.values(shapes).flatMap((set) => [...set]);
  if (new Set(all).size !== all.length) return "two turns share an icon";
  const count = turns.filter((want) => want.who === "person").length;
  if (matchMedia("(max-width: 600px)").matches && !String(document.querySelector(".phone-pane-tab")?.textContent).includes(String(count))) return "the phone's Tasks badge is not " + count;
  if (document.documentElement.scrollWidth > innerWidth) return "the page scrolls sideways";
  return "";
})`;
async function checkTurns(page, { phone = false } = {}) {
  resetAutomation();
  await page.waitFor(".project-chat-transcript");
  if (phone) await tapPhoneTab(page, "Tasks");
  await page.waitFor(".project-chat-session");
  await page.settle();
  const fault = await page.evaluate(`${TURNS_FAULT}(${JSON.stringify(TURNS)})`);
  if (fault) throw new Error(`Whose turn it is: ${fault}.`);
  if (phone) await page.evaluate(`document.querySelector(".project-chat-group[aria-label='Working']").scrollIntoView({ block: "start" })`);
}
/** The rows of the waiting drafts: each under its group, in its own words, whole or cut only where the tooltip has the
 *  rest, readable, and with the reason and every name for a screen reader. */
const DRAFTS_FAULT = `((drafts) => {
  ${CONTRAST}
  for (const want of drafts) {
    const row = [...document.querySelectorAll(".project-chat-session")].find((el) => el.querySelector(".project-chat-session-title")?.textContent.trim() === want.shown);
    if (!row) return want.shown + " is not listed";
    const said = want.shown + ": ", group = row.closest(".project-chat-group")?.getAttribute("aria-label");
    if (group !== (want.group ?? "Drafts")) return said + "is under " + group;
    const words = row.querySelector(".project-chat-draft-dependency"), seen = words.querySelector("[aria-hidden]"), heard = words.querySelector(".phone-visually-hidden");
    if (seen.textContent !== (want.state === "failed" ? want.text + ": " + words.title : want.text)) return said + "reads '" + seen.textContent + "'";
    if (heard.textContent !== want.text + ". " + words.title || !row.title.endsWith(words.title)) return said + "a screen reader hears '" + heard.textContent + "'";
    if (words.dataset.state !== want.state) return said + "is drawn as " + words.dataset.state;
    if (contrast(words) < 4.5) return said + "the contrast of its words is " + contrast(words).toFixed(2);
    const box = row.getBoundingClientRect(), text = words.getBoundingClientRect();
    if (text.left < box.left || text.right > box.right + 1 || box.right > innerWidth + 1) return said + "its words leave the row";
    const arrows = row.closest(".project-chat-task").querySelector(".project-chat-draft-next");
    if (Boolean(arrows) !== (want.state === "next")) return said + (arrows ? "shows" : "lacks") + " the arrows of Meridian's turn";
  }
  return "";
})`;
async function checkDrafts(page, { phone = false } = {}) {
  resetAutomation();
  await page.waitFor(".project-chat-transcript");
  if (phone) await tapPhoneTab(page, "Tasks");
  await page.waitFor(".project-chat-draft-dependency");
  await page.settle();
  const fault = await page.evaluate(`${DRAFTS_FAULT}(${JSON.stringify(DRAFTS)})`);
  if (fault) throw new Error(`The waiting drafts: ${fault}.`);
  if (phone) await page.evaluate(`document.querySelector(".project-chat-group[aria-label='Drafts']").scrollIntoView({ block: "start" })`);
}
/** A waiting draft's editor and menu: both show what the row shows, and a choice made in one is in the other. */
async function checkDraftChoice(page, shown) {
  const want = DRAFTS.find((entry) => entry.shown === shown);
  await page.waitFor(".project-chat-transcript");
  if (page.touch) await tapTask(page, shown); else await openTask(page, shown);
  await page.waitFor("[data-testid='draft-hold']");
  await page.settle();
  const seen = () => page.evaluate(`({
    words: document.querySelector(".project-chat-draft-banner strong")?.textContent, chosen: document.querySelector("[data-testid='draft-hold'] [data-chosen='true']")?.textContent,
    off: Boolean(document.querySelector("[data-testid='draft-hold-off']")),
  })`);
  const now = await seen();
  if (now.words !== want.text || now.chosen !== want.choice || now.off !== (want.id === "drafts-off")) throw new Error(`The editor of "${shown}" shows ${JSON.stringify(now)}.`);
  return seen;
}

/** The menu of a waiting draft whose project has the setting off: the choice, and where the setting is. */
async function openDraftMenu(page, shown) {
  await page.evaluate(`[...document.querySelectorAll(".project-chat-session")].find((el) => el.querySelector(".project-chat-session-title")?.textContent.trim() === ${JSON.stringify(shown)}).setAttribute("data-review-row", "")`);
  // Only a phone-wide screen turns a held finger into the menu itself; a tablet's browser sends the event.
  if (page.touch && await page.evaluate(`innerWidth <= 600`)) await page.longPress("[data-review-row]");
  else await page.rightClick("[data-review-row]");
  await page.waitFor(".ctx-menu");
  const items = await page.evaluate(`[...document.querySelectorAll(".ctx-menu-item")].map((el) => el.textContent + (el.getAttribute("aria-checked") === "true" ? " (chosen)" : "")).join(" | ")`);
  if (items !== "Start draft | Edit | Start by itself (chosen) | Wait for me | Starting by itself is off: settings… | Discard draft") throw new Error(`The menu reads "${items}".`);
}

/** A task Meridian has: the card, Pull Request and Review say the row's path, no button is drawn as the one to
 *  press, and the task's own can still be pressed. A stalled one says why, with one button. */
async function checkTurnDetails(page) {
  resetAutomation();
  await page.waitFor(".project-chat-transcript");
  const handled = TURNS.filter((entry) => entry.path && entry.slug !== "in-review");
  for (const entry of [...handled, TURNS.find((one) => one.slug === "stalled"), handled[1]]) {
    if (page.touch) await tapTask(page, entry.title);
    else await openTask(page, entry.title);
    await page.waitFor(`.project-chat-session[aria-current='true'][title^=${JSON.stringify(entry.title)}]`);
    await page.waitFor("[data-testid='task-review-panel']");
    await page.settle();
    const seen = await page.evaluate(`(() => ({
      ...${ANSWER_SEEN},
      pr: document.querySelector("[data-testid='pr-next-step']")?.textContent ?? "", review: document.querySelector("[data-testid='review-next-step']")?.textContent ?? "",
      marked: document.querySelectorAll(".project-chat-details [data-recommended='true']").length,
      run: document.querySelector("[data-testid='review-run-btn']")?.disabled ?? null,
    }))()`);
    const fault = entry.path
      ? seen.needsYou !== "false" || seen.happened !== entry.path || seen.pr !== entry.path || seen.review !== entry.path || seen.primary || seen.highlighted || seen.marked || seen.run !== false
      : seen.needsYou !== "true" || !seen.happened.startsWith(entry.row.automationStatus.detail) || seen.primary !== "Run Review" || seen.highlighted !== "Run Review";
    if (fault) throw new Error(`Details of "${entry.title}": ${JSON.stringify(seen)}`);
  }
}

export const SHOTS = [
  {
    file: "01-task-with-visual-proof.png",
    async prepare(page) {
      await page.waitFor("[data-testid='task-review-panel']");
      await page.waitFor("[data-testid='visual-proof-shot-0'] img");
    },
  },
  {
    file: "02-task-review-findings.png",
    async prepare(page) {
      await openTask(page, "Checkout: Cart API");
      await page.waitFor("[data-testid='review-lifecycle-banner']");
    },
  },
  {
    file: "03-project-chat.png",
    async prepare(page) {
      await openTask(page, "Project chat");
      await page.waitFor(".project-chat-transcript");
    },
  },
  {
    file: "04-settings.png",
    async prepare(page) {
      await page.waitFor("[data-testid='task-review-panel']");
      await page.evaluate(`[...document.querySelectorAll("button")].find((el) => el.textContent.trim() === "Settings")?.click()`);
      await page.waitFor(".settings-window");
    },
  },
  {
    // A phone opens on the conversation, alone and full size, with the bar under it.
    file: "05-task-narrow.png",
    ...PHONE,
    storage: { "meridian.taskDetailsOpen": "0" },
    async prepare(page) {
      await page.waitFor(".project-chat-transcript");
      await onePhonePane(page, ".project-chat-shell");
    },
  },
  {
    file: "44-test-slots.png",
    async prepare(page) {
      await openTask(page, "Order export to CSV");
      await page.waitFor(".project-chat-status");
      const line = await page.evaluate(`document.querySelector(".project-chat-status")?.textContent?.trim() ?? ""`);
      const told = "Waiting for a test slot: 3 of 3 in use by other test runs. Tests start automatically when one opens.";
      if (line !== told) throw new Error(`The line above the message box reads "${line}".`);
      const rows = await page.evaluate(`JSON.stringify(["Faster product search", "Order export to CSV"].map((title) => {
        const row = [...document.querySelectorAll(".project-chat-session")]
          .find((el) => el.querySelector(".project-chat-session-title")?.textContent?.trim() === title);
        const stand = row?.querySelector(".project-chat-task-stand");
        return [stand?.textContent?.trim() ?? "", stand?.getAttribute("title") ?? ""];
      }))`);
      const expected = JSON.stringify([["Running tests", "Running tests"], ["Waiting for a test slot (3 of 3 in use)", told]]);
      if (rows !== expected) throw new Error(`The two rows read ${rows}.`);
    },
  },
  {
    file: "45-phone-test-slots.png",
    ...PHONE,
    async prepare(page) {
      await phoneTab(page, "Tasks");
      await openTask(page, "Order export to CSV");
      await page.waitFor(".project-chat-status");
      const line = await page.evaluate(`document.querySelector(".project-chat-status")?.textContent?.trim() ?? ""`);
      const told = "Waiting for a test slot: 3 of 3 in use by other test runs. Tests start automatically when one opens.";
      if (line !== told) throw new Error(`The line above the message box reads "${line}".`);
      await phoneTab(page, "Tasks");
      await page.waitFor(".project-chat-session");
      const rows = await page.evaluate(`JSON.stringify(["Faster product search", "Order export to CSV"].map((title) => {
        const row = [...document.querySelectorAll(".project-chat-session")]
          .find((el) => el.querySelector(".project-chat-session-title")?.textContent?.trim() === title);
        const stand = row?.querySelector(".project-chat-task-stand");
        return [stand?.textContent?.trim() ?? "", stand?.getAttribute("title") ?? ""];
      }))`);
      const expected = JSON.stringify([["Running tests", "Running tests"], ["Waiting for a test slot (3 of 3 in use)", told]]);
      if (rows !== expected) throw new Error(`The two rows read ${rows}.`);
      await onePhonePane(page, ".project-chat-sessions");
    },
  },
  {
    file: "05a-phone-tasks.png",
    ...PHONE,
    async prepare(page) {
      await phoneTab(page, "Tasks");
      await page.waitFor(".project-chat-session");
      await onePhonePane(page, ".project-chat-sessions");
      // Opening a task from the list goes to its conversation when nothing is waiting in Details, and the
      // list can be come back to.
      await openTask(page, "Shipping estimates");
      await page.waitFor(".project-chat-transcript");
      await onePhonePane(page, ".project-chat-shell");
      await phoneTab(page, "Tasks");
      await page.waitFor(".project-chat-session");
    },
  },
  {
    file: "05b-phone-details.png",
    ...PHONE,
    storage: { "meridian.taskDetailsOpen": "0" },
    async prepare(page) {
      await page.waitFor(".project-chat-transcript");
      await phoneTab(page, "Details");
      await page.waitFor("[data-testid='task-review-panel']");
      await onePhonePane(page, ".project-chat-details");
    },
  },
  {
    file: "05c-phone-quick-task.png",
    ...PHONE,
    async prepare(page) {
      await page.waitFor(".project-chat-transcript");
      await phoneTab(page, "Quick Task");
      await page.waitFor(".quick-task-popover .quick-task-input");
      await page.settle();
      // A sheet: as wide as the screen, resting on its bottom edge.
      const off = await page.evaluate(`(() => {
        const box = document.querySelector(".quick-task-popover").getBoundingClientRect();
        return Math.abs(box.left) > 1 || Math.abs(box.right - innerWidth) > 1 || Math.abs(box.bottom - innerHeight) > 1
          ? Math.round(box.left) + "," + Math.round(box.right) + "," + Math.round(box.bottom) : "";
      })()`);
      if (off) throw new Error(`The Quick Task sheet is at left,right,bottom ${off} on a ${PHONE.width}×${PHONE.height} screen.`);
    },
  },
  {
    // The updates button on a phone, pressed with a finger. It is in reach without scrolling to the end of
    // the list, its number is the CLI updates only (new models are the dot), and the list opens as a sheet
    // on top of the screen, as wide as it, resting on the bar, with every button finger-sized.
    file: "05d-phone-updates.png",
    ...PHONE,
    storage: { "meridian.theme": "dusk" },
    async prepare(page) {
      await openPhoneUpdates(page);
      const says = await page.evaluate(`document.querySelector(".project-chat-updates-popover").textContent`);
      for (const words of ["In use by Code.exe. The update waits for a free moment.", "New models", "Mark all seen"]) {
        if (!says.includes(words)) throw new Error(`The sheet does not say "${words}".`);
      }
      // Close answers, and a second tap opens it again.
      await press(page, ".project-chat-updates-close-btn");
      await gone(page, ".project-chat-updates-popover", "The sheet stayed open after Close.");
      await press(page, ".project-chat-updates-btn");
      await page.waitFor(".project-chat-updates-popover .project-chat-updates-item");
      await phoneUpdatesSheet(page);
    },
  },
  {
    // Every button of the sheet answers a finger with something to read: Update shows the update running
    // and then its result, Update when free waits and Cancel says it was cancelled, Recheck says what it
    // found, and Mark all seen takes the new models away and says so.
    file: "05e-phone-updates-actions.png",
    ...PHONE,
    async prepare(page) {
      await openPhoneUpdates(page);
      const sheet = ".project-chat-updates-popover";
      await pressNamed(page, "Update Claude");
      await sheetSays(page, "Updating…");
      finishClaudeUpdate();
      await sheetSays(page, "Updated to 3.4.3");
      await pressNamed(page, "Update when free Codex");
      await sheetSays(page, "Waiting for Code.exe to stop using Codex.");
      await pressNamed(page, "Cancel the Codex update");
      await sheetSays(page, "Codex update cancelled.");
      await pressNamed(page, "Recheck");
      await sheetSays(page, "Checked: 3 CLI updates available.");
      await pressNamed(page, "Mark all seen");
      await sheetSays(page, "2 models marked as seen.");
      const left = await page.evaluate(`JSON.stringify({
        models: Boolean(document.querySelector("${sheet} section[aria-label='New models']")),
        dot: Boolean(document.querySelector(".project-chat-updates-dot")),
        badge: document.querySelector(".project-chat-updates-badge")?.textContent ?? "",
      })`);
      if (left !== JSON.stringify({ models: false, dot: false, badge: "3" })) throw new Error(`After Mark all seen the button and sheet read ${left}.`);
      await phoneUpdatesSheet(page);
    },
  },
  {
    // Settings on a phone is a page of its own: the list of sections fills the screen, with Close at the
    // top and the build stamp after the last row. A row opens its section, Back returns, Close closes.
    file: "05f-phone-settings-list.png",
    ...PHONE,
    async prepare(page) {
      setCliUpdatesScene("available");
      await openPhoneSettings(page);
      const faults = await phoneSettingsFaults(page);
      if (faults.length) throw new Error(`Settings on a phone, the list:\n    ${faults.join("\n    ")}`);
      const list = await page.evaluate(`JSON.stringify({
        rows: [...document.querySelectorAll(".settings-phone-list .settings-nav-item")].map((el) => el.querySelector("span").textContent),
        oneColumn: new Set([...document.querySelectorAll(".settings-phone-list .settings-nav-item")].map((el) => Math.round(el.getBoundingClientRect().left))).size === 1,
        stampLast: document.querySelector(".settings-phone-list").lastElementChild.className === "settings-build",
        title: document.querySelector(".settings-phone-title").textContent,
        back: Boolean(document.querySelector(".settings-phone-back")),
      })`);
      const want = JSON.stringify({
        rows: ["Projects", "Accounts", "Permissions", "Local models", "Review", "Automation", "Appearance", "Updates", "Diagnostics"],
        oneColumn: true, stampLast: true, title: "Settings", back: false,
      });
      if (list !== want) throw new Error(`The Settings list on a phone reads ${list}.`);
      // Into a section and back, then closed from the list.
      await press(page, ".settings-phone-list [data-settings-section='appearance']");
      await page.waitFor(".settings-window-phone[data-phone-view='section'] .settings-appearance");
      if ((await page.evaluate(`document.querySelector(".settings-phone-title").textContent`)) !== "Appearance") throw new Error("The bar does not name the open section.");
      await press(page, ".settings-phone-back");
      await page.waitFor(".settings-window-phone[data-phone-view='list'] .settings-phone-list");
      await press(page, ".settings-close");
      await gone(page, ".settings-window", "Settings stayed open after Close.");
      await openPhoneSettings(page);
    },
  },
  ...[
    ["projects", ".settings-projects"],
    ["accounts", ".account-settings-body"],
    ["permissions", ".settings-permissions"],
    ["local-models", ".settings-local-server"],
    ["review", ".settings-review"],
    ["automation", "[data-testid='settings-automation'] [data-testid='automation-autoReview']"],
    ["appearance", ".settings-appearance"],
    ["updates", ".cli-updates-row"],
    ["diagnostics", ".diagnostics"],
  ].map(([id, ready], index) => ({
    // Every section of Settings as a phone shows it, opened from the list with a finger.
    file: `05${"ghijklmno"[index]}-phone-settings-${id}.png`,
    ...PHONE,
    async prepare(page) {
      setCliUpdatesScene("available");
      setSettingsScene(true);
      await phoneSettingsSection(page, id, ready);
    },
  })),
  {
    // The task list's own controls under a finger: the filters, the View menu, a project's menu from its
    // button, and a held finger on a row in place of a right-click.
    file: "05p-phone-list-menus.png",
    ...PHONE,
    async prepare(page) {
      await phoneTab(page, "Tasks");
      await page.waitFor(".project-chat-session");
      await press(page, ".project-chat-filter-pill:nth-child(3)");
      await phoneOk(page, "the list filtered to Needs you");
      await press(page, ".project-chat-filter-pill:nth-child(1)");
      await press(page, "[aria-label='View options']");
      await page.waitFor(".project-chat-view-menu");
      await phoneOk(page, "the View menu", "05p-view-menu");
      // Its submenus open inside the screen too.
      await page.evaluate(`[...document.querySelectorAll(".project-chat-view-menu button")].find((el) => el.textContent.includes("Grouping"))?.setAttribute("data-review-press", "")`);
      await press(page, "[data-review-press]");
      await phoneOk(page, "the View menu's Grouping list", "05p-view-grouping");
      await press(page, "[aria-label='View options']");
      await press(page, "[aria-label='Orchard actions']");
      await page.waitFor(".ctx-menu [role='menuitem']");
      await phoneOk(page, "a project's menu", "05p-project-menu");
      await closeMenu(page);
      await page.evaluate(`[...document.querySelectorAll(".project-chat-session")][2].setAttribute("data-review-row", "")`);
      if (page.touch) {
        await page.longPress("[data-review-row]");
        await page.waitFor(".ctx-menu [role='menuitem']", 4_000).catch(() => { throw new Error("A held finger on a task row opens no menu: Rename is then out of reach on a phone."); });
      } else {
        await page.rightClick("[data-review-row]");
        await page.waitFor(".ctx-menu [role='menuitem']");
      }
      const items = await page.evaluate(`[...document.querySelectorAll(".ctx-menu [role='menuitem']")].map((el) => el.textContent.trim()).join(", ")`);
      if (!items.includes("Rename") || !items.includes("Close task")) throw new Error(`A task row's menu reads: ${items}.`);
      await phoneOk(page, "a task row's menu");
      // The press that opened the menu did not also open the row: the list is still what shows.
      await onePhonePane(page, ".project-chat-sessions");
    },
  },
  {
    // A new task: its composer and the model picker opened from it.
    file: "05q-phone-new-task.png",
    ...PHONE,
    async prepare(page) {
      await phoneTab(page, "Tasks");
      await page.waitFor(".project-chat-session");
      await press(page, ".project-chat-sessions-head [aria-label='New task']");
      await page.waitFor("[aria-label='New task'] textarea, .project-chat-shell textarea");
      await phoneOk(page, "the new task composer", "05q-new-task");
      await press(page, ".project-chat-shell .chat-model-trigger");
      await page.waitFor(".chat-model-popover, .model-picker, [role='listbox'], .model-row");
      await phoneOk(page, "the model picker");
    },
  },
  {
    // Add project: the dialog and each of its tabs.
    file: "05r-phone-add-project.png",
    ...PHONE,
    async prepare(page) {
      await phoneTab(page, "Tasks");
      await page.waitFor(".project-chat-session");
      await press(page, ".project-chat-add-project-btn");
      await page.waitFor(".project-chat-project-dialog");
      const tabs = await page.evaluate(`document.querySelectorAll(".project-chat-project-dialog [role='tab']").length`);
      const seen = [];
      for (let index = tabs - 1; index >= 0; index -= 1) {
        // Each tab by its place among the tabs, marked for the press, and confirmed to be the one showing.
        await page.evaluate(`(() => {
          document.querySelector("[data-review-press]")?.removeAttribute("data-review-press");
          document.querySelectorAll(".project-chat-project-dialog [role='tab']")[${index}].setAttribute("data-review-press", "");
        })()`);
        await press(page, "[data-review-press]");
        await page.settle();
        seen.push(await page.evaluate(`document.querySelector(".project-chat-project-dialog [role='tab'][aria-selected='true']")?.textContent.trim() ?? ""`));
        await phoneOk(page, `Add project, ${seen.at(-1)}`, `05r-add-project-${index + 1}`);
      }
      if (new Set(seen).size !== tabs) throw new Error(`Add project showed ${seen.join(", ")}: not each of its ${tabs} tabs.`);
    },
  },
  {
    // Terminals, from the title bar.
    file: "05s-phone-terminals.png",
    ...PHONE,
    async prepare(page) {
      await page.waitFor(".project-chat-transcript");
      await page.evaluate(`[...document.querySelectorAll(".meridian-titlebar button")].find((el) => el.textContent.trim() === "Terminals")?.setAttribute("data-review-press", "")`);
      await press(page, "[data-review-press]");
      await page.waitFor(".mc-root");
      await page.settle();
    },
  },
  {
    // The notices at once: an update built and waiting for a restart, a drive nearly full, and the app's
    // own update on offer.
    file: "05t-phone-notices.png",
    ...PHONE,
    scene() { setSettingsScene(true); setPhoneScene({ deploy: true }); },
    async prepare(page) {
      await page.waitFor(".project-chat-transcript");
      await page.waitFor(".deploy-banner");
      await phoneTab(page, "Tasks");
      await phoneOk(page, "the notices over the task list", "05t-notices-tasks");
      await phoneTab(page, "Chat");
    },
  },
  {
    // A new install: no project yet.
    file: "05u-phone-no-projects.png",
    ...PHONE,
    storage: { "meridian.selectedTask": "" },
    scene() { setPhoneScene({ projects: "none" }); },
    async prepare(page) {
      // Nothing to move between yet: one screen that says so and offers the one thing to do.
      await page.waitFor(".project-chat-add-project-btn, .project-chat button");
      const says = await page.evaluate(`document.body.textContent`);
      if (!says.includes("No projects registered yet.")) throw new Error("A phone with no project does not say so.");
    },
  },
  {
    // The project list cannot be read.
    file: "05v-phone-projects-error.png",
    ...PHONE,
    storage: { "meridian.selectedTask": "" },
    scene() { setPhoneScene({ projects: "down" }); },
    async prepare(page) {
      await page.waitFor(".project-chat button");
      const says = await page.evaluate(`document.body.textContent`);
      if (!says.includes("Couldn’t load projects.") && !says.includes("Couldn't load projects.")) throw new Error("A phone whose project list cannot be read does not say so.");
    },
  },
  {
    // A reply with a wide table, a long line of code, a long address and a picture: each stays inside
    // the screen, the table and the code scrolling in their own boxes. A tool call opens under a finger.
    file: "05w-phone-rich-transcript.png",
    ...PHONE,
    storage: { "meridian.taskDetailsOpen": "0" },
    scene() { setPhoneScene({ rich: true }); },
    async prepare(page) {
      await page.waitFor(".project-chat-table-wrap");
      await press(page, ".project-chat-activity-line");
      await phoneOk(page, "an opened tool call", "05w-tool-open");
      const wide = await page.evaluate(`(() => {
        const out = [];
        for (const el of document.querySelectorAll(".project-chat-transcript .project-chat-message, .project-chat-transcript img")) {
          const r = el.getBoundingClientRect();
          if (r.right > innerWidth + 1) out.push((el.className || el.tagName) + " ends at " + Math.round(r.right));
        }
        const table = document.querySelector(".project-chat-table-wrap");
        if (table.getBoundingClientRect().right > innerWidth + 1) out.push("the table is wider than the screen");
        return out.join("; ");
      })()`);
      if (wide) throw new Error(`In the conversation on a phone: ${wide}.`);
      // A picture opens to the size of the screen under a finger, and closes again. (Not pressed on a
      // phone on its side: the strip of conversation left there is shorter than the picture's thumbnail,
      // so its middle, where the harness presses, is out of sight.)
      if ((await page.evaluate(`innerHeight`)) < 420) return;
      await page.evaluate(`document.querySelector(".project-chat-thumb").scrollIntoView({ block: "center" })`);
      await press(page, ".project-chat-thumb");
      await page.waitFor(".project-chat-lightbox-close");
      await phoneOk(page, "an opened picture", "05w-picture-open");
      const big = await page.evaluate(`(() => { const r = document.querySelector(".project-chat-lightbox-close").parentElement.querySelector("img").getBoundingClientRect(); return r.right > innerWidth + 1 || r.bottom > innerHeight + 1 || r.left < -1 || r.top < -1; })()`);
      if (big) throw new Error("An opened picture is larger than the screen.");
      await press(page, ".project-chat-lightbox-close");
      await gone(page, ".project-chat-lightbox-close", "The picture stayed open.");
      await page.evaluate(`document.querySelector(".project-chat-table-wrap").scrollIntoView({ block: "center" })`);
    },
  },
  {
    // A tool asks before it runs a command: the whole request is readable and each answer is a full button.
    file: "05x-phone-approval.png",
    ...PHONE,
    storage: { "meridian.taskDetailsOpen": "0" },
    scene() { setPhoneScene({ permission: true }); },
    async prepare(page) {
      await page.waitFor(".project-chat-approval");
      const says = await page.evaluate(`document.querySelector(".project-chat-approval").textContent`);
      for (const words of ["--reporter=verbose --coverage", "Allow once", "Deny"]) {
        if (!says.includes(words)) throw new Error(`The approval does not show "${words}".`);
      }
    },
  },
  {
    // A reply in progress: Stop is in reach, and a message can still be written to steer it.
    file: "05y-phone-working.png",
    ...PHONE,
    storage: { "meridian.taskDetailsOpen": "0" },
    scene() { setPhoneScene({ working: true }); },
    async prepare(page) {
      await page.waitFor(".project-chat-transcript");
      await page.waitFor(".project-chat-stop-btn");
    },
  },
  {
    // The paperclip on a phone: Gallery, Camera and Files above it, inside the screen.
    file: "05z-phone-attach.png",
    ...PHONE,
    storage: { "meridian.taskDetailsOpen": "0" },
    async prepare(page) {
      await page.waitFor(".project-chat-transcript");
      await page.click(".project-chat-shell button[aria-label='Attach files']");
      await page.waitFor(".chat-attach-menu");
      await page.settle();
      const fault = await page.evaluate(`(() => {
        const menu = document.querySelector(".chat-attach-menu");
        const labels = [...menu.querySelectorAll("[role=menuitem]")].map((el) => el.textContent.trim()).join(", ");
        if (labels !== "Gallery, Camera, Files") return "it lists " + labels;
        const box = menu.getBoundingClientRect();
        const clip = document.querySelector(".project-chat-shell button[aria-label='Attach files']").getBoundingClientRect();
        if (box.left < 0 || box.top < 0 || box.right > innerWidth || box.bottom > clip.top) {
          return "it is at " + [box.left, box.top, box.right, box.bottom].map(Math.round).join(",") + " with the paperclip's top at " + Math.round(clip.top);
        }
        return "";
      })()`);
      if (fault) throw new Error(`The attach menu is wrong on a phone: ${fault}.`);
    },
  },
  {
    // The same menu over the Quick Task sheet: using it, or closing it with Escape, leaves the sheet open.
    file: "05za-phone-quick-task-attach.png",
    ...PHONE,
    async prepare(page) {
      const clip = ".quick-task-popover button[aria-label='Attach files']";
      await page.waitFor(".project-chat-transcript");
      await phoneTab(page, "Quick Task");
      await page.waitFor(".quick-task-popover .quick-task-input");
      await page.click(clip);
      await page.waitFor(".chat-attach-menu");
      const state = () => page.evaluate(`[".quick-task-popover", ".chat-attach-menu"].map((s) => Boolean(document.querySelector(s)?.getClientRects().length)).join()`);
      await page.evaluate(`document.querySelector(".chat-attach-menu [role=menuitem]").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))`);
      await page.settle();
      if (await state() !== "true,true") throw new Error(`A press on the attach menu should leave the Quick Task sheet and the menu open (sheet,menu: ${await state()}).`);
      await page.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))`);
      await page.settle();
      if (await state() !== "true,false") throw new Error(`Escape should close the attach menu and leave the Quick Task sheet open (sheet,menu: ${await state()}).`);
      await page.click(clip);
      await page.waitFor(".chat-attach-menu");
    },
  },
  {
    // The next step of a task, on a phone. Picked from the list, a task whose step is a button in Details
    // opens there, on that button; its conversation says the same in a bar above the message box.
    file: "50-phone-step-needs-review.png",
    ...PHONE,
    storage: STEP_STORAGE,
    async prepare(page) {
      resetStepScene();
      await page.waitFor(".project-chat-transcript");
      await tapTask(page, "Search suggestions");
      await expectArrival(page, "[data-testid='review-run-btn']", "review");
      await tapPhoneTab(page, "Chat");
      await onePhonePane(page, ".project-chat-shell");
      await expectStepBar(page, { kind: "action", words: "Not reviewed · 2 commits", label: "Run Review", tone: "attention", details: true });
      await tapPhoneTab(page, "Tasks");
      await page.waitFor(".project-chat-session");
      await expectBadges(page, { details: true });
      // The task's row says the same words as the bar.
      const row = await page.evaluate(`[...document.querySelectorAll(".project-chat-session")]
        .find((el) => el.querySelector(".project-chat-session-title")?.textContent?.trim() === "Search suggestions")?.textContent ?? ""`);
      if (!row.includes("Not reviewed · 2 commits")) throw new Error(`The task's row reads "${row}".`);
      await tapPhoneTab(page, "Chat");
      // One tap on the bar starts the review: the same request the button in Details makes.
      await page.tap("[data-testid='phone-next-step-action']");
      await page.settle();
      if (postedTo("/project-chat/review/start", "task-search-suggestions") !== 1) throw new Error("A tap on Run Review in the bar did not start one review.");
      await expectStepBar(page, { words: "Not reviewed · 2 commits" });
    },
  },
  {
    // Findings to send: the bar's button drafts them in the message box, which is right under it.
    file: "51-phone-step-findings.png",
    ...PHONE,
    storage: STEP_STORAGE,
    async prepare(page) {
      resetStepScene();
      await page.waitFor(".project-chat-transcript");
      await tapTask(page, "Promo banner");
      await expectArrival(page, "[data-testid='review-lifecycle-send-back-btn']", "review");
      await tapPhoneTab(page, "Chat");
      // Red: the review left blockers open.
      await expectStepBar(page, { kind: "action", words: "Changes requested", label: "Send findings to task", tone: "failed" });
      await page.tap("[data-testid='phone-next-step-action']");
      await page.settle();
      const draft = await page.evaluate(`document.querySelector(".project-chat-shell textarea[aria-label='Message']").value`);
      if (!draft.includes("The banner ignores the end date")) throw new Error(`The message box holds "${draft.slice(0, 120)}".`);
      await onePhonePane(page, ".project-chat-shell");
    },
  },
  {
    // Findings that were sent and not worked on: the turn that carried them failed. The row, the bar and
    // Details say so in amber, with the blocker still counted, and the one step is to send them again.
    file: "64-phone-step-findings-not-worked-on.png",
    ...PHONE,
    storage: STEP_STORAGE,
    async prepare(page) {
      resetStepScene();
      await page.waitFor(".project-chat-transcript");
      await tapTask(page, "Gift card balance");
      await expectArrival(page, "[data-testid='review-lifecycle-send-back-btn']", "review");
      await expectNotWorkedOn(page);
      await tapPhoneTab(page, "Chat");
      await expectStepBar(page, { kind: "action", words: "Stopped · 1 blocker · send again", label: "Send findings again", tone: "attention" });
      await tapPhoneTab(page, "Tasks");
      await page.waitFor(".project-chat-session");
      await expectBadges(page, { details: true });
      await tapPhoneTab(page, "Chat");
      await page.tap("[data-testid='phone-next-step-action']");
      await page.settle();
      const draft = await page.evaluate(`document.querySelector(".project-chat-shell textarea[aria-label='Message']").value`);
      if (!draft.includes("An empty card still says it can be used")) throw new Error(`The message box holds "${draft.slice(0, 120)}".`);
      await onePhonePane(page, ".project-chat-shell");
    },
  },
  {
    // The same task above phone width: the row, the lifecycle line and the Pull Request section agree.
    file: "65-findings-not-worked-on.png",
    async prepare(page) {
      await openTask(page, "Gift card balance");
      await page.waitFor("[data-testid='review-lifecycle-send-back-btn']");
      await page.settle();
      await expectNotWorkedOn(page);
      const row = await page.evaluate(`[...document.querySelectorAll(".project-chat-session")]
        .find((el) => el.querySelector(".project-chat-session-title")?.textContent?.trim() === "Gift card balance")?.textContent ?? ""`);
      if (!row.includes("Stopped · 1 blocker · send again")) throw new Error(`The task's row reads "${row}".`);
    },
  },
  {
    // An approval, with the Pull Request section folded by the person on some earlier task. Arriving in
    // Details shows Ship & Merge at once: the section is open and first, and the saved fold is untouched.
    file: "52-phone-step-approved-details.png",
    ...PHONE,
    storage: { ...STEP_STORAGE, "meridian.rightPanelSections": JSON.stringify({ collapsed: { pr: true }, weights: {} }) },
    async prepare(page) {
      resetStepScene();
      await page.waitFor(".project-chat-transcript");
      await tapTask(page, "Order tracking link");
      await expectArrival(page, "[data-testid='pr-ship-btn']", "pr");
      const saved = await page.evaluate(`localStorage.getItem("meridian.rightPanelSections")`);
      if (!JSON.parse(saved).collapsed.pr) throw new Error("Opening the section for the recommendation changed the saved fold.");
      // Folded again by hand, it stays folded: the button is on the card, and the bar still leads to it in one tap.
      await page.tap("[data-testid='right-rail-toggle-pr']");
      await page.settle();
      if (await page.evaluate(`document.querySelector("[data-testid='right-rail-section-pr']").dataset.collapsed`) !== "true") throw new Error("The section did not fold by hand.");
      await tapPhoneTab(page, "Chat");
      await tapPhoneTab(page, "Details");
      await expectArrival(page, "[data-testid='pr-ship-btn']", "pr", { folded: true });
    },
  },
  {
    file: "53-phone-step-approved.png",
    ...PHONE,
    storage: STEP_STORAGE,
    async prepare(page) {
      resetStepScene();
      await page.waitFor(".project-chat-transcript");
      await tapTask(page, "Order tracking link");
      await expectArrival(page, "[data-testid='pr-ship-btn']", "pr");
      await tapPhoneTab(page, "Chat");
      await expectStepBar(page, { kind: "action", words: "Approved · ready to merge", label: "Ship & Merge", tone: "ready", details: true });
      // The Details control beside the button lands on the same section, and Chat is one tap back.
      await page.tap("[data-testid='phone-next-step-details']");
      await expectArrival(page, "[data-testid='pr-ship-btn']", "pr");
      await tapPhoneTab(page, "Chat");
      await page.tap("[data-testid='phone-next-step-action']");
      await page.settle();
      if (postedTo("/project-chat/pr", "\"merge\":true") !== 1) throw new Error("A tap on Ship & Merge in the bar did not ask for one merge.");
      await expectStepBar(page, { words: "Approved · ready to merge", label: "Ship & Merge" });
    },
  },
  {
    file: "54-phone-step-conflict.png",
    ...PHONE,
    storage: STEP_STORAGE,
    async prepare(page) {
      resetStepScene();
      await page.waitFor(".project-chat-transcript");
      await tapTask(page, "Tax by region");
      await expectArrival(page, "[data-testid='pr-resolve-btn']", "pr");
      await tapPhoneTab(page, "Chat");
      await expectStepBar(page, { kind: "action", words: "PR #240 · conflict", label: "Resolve conflicts", tone: "failed" });
    },
  },
  {
    // A check failed on the approved commit: one tap sends it to the task, and the pull request's own
    // failed checks stay one tap away in Details.
    file: "54b-phone-step-failed-checks.png",
    ...PHONE,
    storage: STEP_STORAGE,
    async prepare(page) {
      resetStepScene();
      await page.waitFor(".project-chat-transcript");
      await tapTask(page, "Free shipping bar");
      await expectArrival(page, "[data-testid='pr-send-checks-btn']", "pr");
      const link = await page.evaluate(`document.querySelector("[data-testid='pr-checks-link']")?.getAttribute("href") ?? ""`);
      if (link !== "https://example.com/orchard/pull/241/checks") throw new Error(`View failed checks leads to "${link}".`);
      await tapPhoneTab(page, "Chat");
      await expectStepBar(page, { kind: "action", words: "PR #241 · checks failed", label: "Send failed checks to task", tone: "failed", details: true });
      await page.tap("[data-testid='phone-next-step-action']");
      await page.settle();
      if (postedTo("/project-chat/pr/checks/send", TASK_STEP_CHECKS) !== 1) throw new Error("A tap on Send failed checks to task in the bar did not send them once.");
      if (postedTo("/project-chat/pr")) throw new Error("Sending the failed checks also asked for a pull request or a merge.");
    },
  },
  {
    // The same step in a wide window: Send failed checks to task is the highlighted control of the Pull
    // Request section, View failed checks stays beside it, and the merge is not offered as the next step.
    file: "54c-send-failed-checks.png",
    async prepare(page) {
      resetStepScene();
      await openTask(page, "Free shipping bar");
      await page.waitFor("[data-testid='task-answer'][data-action='send_failed_checks'] [data-testid='task-answer-primary']:enabled");
      const step = await page.evaluate(`(() => {
        const marked = [...document.querySelectorAll("[data-recommended='true']")].map((el) => el.textContent.trim() + " -> " + (el.getAttribute("href") ?? "button"));
        const link = document.querySelector("[data-testid='pr-checks-link']");
        return {
          line: ${RULE_LINE},
          marked: marked.join(" | "),
          link: link ? link.textContent.trim() + " -> " + link.getAttribute("href") : "missing",
          merge: document.querySelector("[data-testid='pr-merge-btn']")?.className ?? "missing",
        };
      })()`);
      const line = "Recommended: Send failed checks to task. Checks failed on pull request #241: static analysis. Send them to the task: it fixes the cause, the checks run again on the new commit, and the fix is reviewed before it merges.";
      if (step.line !== line) throw new Error(`The recommendation reads "${step.line}".`);
      if (step.marked !== "Send failed checks to task -> button") throw new Error(`The highlighted control is "${step.marked}".`);
      if (step.link !== "View failed checks -> https://example.com/orchard/pull/241/checks") throw new Error(`The checks link is "${step.link}".`);
      if (step.merge !== "project-chat-pill-btn") throw new Error(`The merge button is "${step.merge}".`);
      await page.click("[data-testid='task-answer-primary']");
      await page.settle();
      if (postedTo("/project-chat/pr/checks/send", TASK_STEP_CHECKS) !== 1) throw new Error("Send failed checks to task did not send them once.");
    },
  },
  {
    // A failed check comes before the approval in the Pull Request section, and Merge PR asks before it
    // merges over it: the check and the commit are named, and going back is the safe answer.
    file: "54d-merge-over-failed-check.png",
    async prepare(page) {
      resetStepScene();
      await openTask(page, "Free shipping bar");
      await page.waitFor("[data-testid='pr-checks-line']");
      const seen = await page.evaluate(`(() => {
        const row = document.querySelector(".project-chat-pr-review-row");
        return {
          line: document.querySelector("[data-testid='pr-checks-line']")?.textContent ?? "",
          first: row?.firstElementChild?.getAttribute("data-testid") ?? "",
          pill: document.querySelector("[data-testid='pr-checks-pill']")?.textContent?.trim() ?? "",
          outranked: document.querySelector("[data-testid='pr-review-pill']")?.getAttribute("data-outranked") ?? "",
          merge: document.querySelector("[data-testid='pr-merge-btn']")?.className ?? "missing",
        };
      })()`);
      const short = REVIEW_RUN.commitSha.slice(0, 7);
      if (seen.line !== `Checks failed on commit ${short}: static analysis.`) throw new Error(`The checks line reads "${seen.line}".`);
      if (seen.first !== "pr-checks-pill" || seen.pill !== "Check failed") throw new Error(`The badge row starts with "${seen.first}" reading "${seen.pill}".`);
      if (seen.outranked !== "true") throw new Error("The approval badge still reads as ready beside a failed check.");
      if (seen.merge !== "project-chat-pill-btn") throw new Error(`The merge button is "${seen.merge}".`);
      await page.click("[data-testid='task-answer-alt'][data-step='merge_anyway']");
      await page.waitFor("[role='alertdialog']");
      const asked = await page.evaluate(`document.querySelector("[role='alertdialog']")?.textContent ?? ""`);
      if (!asked.includes("A check failed") || !asked.includes("static analysis") || !asked.includes(short)) throw new Error(`The question reads "${asked}".`);
      if (postedTo("/project-chat/pr")) throw new Error("Merge PR merged over a failed check without asking.");
    },
  },
  {
    // Checks still running on the approved commit: the section says so, the advice is to wait, and
    // nothing is highlighted to press.
    file: "54e-checks-running.png",
    async prepare(page) {
      resetStepScene();
      await openTask(page, "Store pickup");
      await page.waitFor("[data-testid='pr-checks-line']");
      const seen = await page.evaluate(`(() => ({
        line: document.querySelector("[data-testid='pr-checks-line']")?.textContent ?? "",
        advice: ${RULE_LINE},
        marked: document.querySelectorAll(".project-chat-details [data-recommended='true']").length,
        merge: document.querySelector("[data-testid='pr-merge-btn']")?.className ?? "missing",
        row: [...document.querySelectorAll(".project-chat-session")].find((el) => el.querySelector(".project-chat-session-title")?.textContent?.trim() === "Store pickup")?.textContent ?? "",
      }))()`);
      const short = REVIEW_RUN.commitSha.slice(0, 7);
      if (seen.line !== `Checks are still running on commit ${short}.`) throw new Error(`The checks line reads "${seen.line}".`);
      if (seen.advice !== `Recommended: Wait for the checks. Checks are still running on commit ${short}. Merge when they have passed.`) throw new Error(`The recommendation reads "${seen.advice}".`);
      if (seen.marked !== 0) throw new Error("A button is highlighted while the checks are still running.");
      if (seen.merge !== "project-chat-pill-btn") throw new Error(`The merge button is "${seen.merge}".`);
      if (!seen.row.includes("PR #242 · checks running")) throw new Error(`The task's row reads "${seen.row}".`);
    },
  },
  {
    // A task that is only waiting for its checks needs nobody: its row is in Working, not in Needs you,
    // and keeps its amber words. Asking for the merge changes the words, not the group.
    file: "54w-checks-running-in-working.png",
    storage: { "meridian.taskSidebarGroupBy": "status" },
    async prepare(page) {
      resetStepScene();
      await openTask(page, "Store pickup");
      await page.waitFor("[data-testid='pr-checks-line']");
      await expectWaitingRow(page, "Store pickup", "PR #242 · checks running");
      await page.click("[data-testid='task-answer-alt'][data-step='merge_now']");
      await page.waitFor("[role='alertdialog']");
      await page.evaluate(`[...document.querySelectorAll("[role='alertdialog'] button")].find((el) => el.textContent.trim() === "Merge when checks pass").click()`);
      await page.waitFor("[data-testid='pr-merge-waiting']");
      await page.settle();
      await expectWaitingRow(page, "Store pickup", "PR #242 · waiting for checks");
    },
  },
  {
    // The same on a phone: the row is in Working, the bar says the words with nothing to press, Details
    // has no dot, and the Tasks badge is the list's Needs you count, which leaves the task out.
    file: "54x-phone-checks-running.png",
    ...PHONE,
    storage: { ...STEP_STORAGE, "meridian.taskSidebarGroupBy": "status" },
    async prepare(page) {
      resetStepScene();
      await page.waitFor(".project-chat-transcript");
      await tapTask(page, "Store pickup");
      await tapPhoneTab(page, "Chat");
      await onePhonePane(page, ".project-chat-shell");
      await expectStepBar(page, { kind: "quiet", words: "PR #242 · checks running", tone: "attention", label: "", details: false, spinner: false });
      await page.snap("54x-phone-checks-running-bar");
      await tapPhoneTab(page, "Tasks");
      await page.waitFor(".project-chat-session");
      await expectBadges(page, { details: false });
      await expectWaitingRow(page, "Store pickup", "PR #242 · checks running");
    },
  },
  {
    // Merge PR while the checks run asks with three answers: merging when they pass is the one offered
    // first, merging over them stays possible, and going back does nothing.
    file: "54h-merge-when-checks-pass.png",
    async prepare(page) {
      resetStepScene();
      await openTask(page, "Store pickup");
      await page.waitFor("[data-testid='pr-checks-line']");
      await page.click("[data-testid='task-answer-alt'][data-step='merge_now']");
      await page.waitFor("[role='alertdialog']");
      const asked = await page.evaluate(`(() => {
        const dialog = document.querySelector("[role='alertdialog']");
        return { buttons: [...dialog.querySelectorAll("button")].map((el) => el.textContent.trim()), focused: document.activeElement?.textContent?.trim() ?? "" };
      })()`);
      for (const want of ["Merge when checks pass", "Merge anyway", "Go back"]) {
        if (!asked.buttons.includes(want)) throw new Error(`The question offers ${JSON.stringify(asked.buttons)}, without "${want}".`);
      }
      if (asked.focused !== "Merge when checks pass") throw new Error(`The focused answer is "${asked.focused}".`);
      if (postedTo("/project-chat/pr")) throw new Error("Merge PR merged over running checks without asking.");
    },
  },
  {
    // The merge was asked for and waits: the section and the row say "Waiting for checks", nothing is
    // highlighted to press, the approval is not a plain green, and Cancel is beside the line.
    file: "54i-merge-waiting-for-checks.png",
    async prepare(page) {
      resetStepScene();
      await openTask(page, "Store pickup");
      await page.waitFor("[data-testid='pr-checks-line']");
      await page.click("[data-testid='task-answer-alt'][data-step='merge_now']");
      await page.waitFor("[role='alertdialog']");
      await page.evaluate(`[...document.querySelectorAll("[role='alertdialog'] button")].find((el) => el.textContent.trim() === "Merge when checks pass").click()`);
      await page.waitFor("[data-testid='pr-merge-waiting']");
      await page.settle();
      if (postedTo("/project-chat/pr", "\"merge\":true") !== 1 || postedTo("/project-chat/pr", "overChecks")) throw new Error("Merge when checks pass did not ask for one merge that waits.");
      const seen = await page.evaluate(`(() => ({
        line: document.querySelector("[data-testid='pr-merge-waiting'] span")?.textContent ?? "",
        cancel: document.querySelector("[data-testid='pr-merge-waiting-cancel']")?.textContent?.trim() ?? "",
        badges: document.querySelector(".project-chat-pr-review-row")?.textContent ?? "",
        outranked: document.querySelector("[data-testid='pr-review-pill']")?.getAttribute("data-outranked") ?? "",
        marked: document.querySelectorAll(".project-chat-details [data-recommended='true']").length,
        row: [...document.querySelectorAll(".project-chat-session")].find((el) => el.querySelector(".project-chat-session-title")?.textContent?.trim() === "Store pickup")?.textContent ?? "",
      }))()`);
      if (seen.line !== "Waiting for checks. Meridian merges pull request #242 when they pass; nothing is needed from you.") throw new Error(`The waiting line reads "${seen.line}".`);
      if (seen.cancel !== "Cancel") throw new Error(`The cancel button reads "${seen.cancel}".`);
      if (!seen.badges.includes("Waiting for checks")) throw new Error(`The badges read "${seen.badges}".`);
      if (seen.outranked !== "true") throw new Error("The approval badge reads as ready while the merge waits for checks.");
      if (seen.marked !== 0) throw new Error("A button is highlighted while the merge waits for checks.");
      if (!seen.row.includes("PR #242 · waiting for checks")) throw new Error(`The task's row reads "${seen.row}".`);
    },
  },
  {
    // No checks ran on an approved pull request: the card says so and its one button is the merge.
    file: "54z-no-checks-ran.png",
    async prepare(page) {
      resetStepScene();
      stepScene.noChecks = true;
      await openTask(page, "Store pickup");
      await page.waitFor("[data-testid='task-answer']");
      await page.settle();
      const seen = await page.evaluate(`(() => ({
        card: document.querySelector("[data-testid='task-answer']")?.textContent ?? "",
        marked: [...document.querySelectorAll(".project-chat-details [data-recommended='true']")].map((el) => el.textContent.trim()),
        row: [...document.querySelectorAll(".project-chat-session")].find((el) => el.querySelector(".project-chat-session-title")?.textContent?.trim() === "Store pickup")?.textContent ?? "",
      }))()`);
      if (!seen.card.includes("No checks ran on pull request #242, so Meridian did not merge it.")) throw new Error(`The card reads "${seen.card}".`);
      if (!seen.card.includes("Merge PR")) throw new Error(`The card offers no merge: "${seen.card}".`);
      if (!seen.row.includes("No checks ran")) throw new Error(`The task's row reads "${seen.row}".`);
    },
  },
  {
    // The same wait on a phone: Details says it, with Cancel, and the page does not scroll sideways.
    file: "54j-phone-merge-waiting.png",
    ...PHONE,
    storage: STEP_STORAGE,
    async prepare(page) {
      resetStepScene();
      stepScene.mergeWaiting = true;
      await page.waitFor(".project-chat-transcript");
      await tapTask(page, "Store pickup");
      await tapPhoneTab(page, "Details");
      await page.waitFor("[data-testid='pr-merge-waiting']");
      const seen = await page.evaluate(`(() => ({
        said: document.querySelector("[data-testid='pr-merge-waiting']")?.textContent ?? "",
        badges: document.querySelector(".project-chat-pr-review-row")?.textContent ?? "",
        wide: document.documentElement.scrollWidth > innerWidth,
      }))()`);
      if (!seen.said.includes("Waiting for checks") || !seen.said.includes("Cancel")) throw new Error(`The waiting line reads "${seen.said}".`);
      if (!seen.badges.includes("Waiting for checks")) throw new Error(`The badges read "${seen.badges}".`);
      if (seen.wide) throw new Error("The waiting line makes the page scroll sideways.");
    },
  },
  {
    // A task whose failed check fails on the base branch too waits for the base: its row is in Working and
    // says what it waits on, nothing is highlighted, and Merge PR stays for a person who decides otherwise.
    // The base has failed past the limit, so the project says so once, above the list, with one button.
    file: "54y-waiting-on-base.png",
    storage: { "meridian.taskSidebarGroupBy": "status" },
    async prepare(page) {
      resetStepScene();
      stepScene.baseWaiting = true;
      await openTask(page, "Free shipping bar");
      await page.waitFor("[data-testid='pr-checks-on-base']");
      await page.waitFor("[data-testid='base-trouble']");
      await expectWaitingRow(page, "Free shipping bar", "PR #241 · waiting on main");
      const seen = await page.evaluate(`(() => ({
        advice: ${RULE_LINE},
        card: ["needed", "happened", "after"].map((part) => document.querySelector("[data-testid='task-answer-" + part + "']")?.textContent?.trim() ?? "").join(" "),
        pill: document.querySelector("[data-testid='pr-checks-pill']")?.textContent?.trim() ?? "",
        pillState: document.querySelector("[data-testid='pr-checks-pill']")?.getAttribute("data-state") ?? "",
        line: document.querySelector("[data-testid='pr-checks-line']")?.textContent ?? "",
        marked: document.querySelectorAll(".project-chat-details [data-recommended='true']").length,
        send: Boolean(document.querySelector("[data-testid='pr-send-checks-btn']")),
        merge: Boolean(document.querySelector("[data-testid='pr-merge-btn']")),
        notices: [...document.querySelectorAll("[data-testid='base-trouble']")].map((el) => el.querySelector("span")?.textContent ?? ""),
        button: document.querySelector("[data-testid='base-trouble-fix']")?.textContent?.trim() ?? "",
        wide: document.documentElement.scrollWidth > window.innerWidth + 1,
      }))()`);
      const reason = "Checks failed on pull request #241: static analysis. The same failure is on main, so it is not this change. Nothing is needed from you: Meridian watches main and carries on when its checks pass. To merge now, press Merge PR and choose Merge anyway.";
      if (seen.advice !== `Recommended: Wait for main. ${reason}`) throw new Error(`The recommendation reads "${seen.advice}".`);
      if (seen.card !== "Nothing needed from you. The check “static analysis” failed on this pull request, and it fails on main as well, so it is not this change. Meridian watches main and carries on by itself when its checks pass.") throw new Error(`The card reads "${seen.card}".`);
      if (seen.pill !== "Waiting on main" || seen.pillState !== "running") throw new Error(`The badge reads "${seen.pill}" (${seen.pillState}).`);
      if (!seen.line.includes("Already failing on main: static analysis. Meridian is waiting for main to pass and then carries on; nothing is needed from you.")) throw new Error(`The checks line reads "${seen.line}".`);
      if (seen.marked !== 0) throw new Error("A button is highlighted while the task waits for the base branch.");
      if (seen.send) throw new Error("Send failed checks to task is offered for a check that fails on the base branch.");
      if (!seen.merge) throw new Error("Merge PR is missing: a person can still choose to merge anyway.");
      // Once for the project, however many tasks wait.
      if (seen.notices.length !== 1 || seen.notices[0] !== "main is failing in Orchard: the check “static analysis” has failed there for over half an hour. 1 task is waiting for it and carries on by itself when it passes.") throw new Error(`The project's notice reads ${JSON.stringify(seen.notices)}.`);
      if (seen.button !== "Start a task to fix it") throw new Error(`The notice's button reads "${seen.button}".`);
      if (seen.wide) throw new Error("The notice makes the page scroll sideways.");
      await page.snap("54y-waiting-on-base-details");
      // The button starts nothing: it opens Quick Task with the brief, for the person to read and send.
      await page.click("[data-testid='base-trouble-fix']");
      await page.waitFor("textarea.quick-task-input");
      await page.settle();
      const brief = await page.evaluate(`document.querySelector("textarea.quick-task-input")?.value ?? ""`);
      if (!brief.startsWith("On the base branch main of this project, the check “static analysis” keeps failing, and 1 task is waiting for main to pass before merging.")) throw new Error(`The prepared brief reads "${brief.slice(0, 160)}".`);
      if (postedTo("/project-chat/session/create") !== 0) throw new Error("Pressing the notice's button started a task.");
    },
  },
  {
    // A check that fails on the base branch too is not the task's to fix: the section says where it fails,
    // sending it to the task is not offered, and the step is to look, with Merge PR still there.
    file: "54k-check-fails-on-base.png",
    async prepare(page) {
      resetStepScene();
      stepScene.checksOnBase = true;
      await openTask(page, "Free shipping bar");
      await page.waitFor("[data-testid='pr-checks-on-base']");
      const seen = await page.evaluate(`(() => ({
        line: document.querySelector("[data-testid='pr-checks-line']")?.textContent ?? "",
        advice: ${RULE_LINE},
        marked: [...document.querySelectorAll(".project-chat-details [data-recommended='true']")].map((el) => el.textContent.trim()).join(" | "),
        send: Boolean(document.querySelector("[data-testid='pr-send-checks-btn']")),
        merge: Boolean(document.querySelector("[data-testid='pr-merge-btn']")),
      }))()`);
      const short = REVIEW_RUN.commitSha.slice(0, 7);
      if (seen.line !== `Checks failed on commit ${short}: static analysis. Already failing on main: static analysis.`) throw new Error(`The checks line reads "${seen.line}".`);
      if (seen.advice !== "Recommended: View failed checks. Checks failed on pull request #241: static analysis. The same failure is on main, so it is not this task's to fix and was not sent to it. Merge anyway, or merge once main is fixed and the checks pass here.") throw new Error(`The recommendation reads "${seen.advice}".`);
      if (seen.marked !== "View failed checks") throw new Error(`The highlighted control is "${seen.marked}".`);
      if (seen.send) throw new Error("Send failed checks to task is offered for a check that fails on the base branch.");
      if (!seen.merge) throw new Error("Merge PR is gone.");
    },
  },
  {
    // A merge GitHub refused because it had not caught up: said in Meridian's words with the next step,
    // GitHub's own sentence under it, and the same few words in the task's row.
    file: "54f-merge-refused.png",
    async prepare(page) {
      resetStepScene();
      await openTask(page, "Reorder button");
      await page.waitFor("[data-testid='pr-merge-refusal']");
      const seen = await page.evaluate(`(() => ({
        kind: document.querySelector("[data-testid='pr-merge-refusal']")?.getAttribute("data-kind") ?? "",
        next: document.querySelector("[data-testid='pr-merge-refusal-next']")?.textContent ?? "",
        github: document.querySelector("[data-testid='pr-merge-refusal-github']")?.textContent ?? "",
        shown: document.querySelector(".project-chat-details")?.textContent ?? "",
        row: [...document.querySelectorAll(".project-chat-session")].find((el) => el.querySelector(".project-chat-session-title")?.textContent?.trim() === "Reorder button")?.textContent ?? "",
      }))()`);
      if (seen.kind !== "base_modified") throw new Error(`The refusal is read as "${seen.kind}".`);
      if (seen.next !== "Nothing is wrong with the pull request. Press Merge PR again.") throw new Error(`The next step reads "${seen.next}".`);
      if (seen.github !== "GitHub said: “Base branch was modified. Review and try the merge again.”") throw new Error(`GitHub's words read "${seen.github}".`);
      if (/GraphQL|mergePullRequest|Merge failed/.test(seen.shown)) throw new Error("Details shows the raw refusal.");
      if (!seen.row.includes("PR #243 · not merged · try again")) throw new Error(`The task's row reads "${seen.row}".`);
    },
  },
  {
    // The same refusal on a phone: Details opens at the Pull Request section with the explanation.
    file: "54g-phone-merge-refused.png",
    ...PHONE,
    storage: STEP_STORAGE,
    async prepare(page) {
      resetStepScene();
      await page.waitFor(".project-chat-transcript");
      await tapTask(page, "Reorder button");
      await expectArrival(page, "[data-testid='pr-merge-btn']", "pr");
      const seen = await page.evaluate(`(() => ({
        said: document.querySelector("[data-testid='pr-merge-refusal']")?.textContent ?? "",
        wide: document.documentElement.scrollWidth > innerWidth,
      }))()`);
      if (!seen.said.includes("Pull request #243 was not merged") || !seen.said.includes("Press Merge PR again.")) throw new Error(`The refusal reads "${seen.said}".`);
      if (/GraphQL|mergePullRequest/.test(seen.said)) throw new Error("The phone shows the raw refusal.");
      if (seen.wide) throw new Error("The refusal makes the page scroll sideways.");
    },
  },
  {
    // A decision has several choices, so the bar's button opens Details at the decision card.
    file: "55-phone-step-decision.png",
    ...PHONE,
    storage: STEP_STORAGE,
    async prepare(page) {
      resetStepScene();
      await page.waitFor(".project-chat-transcript");
      await tapTask(page, "Checkout: Cart API");
      await page.waitFor("[data-testid='task-answer'][data-step='decide']");
      await onePhonePane(page, ".project-chat-details");
      await tapPhoneTab(page, "Chat");
      await expectStepBar(page, { kind: "details", label: "Decide", tone: "failed", details: false });
      await page.tap("[data-testid='phone-next-step-action']");
      await page.waitFor("[data-testid='task-answer'][data-step='decide']");
      await onePhonePane(page, ".project-chat-details");
      const fault = await page.evaluate(`(() => {
        const bar = (document.querySelector(".phone-pane-bar").getClientRects().length ? document.querySelector(".phone-pane-bar").getBoundingClientRect() : { top: innerHeight, bottom: innerHeight, height: 0 }).top;
        const first = document.querySelector("[data-testid='task-answer-primary']").getBoundingClientRect();
        if (first.top < 0 || first.bottom > bar) return "its first choice is not on screen on arrival";
        // Every choice is reached by scrolling the page, never cut off inside a box of its own.
        const card = document.querySelector(".task-answer");
        if (card.scrollHeight > card.clientHeight + 1) return "the card scrolls inside itself";
        const last = document.querySelector("[data-testid='task-answer-alt'][data-step='stop_rethink']");
        last.scrollIntoView({ block: "nearest" });
        const box = last.getBoundingClientRect();
        const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        if (box.bottom > bar + 1 || !last.contains(top)) return "its last choice cannot be brought on screen";
        return "";
      })()`);
      if (fault) throw new Error(`The decision card on a phone: ${fault}.`);
      await page.evaluate(`document.querySelector(".project-chat-details-body").scrollTo(0, 0)`);
      await page.settle();
    },
  },
  {
    // The task asked something: it opens on its conversation, and the bar's button puts the cursor in the message box.
    file: "56-phone-step-waiting.png",
    ...PHONE,
    storage: STEP_STORAGE,
    async prepare(page) {
      resetStepScene();
      await page.waitFor(".project-chat-transcript");
      await tapTask(page, "Shipping estimates");
      await onePhonePane(page, ".project-chat-shell");
      await expectStepBar(page, { kind: "chat", words: "Waiting for your answer", detail: "Which carrier's rates should the estimate use?", label: "Reply", details: true });
      // Its row in the list says the same.
      await tapPhoneTab(page, "Tasks");
      await page.waitFor(".project-chat-session");
      const row = await page.evaluate(`[...document.querySelectorAll(".project-chat-session")]
        .find((el) => el.querySelector(".project-chat-session-title")?.textContent?.trim() === "Shipping estimates")?.querySelector(".project-chat-task-stand")?.textContent?.trim() ?? ""`);
      if (row !== "Waiting for your answer") throw new Error(`The waiting task's row reads "${row}".`);
      await tapPhoneTab(page, "Chat");
      if (await page.evaluate(`Boolean(document.querySelector("[data-testid='phone-badge-details']"))`)) throw new Error("Details has a badge for a step that is in the conversation.");
      await page.tap("[data-testid='phone-next-step-action']");
      if (!(await page.evaluate(`document.activeElement?.matches(".project-chat-shell textarea")`))) throw new Error("Reply did not put the cursor in the message box.");
      await page.evaluate(`document.activeElement.blur()`);
    },
  },
  {
    // A review is running: said quietly, with nothing to press.
    file: "57-phone-step-reviewing.png",
    ...PHONE,
    storage: STEP_STORAGE,
    async prepare(page) {
      resetStepScene();
      await page.waitFor(".project-chat-transcript");
      await tapTask(page, "Barcode scanner");
      await onePhonePane(page, ".project-chat-shell");
      await expectStepBar(page, { kind: "quiet", words: "Reviewing…", label: "", details: false, tone: "active" });
    },
  },
  {
    // The keyboard is up, so the screen is shorter: the bar is one line and the message box keeps its room.
    file: "58-phone-step-keyboard.png",
    ...PHONE,
    // The keyboard up on a phone held upright: on its side there is no height left to take away.
    upright: true,
    storage: STEP_STORAGE,
    async prepare(page) {
      resetStepScene();
      await page.waitFor(".project-chat-transcript");
      await tapTask(page, "Order tracking link");
      await tapPhoneTab(page, "Chat");
      const tall = await expectStepBar(page, { compact: false });
      await page.tap(".project-chat-shell textarea[aria-label='Message']");
      const size = await page.evaluate(`({ width: innerWidth, height: innerHeight })`);
      await page.viewport(size.width, size.height - 330);
      const short = await expectStepBar(page, { compact: true, words: "Approved · ready to merge", label: "Ship & Merge" });
      if (short.height > 56 || short.height >= tall.height) throw new Error(`With the keyboard up the bar is ${short.height} px high (${tall.height} px without).`);
    },
  },
  {
    // A review finishes while the person is typing: nothing moves under them. The bar and the badge say it.
    file: "59-phone-step-review-done-typing.png",
    ...PHONE,
    storage: STEP_STORAGE,
    async prepare(page) {
      resetStepScene();
      await page.waitFor(".project-chat-transcript");
      await tapTask(page, "Barcode scanner");
      await expectStepBar(page, { kind: "quiet", words: "Reviewing…" });
      await typeMessage(page, "Also read the code from a photo");
      stepScene.reviewFinished = true;
      await page.waitFor("[data-testid='phone-next-step-action']");
      await onePhonePane(page, ".project-chat-shell");
      await expectStepBar(page, { kind: "action", words: "Approved · ready to merge", label: "Ship & Merge" });
      if (!(await page.evaluate(`Boolean(document.querySelector("[data-testid='phone-badge-details']"))`))) throw new Error("Details has no badge for the finished review.");
      // Once per event: with the message box emptied the pane still does not change for that review.
      await typeMessage(page, "");
      await new Promise((done) => setTimeout(done, 5000));
      await onePhonePane(page, ".project-chat-shell");
      await typeMessage(page, "Also read the code from a photo");
    },
  },
  {
    // A review finishes while its conversation is only being looked at: Details is shown, at the result.
    file: "60-phone-step-review-done.png",
    ...PHONE,
    // Measures where the button lands in a pane of an upright phone's height.
    upright: true,
    storage: STEP_STORAGE,
    async prepare(page) {
      resetStepScene();
      await page.waitFor(".project-chat-transcript");
      await tapTask(page, "Barcode scanner");
      await expectStepBar(page, { kind: "quiet", words: "Reviewing…" });
      // The finger is off the screen for a moment before the review ends.
      await new Promise((done) => setTimeout(done, 1200));
      stepScene.reviewFinished = true;
      await page.waitFor(".project-chat-workspace[data-phone-pane='details']");
      await expectArrival(page, "[data-testid='pr-ship-btn']", "pr");
      const told = await page.evaluate(`document.querySelector("[data-testid='phone-announcement']").textContent`);
      if (!told.includes("Review finished")) throw new Error(`The switch was announced as "${told}".`);
      // Gone back to the conversation, the person is left there: the same review does not switch again.
      await tapPhoneTab(page, "Chat");
      await new Promise((done) => setTimeout(done, 5000));
      await onePhonePane(page, ".project-chat-shell");
      await expectStepBar(page, { kind: "action", label: "Ship & Merge" });
    },
  },
  {
    // A pull request that becomes conflicted while its conversation is on screen switches to Details too.
    file: "61-phone-step-conflict-arrives.png",
    ...PHONE,
    storage: STEP_STORAGE,
    async prepare(page) {
      resetStepScene();
      await page.waitFor(".project-chat-transcript");
      await tapTask(page, "Order tracking link");
      await tapPhoneTab(page, "Chat");
      await expectStepBar(page, { label: "Ship & Merge" });
      await new Promise((done) => setTimeout(done, 1200));
      stepScene.conflicted = true;
      await page.waitFor(".project-chat-workspace[data-phone-pane='details']");
      await page.waitFor("[data-testid='task-answer-primary']");
      await onePhonePane(page, ".project-chat-details");
    },
  },
  {
    // Several tasks one after another on one page, as a person goes through a list: each opens where its
    // step is, and the bar's own Details button still leads to Details after the tasks before it.
    file: "63-phone-step-several-tasks.png",
    ...PHONE,
    storage: {},
    async prepare(page) {
      await page.waitFor(".project-chat-transcript");
      await tapTask(page, "Search suggestions");
      await expectArrival(page, "[data-testid='review-run-btn']", "review");
      await tapPhoneTab(page, "Chat");
      await expectStepBar(page, { label: "Run Review" });
      await tapTask(page, "Promo banner");
      await expectArrival(page, "[data-testid='review-lifecycle-send-back-btn']", "review");
      await tapPhoneTab(page, "Chat");
      await page.tap("[data-testid='phone-next-step-action']");
      await page.settle();
      await tapTask(page, "Order tracking link");
      await expectArrival(page, "[data-testid='pr-ship-btn']", "pr");
      await tapPhoneTab(page, "Chat");
      await expectStepBar(page, { label: "Ship & Merge" });
      await page.tap("[data-testid='phone-next-step-details']");
      await expectArrival(page, "[data-testid='pr-ship-btn']", "pr");
    },
  },
  {
    // Above phone width too: the recommended button is never inside a folded section. Pull Request was
    // folded on some earlier task; an approved task shows it open, and the saved fold is left as it was.
    file: "62-details-recommended-section-open.png",
    storage: { "meridian.rightPanelSections": JSON.stringify({ collapsed: { pr: true, review: true }, weights: {} }) },
    async prepare(page) {
      await openTask(page, "Order tracking link");
      await page.waitFor("[data-testid='task-answer-primary']");
      await page.settle();
      const seen = await page.evaluate(`(() => {
        const box = document.querySelector("[data-testid='task-answer-primary']").getBoundingClientRect();
        return {
          shown: box.height > 0 && box.top >= 0 && box.bottom <= innerHeight,
          pr: document.querySelector("[data-testid='right-rail-section-pr']").dataset.collapsed,
          review: document.querySelector("[data-testid='right-rail-section-review']").dataset.collapsed,
          saved: localStorage.getItem("meridian.rightPanelSections"),
          bar: document.querySelector("[data-testid='phone-next-step']")?.getClientRects().length ?? 0,
        };
      })()`);
      if (!seen.shown || seen.pr !== "false") throw new Error("Ship & Merge is inside a folded Pull Request section.");
      if (seen.review !== "true") throw new Error("A section with nothing recommended in it was opened.");
      if (!JSON.parse(seen.saved).collapsed.pr) throw new Error("The saved fold was changed.");
      if (seen.bar) throw new Error("The phone's next-step bar shows above phone width.");
    },
  },
  {
    file: "06-task-night-circuit.png",
    storage: { "meridian.theme": "night-circuit" },
    async prepare(page) {
      await page.waitFor("[data-testid='visual-proof-shot-0'] img");
    },
  },
  {
    file: "07-quick-task.png",
    async prepare(page) {
      await page.waitFor(".project-chat-transcript");
      // Opened the way a person would from inside a task: the shortcut, which targets the active project.
      await page.evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "q", ctrlKey: true, bubbles: true, cancelable: true }))`);
      await page.waitFor(".quick-task-popover .chat-model-trigger");
      // The first pointer event of a sidebar pin change must not dismiss the open composer.
      await page.evaluate(`document.querySelector("[data-project-order-control][aria-pressed]").dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true })
      )`);
      await page.waitFor(".quick-task-popover .quick-task-input");
      await page.evaluate(`(() => {
        const box = document.querySelector(".quick-task-input");
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, "The order summary total wraps onto two lines on a narrow screen. Keep it on one.");
        box.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
    },
  },
  {
    file: "08-right-click-menu.png",
    storage: { "meridian.theme": "night-circuit" },
    async prepare(page) {
      // A right-click on a code block in a reply: the themed menu, most specific item first.
      await page.rightClick(".project-chat-codeblock pre");
      await page.waitFor(".ctx-menu [role='menuitem']");
    },
  },
  {
    // A parallel wave in flight: the pill on the row and on the track, the running steps, and the wave's notice.
    file: "09-plan-parallel-wave.png",
    width: 1040,
    height: 560,
    storage: { "meridian.taskDetailsOpen": "0" },
    async prepare(page) {
      await openTask(page, "Wishlist with sharing");
      await page.waitFor(".plan-track-pill[data-parallel]");
      await page.click(".plan-track-toggle");
      await page.waitFor(".plan-track-steps .project-chat-task-spinner");
      await page.waitFor(".project-chat-record[data-status='started']");
      await page.click(".project-chat-task:has(.project-chat-plan-badge[data-parallel]) .project-chat-plan-toggle");
      await page.waitFor(".project-chat-plan-drawer .project-chat-task-spinner");
      // Neither pill is taller than a plain one, and both say in words what they count.
      const pills = await page.evaluate(`(() => {
        const height = (el) => el.getBoundingClientRect().height;
        const badges = [...document.querySelectorAll(".project-chat-plan-badge")];
        const wave = badges.find((el) => el.dataset.parallel);
        const plain = badges.find((el) => !el.dataset.parallel);
        return { wave: height(wave), plain: height(plain), label: wave.getAttribute("aria-label"), track: document.querySelector(".plan-track-pill").title };
      })()`);
      if (pills.wave > pills.plain + 0.5) throw new Error(`The parallel pill is ${pills.wave}px tall; a plain one is ${pills.plain}px.`);
      const words = "3 running in parallel · 0 of 4 done";
      if (pills.label !== words || pills.track !== words) throw new Error(`The parallel pill reads "${pills.label}" / "${pills.track}".`);
    },
  },
  {
    file: "phone-plan-recovery.png",
    ...PHONE,
    storage: STEP_STORAGE,
    async prepare(page) {
      await page.waitFor(".project-chat-transcript");
      await tapTask(page, "Coupons at checkout");
      await expectStepBar(page, { kind: "action", label: "Retry step", details: true });
      await expectOneRetry(page);
    },
  },
  {
    // A plan with a step that failed: the card has the one Retry, the track and Pull Request keep the other two
    // answers, and Details says the branch is short a step.
    file: "10-plan-incomplete.png",
    async prepare(page) {
      await openTask(page, "Coupons at checkout");
      await page.waitFor("[data-testid='pr-plan-incomplete']");
      await page.waitFor("[data-testid='review-plan-incomplete']");
      const words = await page.evaluate(`document.querySelector("[data-testid='pr-plan-incomplete']").textContent`);
      if (!words.includes("Plan incomplete (3/4): 1 step failed")) throw new Error(`The pull request warning reads "${words}".`);
      const actions = await page.evaluate(`[...document.querySelectorAll(".plan-track-actions button")].filter((el) => el.getClientRects().length).map((el) => el.textContent.trim()).join(", ")`);
      if (actions !== "Mark done, Skip step") throw new Error(`The failed plan offers "${actions}".`);
      const recovery = await page.evaluate(`[...document.querySelectorAll(".plan-recovery-actions")].map(group =>
        [...group.querySelectorAll("button")].filter((el) => el.getClientRects().length).map(button => button.textContent.trim()).join(", "))`);
      if (recovery.length !== 1 || recovery[0] !== actions) throw new Error(`Details offers ${JSON.stringify(recovery)} under the card.`);
      await expectOneRetry(page);
      if (await page.evaluate(`Boolean(document.querySelector("[data-testid='pr-ship-btn'].project-chat-pr-primary"))`)) throw new Error("Ship is highlighted.");
      const wraps = await page.evaluate(`[...document.querySelectorAll(".plan-track-step-retry, .plan-track-btn")].some(button => {
        const range = document.createRange();
        range.selectNodeContents(button);
        return range.getClientRects().length > 1 || getComputedStyle(button).flexShrink !== "0";
      })`);
      if (wraps) throw new Error("A plan button wraps or shrinks.");
      const errorWrap = await page.evaluate(`getComputedStyle(document.querySelector(".plan-track-step-error")).overflowWrap`);
      if (errorWrap !== "anywhere") throw new Error("Long step errors can overflow the row.");
    },
  },
  {
    file: "10-plan-retry-pending.png",
    wideOnly: true,
    async prepare(page) {
      await openTask(page, "Coupons at checkout");
      await page.waitFor("[data-testid='review-plan-incomplete']");
      // Keep the retry in flight so the other panes must reflect the same pending command.
      await page.evaluate(`(() => {
        const real = window.fetch;
        window.fetch = (input, init) => {
          const url = input instanceof Request ? input.url : String(input);
          return url.includes("/project-chat/plan/retry") ? new Promise(() => {}) : real(input, init);
        };
      })()`);
      await page.click("[data-testid='task-answer-primary']:enabled");
      await page.waitFor("[data-testid='pr-plan-incomplete'] button:disabled:not([hidden])");
      const locked = await page.evaluate(`[...document.querySelectorAll(".plan-track-actions, .plan-recovery-actions")]
        .filter(group => !group.querySelector("button:enabled")).length`);
      if (locked !== 2) throw new Error("Retry did not lock the track and the Pull Request section.");
    },
  },
  {
    // Ship & Merge on that plan asks first, naming the step the branch is missing.
    file: "11-plan-incomplete-confirm.png",
    async prepare(page) {
      await openTask(page, "Coupons at checkout");
      await page.waitFor("[data-testid='pr-plan-incomplete']");
      await page.click("[data-testid='pr-ship-btn']");
      await page.waitFor(".meridian-confirm-dialog");
      const asked = await page.evaluate(`document.querySelector(".meridian-confirm-path").textContent`);
      if (asked !== "Step 2/4: Apply at checkout — failed") throw new Error(`The question lists "${asked}".`);
    },
  },
  {
    // A plan running normally has unfinished steps and no warning: the progress pill says it is running.
    file: "12-plan-running-no-warning.png",
    async prepare(page) {
      await openTask(page, "Saved addresses for returning shoppers");
      await page.waitFor(".plan-track-pill");
      await page.waitFor("[data-testid='right-rail-section-pr'] button");
      await page.waitFor("[data-testid='review-run-btn']");
      const warnings = await page.evaluate(`document.querySelectorAll("[data-testid='pr-plan-incomplete'], [data-testid='review-plan-incomplete']").length`);
      if (warnings !== 0) throw new Error(`A plan that is running normally shows ${warnings} incomplete-plan warning(s).`);
    },
  },
  {
    // A commit the project's own check refused: said in the Pull Request card with the check's output, on
    // the task's row, and in place of the empty commit and review wording.
    file: "14-commit-blocked.png",
    // Tall enough to show the Pull Request card, its commit list and the Review card together.
    width: 1440,
    height: 1280,
    storage: { "meridian.gitDetailsExpanded": "true" },
    async prepare(page) {
      await openTask(page, "Loyalty points at checkout");
      await page.waitFor("[data-testid='pr-commit-blocked']");
      const words = await page.evaluate(`document.querySelector("[data-testid='pr-commit-blocked']").textContent`);
      if (!words.includes("The project's pre-commit check refused the last commit, so 4 changed files are not on the branch.")) {
        throw new Error(`The pull request warning reads "${words}".`);
      }
      await page.click("[data-testid='pr-commit-blocked'] summary");
      await page.waitFor("[data-testid='pr-commit-blocked-output']");
      await page.waitFor("[data-testid='review-disabled-reason']");
      const guard = await page.evaluate(`document.querySelector("[data-testid='review-disabled-reason']").textContent`);
      if (guard !== "Nothing committed: the last commit was refused (see Pull Request).") throw new Error(`Review says "${guard}".`);
      const row = await page.evaluate(`(() => {
        const row = [...document.querySelectorAll(".project-chat-session")]
          .find((el) => el.querySelector(".project-chat-session-title")?.textContent?.trim() === "Loyalty points at checkout");
        return row?.querySelector(".project-chat-task-stand")?.textContent?.trim() ?? "";
      })()`);
      if (row !== "Commit blocked") throw new Error(`The task's row reads "${row}".`);
    },
  },
  {
    // A copy that is on another branch: both cards say where it is by name, the row says it too, nothing
    // that would act on the branch can be pressed, and the way back is one button.
    file: "26-off-branch.png",
    width: 1440,
    height: 1100,
    async prepare(page) {
      await openTask(page, "Gift wrap option");
      await page.waitFor("[data-testid='pr-off-branch']");
      await page.waitFor("[data-testid='review-off-branch']");
      const said = "This task's copy is on main, not on its branch task/gift-wrap.";
      for (const id of ["pr-off-branch", "review-off-branch"]) {
        const words = await page.evaluate(`document.querySelector("[data-testid='${id}']").textContent`);
        if (!words.includes(said)) throw new Error(`${id} reads "${words}".`);
      }
      const off = await page.evaluate(`["pr-ship-btn", "pr-open-btn", "review-run-btn"].filter((id) => !document.querySelector("[data-testid='" + id + "']")?.disabled).join(", ")`);
      if (off) throw new Error(`Still enabled while the copy is off its branch: ${off}.`);
      const back = await page.evaluate(`document.querySelector("[data-testid='pr-return-branch-btn']").textContent.trim()`);
      if (back !== "Return to task branch") throw new Error(`The button reads "${back}".`);
      await page.waitFor("[data-testid='task-answer-primary']");
      const advice = await page.evaluate(ANSWER_SEEN);
      if (advice.primary !== "Return to task branch" || advice.highlighted !== "Return to task branch") throw new Error(`The card's button reads "${advice.primary}", and "${advice.highlighted}" is highlighted.`);
      if (advice.happened !== "The task's copy of the project is not on the task's own branch.") throw new Error(`The card says "${advice.happened}".`);
      const row = await page.evaluate(`(() => {
        const row = [...document.querySelectorAll(".project-chat-session")]
          .find((el) => el.querySelector(".project-chat-session-title")?.textContent?.trim() === "Gift wrap option");
        return row?.querySelector(".project-chat-task-stand")?.textContent?.trim() ?? "";
      })()`);
      if (row !== "Copy off its branch") throw new Error(`The task's row reads "${row}".`);
    },
  },
  {
    // A step its own session declared blocked: worded as blocked with its reason, not counted as done.
    file: "27-blocked-step.png",
    async prepare(page) {
      await openTask(page, "Newsletter signup");
      await page.waitFor(".plan-track-pill");
      await page.waitFor("[data-testid='pr-plan-incomplete']");
      const pill = await page.evaluate(`document.querySelector(".plan-track-pill").textContent.trim()`);
      if (pill !== "2/3") throw new Error(`The plan's pill reads "${pill}".`);
      const state = await page.evaluate(`document.querySelector(".plan-track-state").textContent.trim()`);
      if (state !== "Blocked") throw new Error(`The plan's state reads "${state}".`);
      const step = await page.evaluate(`document.querySelector(".plan-track-step[data-blocked='true']")?.textContent ?? ""`);
      if (!step.includes("Blocked: A release needs this plan's branch merged first.")) throw new Error(`The blocked step reads "${step}".`);
      const words = await page.evaluate(`document.querySelector("[data-testid='pr-plan-incomplete']").textContent`);
      if (!words.includes("Plan incomplete (2/3): 1 step is blocked")) throw new Error(`The pull request warning reads "${words}".`);
      const actions = await page.evaluate(`[...document.querySelectorAll(".plan-track-actions button")].filter((el) => el.getClientRects().length).map((el) => el.textContent.trim()).join(", ")`);
      if (actions !== "Mark done, Skip step") throw new Error(`The blocked plan offers "${actions}".`);
      const row = await page.evaluate(`(() => {
        const row = [...document.querySelectorAll(".project-chat-session")]
          .find((el) => el.querySelector(".project-chat-session-title")?.textContent?.trim() === "Newsletter signup");
        return row?.querySelector(".project-chat-task-stand")?.textContent?.trim() ?? "";
      })()`);
      if (row !== "Plan step blocked") throw new Error(`The task's row reads "${row}".`);
    },
  },
  ...[
    // What the card at the top of Details says for each, the strip under it, the one highlighted button, and the row.
    ["30-automation-reviewing.png", "Gift notes at checkout", "busy", "Nothing needed from you. Built. In review. Then you merge.", "", "Reviewing…"],
    ["31-automation-waiting-checks.png", "Loyalty tiers", "waiting", "Nothing needed from you. Built and approved. Waiting for checks. Then merge.", "", "Waiting for checks, then merges"],
    ["32-automation-paused.png", "Size guide on product pages", "paused", "You stopped the task, so automation is paused. This task has finished work that nobody has reviewed yet. Press Run Review. A reviewer model checks the work as it is now and says what it found.", "Run Review", "Paused: you stopped the task"],
    ["33-automation-stopped.png", "Delivery slots", "stopped", "The check “unit tests” failed on this pull request. Press View failed checks to see why. Then ask the task for a fix, or run it again on GitHub. Once the checks pass here, the merge is yours to press.", "View failed checks", "PR #233 · checks failed"],
    ["34-automation-held.png", "Wishlist badge in the header", "held", "The review approved and the branch is up to date with main. Meridian left the merge to you: UI files changed, and “Hold UI changes” is on in the general settings. Press Ship & Merge. Meridian opens a pull request and merges it into main once its checks pass.", "Ship & Merge", "Approved · ready to merge"],
  ].map(([file, title, tone, said, highlighted, row]) => ({
    file,
    async prepare(page) {
      resetAutomation();
      await openTask(page, title);
      await page.waitFor("[data-testid='task-automation']");
      await page.waitFor("[data-testid='task-answer']");
      await page.settle();
      const seen = await automationSeen(page, title);
      const stopped = tone === "stopped";
      const off = stopped || tone === "paused";
      // The card is the one place that says what the task needs; nothing else in Details is highlighted.
      if (seen.said !== said) throw new Error(`The card says "${seen.said}".`);
      if (seen.answer.highlighted !== highlighted) throw new Error(`Highlighted in Details: "${seen.answer.highlighted}".`);
      // The strip under it says only what the settings are.
      const strip = off ? "Automation paused" : "Automatic: ";
      if (seen.tone !== (off ? "paused" : "on") || !seen.line.startsWith(strip)) throw new Error(`The strip reads "${seen.line}" (${seen.tone}).`);
      // The row names what the card names: a stop over checks that still fail is the checks, in the row's usual words.
      if (seen.row !== row) throw new Error(`The task's row reads "${seen.row}".`);
      // The dot says automation may act; a row whose icon and words say what it does next needs no dot.
      if (seen.marked !== (tone === "held")) throw new Error(`The row's automation marker is ${seen.marked ? "shown" : "missing"}.`);
      const buttons = off ? "Resume automation, Change" : "Pause, Change";
      if (seen.buttons !== buttons) throw new Error(`The strip offers "${seen.buttons}".`);
      // The screenshot shows the row these checks read.
      await page.evaluate(`[...document.querySelectorAll(".project-chat-session")]
        .find((el) => el.querySelector(".project-chat-session-title")?.textContent?.trim() === ${JSON.stringify(title)})?.scrollIntoView({ block: "center" })`);
      if (!stopped) return;
      // Stopped for failed checks: Details recommends looking at them on the pull request, never the merge,
      // and nothing speaks of a conflict.
      await page.waitFor("[data-testid='task-answer'][data-action='inspect_checks'] [data-testid='task-answer-primary']");
      const step = await page.evaluate(`(() => {
        const marked = [...document.querySelectorAll("[data-recommended='true']")].map((el) => el.textContent.trim() + " -> " + (el.getAttribute("href") ?? "button"));
        return {
          line: ${RULE_LINE},
          marked: marked.join(" | "),
          merge: document.querySelector("[data-testid='pr-merge-btn']")?.className ?? "missing",
          conflict: /conflict/i.test(document.querySelector("[data-testid='right-rail-section-pr']")?.textContent ?? ""),
        };
      })()`);
      const line = "Recommended: View failed checks. Checks failed on pull request #233: unit tests. Open the pull request to see why. Merge once they pass: ask the task for a fix, or run them again on GitHub.";
      if (step.line !== line) throw new Error(`The recommendation reads "${step.line}".`);
      if (step.marked !== "View failed checks -> https://example.com/orchard/pull/233/checks") throw new Error(`The highlighted control is "${step.marked}".`);
      if (step.merge !== "project-chat-pill-btn") throw new Error(`The merge button is "${step.merge}".`);
      if (step.conflict) throw new Error("The Pull Request section speaks of a conflict.");
    },
  })),
  // The same hold, set on the task alone and set for the project: the card says which, and only the task's own
  // can be put back from here. One press does that, and the merge is Meridian's again.
  ...[["task", "for this task only"], ["project", "for this project"]].flatMap(([level, where]) => [false, true].map((phone) => ({
    file: `34-${phone ? "phone-" : ""}held-by-${level}.png`,
    ...(phone ? { ...PHONE, storage: STEP_STORAGE } : {}),
    async prepare(page) {
      resetAutomation();
      automationState.project = { holdUiChanges: level === "project" ? "on" : "off" };
      if (level === "task") automationState.tasks[TASK_AUTO_HELD] = { holdUiChanges: "on" };
      const look = async () => {
        await page.waitFor(".project-chat-transcript");
        await openTask(page, "Wishlist badge in the header");
        if (phone) await phoneTab(page, "Details");
        await page.waitFor("[data-testid='task-answer-primary']");
        await page.settle();
        return page.evaluate(`(() => {
          const card = document.querySelector("[data-testid='task-answer']");
          const own = card.querySelector("[data-step='use_project_setting']");
          return { said: card.querySelector("[data-testid='task-answer-happened']").textContent, primary: card.querySelector("[data-testid='task-answer-primary']").textContent.trim(),
            own: own?.textContent.trim() ?? "", comes: own?.parentElement.querySelector(".task-answer-consequence")?.textContent ?? "", tall: own?.getBoundingClientRect().height ?? 0 };
        })()`);
      };
      const seen = await look();
      if (!seen.said.endsWith(`Meridian left the merge to you: UI files changed, and “Hold UI changes” is on ${where}.`)) throw new Error(`The card says "${seen.said}".`);
      if (seen.primary !== "Ship & Merge") throw new Error(`The main button reads "${seen.primary}".`);
      if (seen.own !== (level === "task" ? "Use the project’s setting" : "")) throw new Error(`The card offers "${seen.own}".`);
      if (level === "project") return;
      if (seen.comes !== "“Hold UI changes” goes back to off, and Meridian carries on by itself") throw new Error(`The button says it "${seen.comes}".`);
      if (phone && seen.tall < 44) throw new Error(`The button is ${seen.tall}px tall.`);
      await page.evaluate(`document.querySelector("[data-testid='task-answer'] [data-step='use_project_setting']").click()`);
      await page.waitFor("[data-testid='task-answer'][data-needs-you='false']:not([data-busy])");
      const sent = JSON.stringify([automationState.project, automationState.tasks[TASK_AUTO_HELD]]);
      if (sent !== JSON.stringify([{ holdUiChanges: "off" }, {}])) throw new Error(`The press left the settings as ${sent}.`);
      // The picture is of the card before the press.
      automationState.tasks[TASK_AUTO_HELD] = { holdUiChanges: "on" };
      await page.evaluate("location.reload()");
      await page.waitFor("[data-testid='task-answer'][data-needs-you='true'], .project-chat-session, .phone-pane-tab");
      await look();
    },
  }))),
  {
    // Automation stopped itself for failed checks at an older commit, and the task has gone past it: the
    // pull request's checks are running on the new commit. The card does not say the old reason as the
    // problem. It names the one step that is left, and the row names the same step.
    file: "33b-automation-older-stop.png",
    async prepare(page) {
      resetAutomation();
      automationState.paused[TASK_AUTO_CHECKS] = {
        reason: "Checks failed on pull request #231: unit tests.", at: ago(38), by: "automation",
        cause: { kind: "checks_failed", pr: 231, head: "0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f", failed: ["unit tests"] },
      };
      await openTask(page, "Loyalty tiers");
      await page.waitFor("[data-testid='task-answer-primary']");
      await page.settle();
      const seen = await automationSeen(page, "Loyalty tiers");
      const said = "Meridian paused itself earlier, over something that has changed since. Waiting for this pull request's checks. Press Resume automation. Meridian looks at the work as it is now, from the start.";
      if (seen.said !== said) throw new Error(`The card says "${seen.said}".`);
      if (seen.answer.highlighted !== "Resume automation") throw new Error(`Highlighted in Details: "${seen.answer.highlighted}".`);
      // Resume is offered once, on the card; the strip under it keeps only its menu.
      if (seen.line !== "Automation paused" || seen.buttons !== "Change") throw new Error(`The strip reads "${seen.line}" and offers "${seen.buttons}".`);
      if (seen.row !== "Resume automation") throw new Error(`The task's row reads "${seen.row}".`);
      const old = await page.evaluate(`(() => {
        const details = document.querySelector(".project-chat-details");
        const hidden = details.querySelector("[data-testid='task-answer-detail']")?.textContent ?? "";
        const shown = details.textContent.replace(hidden, "");
        return { shown: /checks failed|unit tests|0f0f0f0/i.test(shown), kept: hidden.includes("Checks failed on pull request #231: unit tests.") && hidden.includes("0f0f0f0") };
      })()`);
      if (old.shown) throw new Error("The older commit's reason is shown as the present problem.");
      if (!old.kept) throw new Error("The older commit's reason is not kept behind the card's disclosure.");
      await page.evaluate(`[...document.querySelectorAll(".project-chat-session")]
        .find((el) => el.querySelector(".project-chat-session-title")?.textContent?.trim() === "Loyalty tiers")?.scrollIntoView({ block: "center" })`);
    },
  },
  {
    // An unreviewed pull request whose checks are running, with only "send findings back" automatic: the
    // badges say Not reviewed beside Checks running, and the automation line says the review is the person's.
    file: "34b-automation-manual-review.png",
    async prepare(page) {
      resetAutomation();
      await openTask(page, "Recently viewed products");
      await page.waitFor("[data-testid='task-answer-primary']");
      await page.waitFor("[data-testid='pr-not-reviewed-pill']");
      await page.settle();
      const fault = await page.evaluate(MANUAL_REVIEW_FAULT);
      if (fault) throw new Error(`A task waiting for a review nobody started: ${fault}.`);
      const seen = await automationSeen(page, "Recently viewed products");
      if (seen.buttons !== "Pause, Change") throw new Error(`The line offers "${seen.buttons}".`);
      // The row is where it was, in the words it had.
      if (seen.row !== "PR #234 · not reviewed") throw new Error(`The task's row reads "${seen.row}".`);
      // And it is still one of the tasks that need the person: the Needs you filter keeps it.
      const listed = `Boolean([...document.querySelectorAll(".project-chat-session-title")].find((el) => el.textContent.trim() === "Recently viewed products"))`;
      const pill = (name) => `[...document.querySelectorAll(".project-chat-filter-pill")].find((el) => el.textContent.includes("${name}")).click()`;
      await page.evaluate(pill("Needs you"));
      await page.settle();
      const kept = await page.evaluate(listed);
      await page.evaluate(pill("All"));
      await page.settle();
      if (!kept) throw new Error("The task is not in Needs you.");
      await page.evaluate(`[...document.querySelectorAll(".project-chat-session")]
        .find((el) => el.querySelector(".project-chat-session-title")?.textContent?.trim() === "Recently viewed products")?.scrollIntoView({ block: "center" })`);
    },
  },
  {
    // The same task on a phone: the line, what is automatic under it and the three badges fit the screen.
    file: "34c-phone-automation-manual-review.png",
    ...PHONE,
    storage: STEP_STORAGE,
    async prepare(page) {
      resetAutomation();
      await page.waitFor(".project-chat-transcript");
      await tapTask(page, "Recently viewed products");
      await tapPhoneTab(page, "Details");
      await page.waitFor("[data-testid='task-answer-primary']");
      await page.waitFor("[data-testid='pr-not-reviewed-pill']");
      await page.settle();
      const fault = await page.evaluate(MANUAL_REVIEW_FAULT);
      if (fault) throw new Error(`A task waiting for a review nobody started, on a phone: ${fault}.`);
      // Details opens at the recommended button, further down: the picture is of the top, where the line is.
      await page.evaluate(`document.querySelector("[data-testid='task-answer']").scrollIntoView({ block: "start" })`);
      await page.settle();
    },
  },
  {
    // And further down on the phone, the Pull Request section's badges, none cut short.
    file: "34d-phone-automation-not-reviewed.png",
    ...PHONE,
    storage: STEP_STORAGE,
    async prepare(page) {
      resetAutomation();
      await page.waitFor(".project-chat-transcript");
      await tapTask(page, "Recently viewed products");
      await tapPhoneTab(page, "Details");
      await page.waitFor("[data-testid='task-answer-primary']");
      await page.waitFor("[data-testid='pr-not-reviewed-pill']");
      await page.settle();
      const fault = await page.evaluate(MANUAL_REVIEW_FAULT);
      if (fault) throw new Error(`A task waiting for a review nobody started, on a phone: ${fault}.`);
      await page.evaluate(`document.querySelector("[data-testid='right-rail-section-pr']").scrollIntoView({ block: "center" })`);
      await page.settle();
    },
  },
  {
    // Automation off, then changed for this task only: turned on, paused and resumed, and put back.
    file: "35-automation-task-menu.png",
    async prepare(page) {
      resetAutomation();
      await openTask(page, "Low-stock badges");
      await page.waitFor("[data-testid='task-automation']");
      const read = async () => (await automationSeen(page, "Low-stock badges"));
      const expect = async (words, buttons) => {
        await page.waitFor(`[data-testid='task-automation-line'][title]`);
        for (let i = 0; i < 40; i++) {
          const seen = await read();
          if (seen.line === words && seen.buttons === buttons) return;
          await new Promise((done) => setTimeout(done, 50));
        }
        const seen = await read();
        throw new Error(`Expected "${words}" with "${buttons}"; the line reads "${seen.line}" with "${seen.buttons}".`);
      };
      await expect("Automation off", "Change");
      await page.click("[data-testid='task-automation-menu']");
      await page.waitFor("[data-testid='automation-autoReview']");
      const first = await page.evaluate(`document.querySelector("[data-testid='automation-autoReview'] option").textContent`);
      if (first !== "Use default · Off") throw new Error(`The first choice reads "${first}".`);
      await choose(page, "automation-autoReview", "on");
      await expect("Automatic: review", "Pause, Done");
      await choose(page, "automation-autoSendFindings", "blockers_and_warnings");
      await expect("Automatic: review, send findings back", "Pause, Done");
      await page.click("[data-testid='task-automation-pause']");
      await expect("Automation paused", "Resume automation, Done");
      await page.click("[data-testid='task-automation-resume']");
      await expect("Automatic: review, send findings back", "Pause, Done");
      // Back to the default for one of them: the task follows the level above again.
      await choose(page, "automation-autoSendFindings", "");
      await expect("Automatic: review", "Pause, Done");
    },
  },
  {
    // Settings → Automation: the settings in order, the holds under Merge, and the review it needs.
    file: "36-settings-automation.png",
    async prepare(page) {
      resetAutomation();
      await page.waitFor("[data-testid='task-review-panel']");
      await page.evaluate(`[...document.querySelectorAll("button")].find((el) => el.textContent.trim() === "Settings")?.click()`);
      await page.waitFor(".settings-window");
      await page.click("[data-settings-section='automation']");
      await page.waitFor("[data-testid='settings-automation'] [data-testid='automation-autoReview']");
      const names = await page.evaluate(`[...document.querySelectorAll("[data-testid='settings-automation'] .automation-row-name")].map((el) => el.textContent).join(" | ")`);
      if (names !== "Review automatically | Send findings automatically | Resolve conflicts automatically | Merge automatically | Start waiting drafts automatically") {
        throw new Error(`The settings read "${names}".`);
      }
      const saved = async (words) => {
        for (let i = 0; i < 40; i++) {
          if ((await page.evaluate(`document.querySelector("[data-testid='settings-automation-status']").textContent`)) === words) return;
          await new Promise((done) => setTimeout(done, 50));
        }
        throw new Error(`The status never read "${words}".`);
      };
      // Merge on with Review off: it says nothing will merge, and offers the review.
      await choose(page, "automation-autoMerge", "on");
      await saved("Saved. Merge automatically: on.");
      await page.waitFor("[data-testid='automation-merge-needs-review']");
      await page.waitFor("[data-testid='automation-holdUiChanges']");
      await page.click("[data-testid='automation-turn-review-on']");
      await saved("Saved. Review automatically: on.");
      if (await page.evaluate(`Boolean(document.querySelector("[data-testid='automation-merge-needs-review']"))`)) throw new Error("The note stayed after Review was turned on.");
      // Turning sending on offers blockers and warnings first.
      const order = await page.evaluate(`[...document.querySelectorAll("[data-testid='automation-autoSendFindings'] option")].map((el) => el.textContent).join(" | ")`);
      if (order !== "Off | Blockers and warnings | Blockers only") throw new Error(`Send findings offers "${order}".`);
      await choose(page, "automation-autoSendFindings", "blockers_and_warnings");
      await saved("Saved. Send findings automatically: blockers and warnings.");
      await choose(page, "automation-holdDeepLane", "off");
      await saved("Saved. Hold Deep-lane tasks: off.");
      const cautions = await page.evaluate(`document.querySelector("[data-testid='automation-cautions']").textContent`);
      if (!cautions.includes("count against those accounts’ limits") || !cautions.includes("publishes the change")) throw new Error(`The cautions read "${cautions}".`);
    },
  },
  {
    // A project's own values: "Use default" first, saying what the default is, saved with the project.
    file: "37-settings-project-automation.png",
    async prepare(page) {
      resetAutomation();
      automationState.global = { ...AUTOMATION_OFF, autoReview: "on", autoMerge: "on" };
      await page.waitFor("[data-testid='task-review-panel']");
      await page.evaluate(`[...document.querySelectorAll("button")].find((el) => el.textContent.trim() === "Settings")?.click()`);
      await page.waitFor(".settings-window");
      await page.click("[data-settings-section='projects']");
      await page.evaluate(`[...document.querySelectorAll(".settings-project-row")].find((el) => el.textContent.includes("Orchard")).querySelector("button, [role='button']")?.click() ?? [...document.querySelectorAll(".settings-project-row")].find((el) => el.textContent.includes("Orchard")).click()`);
      await page.waitFor(".project-defaults .pd-nav");
      await page.evaluate(`[...document.querySelectorAll(".pd-nav button")].find((el) => el.textContent === "Automation").click()`);
      await page.waitFor(".project-defaults [data-testid='automation-autoMerge']");
      const offered = await page.evaluate(`[...document.querySelectorAll(".project-defaults [data-testid='automation-autoMerge'] option")].map((el) => el.textContent).join(" | ")`);
      if (offered !== "Use default · On | Off | On") throw new Error(`Merge offers "${offered}".`);
      // The default has Merge on, so the holds are shown; this project keeps its merges for a person.
      await page.waitFor(".project-defaults [data-testid='automation-holdUiChanges']");
      await choose(page, "automation-autoMerge", "off", ".project-defaults ");
      const status = () => page.evaluate(`document.querySelector(".pd-actions [role='status']").textContent`);
      if ((await status()) !== "Unsaved changes") throw new Error(`The project settings say "${await status()}".`);
      if (await page.evaluate(`Boolean(document.querySelector(".project-defaults [data-testid='automation-holdUiChanges']"))`)) throw new Error("The holds stayed after Merge was turned off.");
      await page.evaluate(`[...document.querySelectorAll(".pd-actions button")].find((el) => el.textContent === "Save changes").click()`);
      for (let i = 0; i < 40 && (await status()) !== "Saved"; i++) await new Promise((done) => setTimeout(done, 50));
      if ((await status()) !== "Saved") throw new Error(`After saving, the project settings say "${await status()}".`);
      if (automationState.project.autoMerge !== "off") throw new Error("The project's override did not reach the Bridge.");
    },
  },
  {
    // Only a project can allow a merge without checks: Off or On, off to begin with, and no default to follow.
    file: "37b-settings-project-merge-without-checks.png",
    async prepare(page) {
      resetAutomation();
      automationState.global = { ...AUTOMATION_OFF, autoReview: "on", autoMerge: "on" };
      await page.waitFor("[data-testid='task-review-panel']");
      await page.evaluate(`[...document.querySelectorAll("button")].find((el) => el.textContent.trim() === "Settings")?.click()`);
      await page.waitFor(".settings-window");
      await page.click("[data-settings-section='projects']");
      await page.evaluate(`[...document.querySelectorAll(".settings-project-row")].find((el) => el.textContent.includes("Orchard")).querySelector("button, [role='button']")?.click() ?? [...document.querySelectorAll(".settings-project-row")].find((el) => el.textContent.includes("Orchard")).click()`);
      await page.waitFor(".project-defaults .pd-nav");
      await page.evaluate(`[...document.querySelectorAll(".pd-nav button")].find((el) => el.textContent === "Automation").click()`);
      const row = ".project-defaults [data-testid='automation-mergeWithoutChecks']";
      await page.waitFor(row);
      const offered = await page.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(row)}); return [...el.options].map((option) => option.textContent).join(" | ") + " = " + el.value; })()`);
      if (offered !== "Off | On = off") throw new Error(`Merge when no checks run offers "${offered}".`);
      await page.evaluate(`document.querySelector(${JSON.stringify(row)}).scrollIntoView({ block: "center" })`);
      await page.settle();
    },
  },
  {
    // A project has no account of its own: its settings offer no Accounts category, and say where the one choice is made.
    file: "38-settings-project-no-accounts.png",
    async prepare(page) {
      resetAutomation();
      await page.waitFor("[data-testid='task-review-panel']");
      await page.evaluate(`[...document.querySelectorAll("button")].find((el) => el.textContent.trim() === "Settings")?.click()`);
      await page.waitFor(".settings-window");
      await page.click("[data-settings-section='projects']");
      await page.evaluate(`[...document.querySelectorAll(".settings-project-row")].find((el) => el.textContent.includes("Orchard")).querySelector("button, [role='button']")?.click() ?? [...document.querySelectorAll(".settings-project-row")].find((el) => el.textContent.includes("Orchard")).click()`);
      await page.waitFor(".project-defaults .pd-nav");
      const categories = await page.evaluate(`[...document.querySelectorAll(".pd-nav button")].map((el) => el.textContent).join(" | ")`);
      if (categories !== "Review | Automation | Models | Workspace") throw new Error(`A project's settings offer "${categories}".`);
      await page.evaluate(`[...document.querySelectorAll(".pd-nav button")].find((el) => el.textContent === "Models").click()`);
      await page.waitFor(".project-defaults .pd-launch");
      const said = await page.evaluate(`document.querySelector(".project-defaults").textContent`);
      if (!said.includes("Every project runs on the account chosen in Settings → Accounts.")) throw new Error("The Models category does not say where the account is chosen.");
    },
  },
  {
    // An account a request was refused on says so, shows which account is in use now and why, lists the
    // rollover order, warns when a provider has no fallback, and says work moves on by itself.
    file: "39-settings-accounts-payment-problem.png",
    async prepare(page) {
      resetAutomation();
      accountsState.refused = true;
      await page.waitFor("[data-testid='task-review-panel']");
      await page.evaluate(`[...document.querySelectorAll("button")].find((el) => el.textContent.trim() === "Settings")?.click()`);
      await page.waitFor(".settings-window");
      await page.click("[data-settings-section='accounts']");
      await page.waitFor("[data-testid='account-row-claude_work']");
      const inUseClaude = await page.evaluate(`document.querySelector("[data-testid='provider-in-use-claude']").textContent`);
      if (inUseClaude !== "Personal: payment refused. Using Work.") throw new Error(`Claude in-use reads "${inUseClaude}".`);
      const orderClaude = await page.evaluate(`document.querySelector("[data-testid='provider-rollover-claude']").textContent`);
      if (orderClaude !== "Rollover order: Personal → Work") throw new Error(`Claude rollover reads "${orderClaude}".`);
      const orderCodex = await page.evaluate(`document.querySelector("[data-testid='provider-rollover-codex']").textContent`);
      if (orderCodex !== "Automatic rollover: off (no fallback chosen).") throw new Error(`Codex rollover reads "${orderCodex}".`);
      const row = await page.evaluate(`document.querySelector("[data-testid='account-row-claude_personal']").textContent`);
      if (!row.includes("Payment refused")) throw new Error(`The refused account's row reads "${row}".`);
      if (row.includes("Verified")) throw new Error(`The refused account's row still says Verified: "${row}".`);
      const said = await page.evaluate(`document.querySelector(".account-settings-body").textContent`);
      if (!said.includes("moves to the next available fallback in order by itself and carries on")) {
        throw new Error("The Accounts page does not say work moves on by itself.");
      }
      const overflow = await page.evaluate(`(() => { const el = document.querySelector(".account-settings-body"); return el.scrollWidth - el.clientWidth; })()`);
      if (overflow > 2) throw new Error(`Accounts body overflows horizontally by ${overflow}px.`);
    },
  },
  {
    // Making another account primary leaves automatic rollover as it was, here off, and says so.
    file: "39c-settings-accounts-primary-changed.png",
    async prepare(page) {
      resetAutomation();
      accountsState.second = true;
      await page.waitFor("[data-testid='task-review-panel']");
      await page.evaluate(`[...document.querySelectorAll("button")].find((el) => el.textContent.trim() === "Settings")?.click()`);
      await page.waitFor(".settings-window");
      await page.click("[data-settings-section='accounts']");
      await page.waitFor("[data-testid='account-row-claude_work'] select:enabled");
      await page.evaluate(`(() => { const el = document.querySelector("[data-testid='account-row-claude_work'] select"); el.value = "primary"; el.dispatchEvent(new Event("change", { bubbles: true })); })()`);
      await page.waitFor("[data-testid='account-row-claude_work'] .login-primary");
      const said = await page.evaluate(`document.querySelector(".login-feedback")?.textContent`);
      if (said !== "Work is now primary for Claude. Every project uses it from the next message. Automatic rollover is still off.") throw new Error(`The page says "${said}".`);
      const rollover = await page.evaluate(`document.querySelector("[data-testid='provider-rollover-claude']").textContent`);
      if (rollover !== "Automatic rollover: off (no fallback chosen).") throw new Error(`Claude rollover reads "${rollover}".`);
    },
  },
  {
    // The same Accounts screen on a phone: in-use status, rollover order and rows fit without horizontal overflow.
    file: "39b-phone-settings-accounts.png",
    ...PHONE,
    async prepare(page) {
      resetAutomation();
      accountsState.refused = true;
      await page.waitFor(".phone-pane-bar");
      await page.evaluate(`[...document.querySelectorAll("button")].find((el) => el.textContent.trim() === "Settings" || el.getAttribute("aria-label") === "Settings")?.click()`);
      await page.waitFor(".settings-window");
      await page.click("[data-settings-section='accounts']");
      await page.waitFor("[data-testid='account-row-claude_work']");
      const inUseClaude = await page.evaluate(`document.querySelector("[data-testid='provider-in-use-claude']").textContent`);
      if (inUseClaude !== "Personal: payment refused. Using Work.") throw new Error(`Phone Claude in-use reads "${inUseClaude}".`);
      const overflow = await page.evaluate(`(() => { const el = document.querySelector(".account-settings-body"); return el.scrollWidth - el.clientWidth; })()`);
      if (overflow > 2) throw new Error(`Phone Accounts body overflows horizontally by ${overflow}px.`);
    },
  },
  {
    // A review that ended while the task was working again: its result is kept and out of date, said once;
    // the chat said beforehand what the review would cover; and every button that is off says why beside it.
    file: "44-review-task-moved-on.png",
    width: 1440,
    height: 1100,
    async prepare(page) {
      await openTask(page, "Printable return labels");
      await page.waitFor("[data-testid='review-lifecycle-banner']");
      const text = (selector) => page.evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent.trim() ?? ""`);
      const title = await text("[data-testid='review-lifecycle-title']");
      if (title !== "Review out of date · Round 1") throw new Error(`The review status reads "${title}".`);
      const said = "The task changed while this review ran, so it covers 4e6a8c0, not the latest work.";
      const detail = await text("[data-testid='review-lifecycle-detail']");
      if (detail !== said) throw new Error(`The round card reads "${detail}".`);
      const page_ = await page.evaluate(`document.body.textContent`);
      if (page_.split(said).length - 1 !== 1) throw new Error(`The sentence is on the screen ${page_.split(said).length - 1} times.`);
      for (const word of ["violated", "Review failed"]) if (page_.includes(word)) throw new Error(`The screen says "${word}".`);
      if (await page.evaluate(`Boolean(document.querySelector("[data-testid='review-run-error-box'], [data-testid='review-dirty-warning'], .task-review-banner-error")?.getClientRects().length)`)) {
        throw new Error("An error or warning box is shown for a review that did not fail.");
      }
      // The result is still there to read.
      if (!page_.includes("The label prints from the order page and carries the right return address.")) throw new Error("The review's summary is not shown.");
      // Each disabled button has its reason in view beside it, by the tool's own name.
      const why = "Claude is working. You can review or ship when it finishes.";
      await page.waitFor("[data-testid='pr-working-reason']");
      for (const id of ["pr-working-reason", "review-disabled-reason"]) {
        const reason = await text(`[data-testid='${id}']`);
        if (reason !== why) throw new Error(`${id} reads "${reason}".`);
        if (!(await page.evaluate(`Boolean(document.querySelector("[data-testid='${id}']").getClientRects().length)`))) throw new Error(`${id} is not in view.`);
      }
      const enabled = await page.evaluate(`["pr-ship-btn", "pr-open-btn", "review-stale-rerun-btn"].filter((id) => !document.querySelector("[data-testid='" + id + "']")?.disabled).join(", ")`);
      if (enabled) throw new Error(`Enabled while the task is working: ${enabled}.`);
      // The quiet line in the chat, under the message it is about.
      const line = await page.evaluate(`(() => {
        const el = [...document.querySelectorAll(".project-chat-record")].find((item) => item.textContent.includes("A review is running"));
        return el ? { text: el.textContent.trim(), status: el.getAttribute("data-status"), mark: getComputedStyle(el, "::before").content } : null;
      })()`);
      if (line?.text !== "A review is running. It will cover the work before this message.") throw new Error(`The chat line reads ${JSON.stringify(line)}.`);
      if (line.status !== "info" || line.mark !== "none") throw new Error(`The chat line is drawn as ${JSON.stringify(line)}.`);
      const row = await page.evaluate(`(() => {
        const row = [...document.querySelectorAll(".project-chat-session")]
          .find((el) => el.querySelector(".project-chat-session-title")?.textContent?.trim() === "Printable return labels");
        return row?.querySelector(".project-chat-task-stand")?.textContent?.trim() ?? "";
      })()`);
      if (row !== "Working") throw new Error(`The task's row reads "${row}".`);
    },
  },
  {
    // Files that were uncommitted before the review started: a quiet note that they are the task's and were
    // not reviewed, with no warning about the reviewer.
    file: "45-review-loose-files.png",
    width: 1440,
    height: 1100,
    async prepare(page) {
      await openTask(page, "Notes on an order");
      await page.waitFor("[data-testid='review-loose-files-note']");
      const note = await page.evaluate(`(() => {
        const el = document.querySelector("[data-testid='review-loose-files-note']");
        return { text: el.textContent.trim(), role: el.getAttribute("role"), box: getComputedStyle(el).borderTopWidth, back: getComputedStyle(el).backgroundColor };
      })()`);
      if (note.text !== `The task has uncommitted changes (CHANGELOG.md). This review covers only ${REVIEW_RUN.commitSha.slice(0, 7)}.`) throw new Error(`The note reads "${note.text}".`);
      if (note.role !== "note" || note.box !== "0px") throw new Error(`The note is drawn as ${JSON.stringify(note)}.`);
      const page_ = await page.evaluate(`document.body.textContent`);
      if (page_.split(note.text).length - 1 !== 1) throw new Error("The note is on the screen more than once.");
      if (page_.includes("Reviewer left") || page_.includes("violated")) throw new Error("The screen still speaks of the reviewer.");
    },
  },
  {
    // A conflict check on an approved task: named, not numbered, in the status line, the round history and the run list.
    file: "29-conflict-check.png",
    async prepare(page) {
      await openTask(page, "Back-in-stock alerts");
      await page.waitFor("[data-testid='review-lifecycle-banner']");
      const title = await page.evaluate(`document.querySelector("[data-testid='review-lifecycle-title']").textContent.trim()`);
      if (title !== "Approved · Conflict check") throw new Error(`The review status reads "${title}".`);
      const runs = await page.evaluate(`[...document.querySelectorAll("[data-testid='task-review-panel'] select option")].map((el) => el.textContent.trim()).join(" | ")`);
      if (!runs.includes("Conflict check · Approved") || !runs.includes("#1 · Approved")) throw new Error(`The run list reads "${runs}".`);
    },
  },
  {
    // A pull request merged outside the cockpit that left a commit out: the task stays open and says which.
    file: "28-outside-merge.png",
    async prepare(page) {
      await openTask(page, "Low-stock badges");
      await page.waitFor("[data-testid='pr-outside-merge']");
      const words = await page.evaluate(`document.querySelector("[data-testid='pr-outside-merge']").textContent`);
      if (!words.includes("Pull request #219 was merged outside Meridian, but 1 commit on this task's branch is not in it")) {
        throw new Error(`The pull request warning reads "${words}".`);
      }
      if (!words.includes("6f8a0c2 Show the badge on the product page too")) throw new Error(`The left-out commit is not listed: "${words}".`);
    },
  },
  {
    // Send to task sends what the check said, in one press: a double press sends it once, and what is being
    // typed stays in the message box.
    file: "15-commit-blocked-send.png",
    async prepare(page) {
      resetStepScene();
      await openTask(page, "Loyalty points at checkout");
      await page.waitFor("[data-testid='task-answer-primary']:enabled");
      await typeMessage(page, "Keep the points wording as it is.");
      await page.evaluate(`(() => {
        const button = document.querySelector("[data-testid='task-answer-primary']");
        button.click();
        button.click();
      })()`);
      await page.settle();
      const sent = postedTo("/project-chat/commit/send", TASK_COMMIT_BLOCKED);
      if (sent !== 1) throw new Error(`A double press on Send to task sent the refusal ${sent} times.`);
      if (postedTo("/project-chat/send")) throw new Error("Send to task also sent an ordinary message.");
      const draft = await page.evaluate(`document.querySelector(".project-chat-shell textarea[aria-label='Message']").value`);
      if (draft !== "Keep the points wording as it is.") throw new Error(`The message box holds "${draft.slice(0, 120)}".`);
    },
  },
  {
    // A commit that waits for the person's OK, because the task changed a script that runs at a commit. A
    // question in four places (the Pull Request card, the task's row, the line under the reply and Review),
    // amber, and none of them says refused, blocked or failed.
    file: "26-commit-needs-ok.png",
    width: 1440,
    height: 1100,
    async prepare(page) {
      await openTask(page, "Faster gate before a push");
      await page.waitFor("[data-testid='task-answer-primary']");
      await page.waitFor("[data-testid='review-disabled-reason']");
      const read = (code) => page.evaluate(code);
      const card = await read(`document.querySelector("[data-testid='pr-commit-hold']").textContent`);
      for (const part of ["OK to commit?", "This task changed scripts that run on your computer when you commit. Check them, then allow them.", "pre-push -> pnpm gate -> scripts/gate.mjs", "Allow and commit", "Ask the task to undo it"]) {
        if (!card.includes(part)) throw new Error(`The question does not say "${part}": "${card}".`);
      }
      if (await read(`Boolean(document.querySelector("[data-testid='pr-commit-blocked']"))`)) throw new Error("The red refusal is shown for a commit that only waits.");
      if (await read(`document.querySelector("[data-testid='pr-commit-hold-allow']").getAttribute("data-recommended")`) !== "true") throw new Error("Allow and commit is not the main button.");
      const row = await read(`(() => {
        const row = [...document.querySelectorAll(".project-chat-session")]
          .find((el) => el.querySelector(".project-chat-session-title")?.textContent?.trim() === "Faster gate before a push");
        return row?.querySelector(".project-chat-task-stand")?.textContent?.trim() ?? "";
      })()`);
      if (row !== "Needs your OK") throw new Error(`The task's row reads "${row}".`);
      const review = await read(`document.querySelector("[data-testid='review-disabled-reason']").textContent`);
      if (review !== "Waiting for your OK to commit.") throw new Error(`Review says "${review}".`);
      const lines = await read(`JSON.stringify([...document.querySelectorAll(".project-chat-record[data-status='commit-wait']")].map((el) => el.textContent))`);
      if (lines !== JSON.stringify(["Waiting for your OK to commit (see Pull Request)."])) throw new Error(`Under the reply: ${lines}.`);
      const all = [card, row, review, await read(`document.querySelector(".project-chat-transcript, [data-testid='transcript']")?.textContent ?? ""`)].join(" ");
      const wrong = all.match(/refused|blocked|failed|could not/i);
      if (wrong) throw new Error(`A commit that only waits is worded as "${wrong[0]}".`);
      // Amber, not the refusal's red: the card is drawn in the warning colours, not the error ones.
      const colours = await read(`(() => {
        const card = getComputedStyle(document.querySelector("[data-testid='pr-commit-hold']"));
        const shown = (property, value) => {
          const probe = document.createElement("i"); probe.style[property] = value; document.body.append(probe);
          const colour = getComputedStyle(probe)[property]; probe.remove();
          return colour;
        };
        return JSON.stringify({
          background: card.backgroundColor, text: card.color,
          amber: shown("backgroundColor", "var(--warn-soft)"), red: shown("backgroundColor", "var(--err-soft)"),
          amberText: shown("color", "var(--warn-text)"),
        });
      })()`);
      const { background, text, amber, amberText } = JSON.parse(colours);
      if (background !== amber || text !== amberText) throw new Error(`The question is not drawn in amber (${colours}).`);
      // What changed in a file opens in place.
      await page.click("[data-testid='pr-commit-hold'] li:last-child summary");
      await page.waitFor("[data-testid='pr-commit-hold'] li:last-child details[open]");
      for (let attempt = 0; attempt < 50; attempt++) {
        const shown = await read(`[...document.querySelectorAll("[data-testid='pr-commit-hold-diff']")].at(-1).textContent`);
        if (shown.includes("changedSuites")) {
          // Folded again for the picture, so the buttons are in it.
          await page.click("[data-testid='pr-commit-hold'] li:last-child summary");
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error("What changed in the file was not shown.");
    },
  },
  {
    // A plan step that is finished and waits only for the OK to commit. The plan's track, the task's row, the
    // card, Pull Request and Review all say so in amber, with one thing to press, and the card says how many
    // steps are left. With Details open only the card has the button.
    file: "26-plan-step-needs-ok.png",
    // On a phone the bar above the message box has the button, and the track none (`71-phone-needs-you`).
    wideOnly: true,
    width: 1440,
    height: 1000,
    scene() { walkScene.on = true; },
    async prepare(page) {
      resetAutomation();
      const title = "Faster checks before a push";
      await openTask(page, title);
      await page.waitFor("[data-testid='task-answer-primary']");
      await page.waitFor("[data-testid='review-plan-incomplete']");
      await page.waitFor("[data-testid='task-answer-primary']:enabled");
      const seen = JSON.parse(await page.evaluate(`(() => {
        const text = (selector) => document.querySelector(selector)?.textContent.trim() ?? "";
        const colour = (selector) => getComputedStyle(document.querySelector(selector)).color;
        const probe = document.createElement("i"); probe.style.color = "var(--warn-text)"; document.body.append(probe);
        const amber = getComputedStyle(probe).color; probe.remove();
        const row = [...document.querySelectorAll(".project-chat-session")].find((el) => el.querySelector(".project-chat-session-title")?.textContent?.trim() === ${JSON.stringify(title)});
        return JSON.stringify({
          state: text(".plan-track-state"), row: row?.querySelector(".project-chat-task-stand")?.textContent?.trim() ?? "",
          buttons: [...document.querySelectorAll(".plan-track button:not(.plan-track-toggle, .plan-track-step-open)")].map((el) => el.textContent.trim()).join(", "),
          card: text("[data-testid='task-answer-after']"), primary: text("[data-testid='task-answer-primary']"),
          pr: text("[data-testid='pr-commit-hold-plan']"), review: text("[data-testid='review-plan-incomplete']"),
          notAmber: [".plan-track-state", ".plan-track-pill", ".plan-track-step[data-status='waiting'] .plan-track-step-error", "[data-testid='pr-commit-hold']"].filter((selector) => colour(selector) !== amber),
        });
      })()`));
      if (seen.state !== "Needs your OK" || seen.row !== "Needs your OK") throw new Error(`The track reads "${seen.state}" and the row "${seen.row}".`);
      if (seen.buttons !== "" || seen.primary !== "Allow and commit") throw new Error(`The track offers "${seen.buttons}" and the card "${seen.primary}".`);
      if (!seen.card.includes("2 steps are left, and nothing merges until they are finished.")) throw new Error(`The card says "${seen.card}".`);
      if (!seen.pr.startsWith("Step 2/4") || seen.pr !== seen.review) throw new Error(`Pull Request says "${seen.pr}" and Review "${seen.review}".`);
      if (seen.notAmber.length) throw new Error(`Not drawn in amber: ${seen.notAmber.join(", ")}.`);
      await page.snap("26-plan-step-needs-ok");
      await page.click("[data-testid='task-answer-primary']");
      for (let attempt = 0; !postedTo("/project-chat/checks/allow"); attempt++) {
        if (attempt === 40) throw new Error("The card's button did not give the OK.");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    },
  },
  // A plan step that is finished but for a refused commit. While it is the person's, the card has Send to
  // task and nothing else can be pressed on the plan; while automation has it, the task is in Working, nothing is
  // red or says Stopped, and there is nothing to press.
  ...[false, true].map((fixing) => ({
    file: fixing ? "26-plan-step-commit-fixing.png" : "26-plan-step-commit-refused.png",
    wideOnly: true,
    width: 1440,
    height: 1000,
    storage: { "meridian.taskSidebarGroupBy": "status" },
    scene() { walkScene.on = true; walkScene.fixingCommit = fixing; },
    async prepare(page) {
      resetAutomation();
      const title = "Loyalty points on every order";
      await openTask(page, title);
      await page.waitFor("[data-testid='pr-commit-blocked']");
      await page.waitFor(".plan-track-state");
      await page.settle();
      await showWalkRow(page, title);
      await page.settle();
      const seen = JSON.parse(await page.evaluate(`(() => {
        const text = (selector) => document.querySelector(selector)?.textContent.trim() ?? "";
        const colour = (value) => { const probe = document.createElement("i"); probe.style.backgroundColor = value; document.body.append(probe); const read = getComputedStyle(probe).backgroundColor; probe.remove(); return read; };
        const row = [...document.querySelectorAll(".project-chat-session")].find((el) => el.querySelector(".project-chat-session-title")?.textContent?.trim() === ${JSON.stringify(title)});
        return JSON.stringify({
          state: text(".plan-track-state"), row: row?.querySelector(".project-chat-task-stand")?.textContent?.trim() ?? "",
          group: row?.closest(".project-chat-group")?.getAttribute("aria-label") ?? "",
          plan: [...document.querySelectorAll(".plan-track button:not(.plan-track-toggle, .plan-track-step-open)")].map((el) => el.textContent.trim()).join(", "),
          primary: text("[data-testid='task-answer-primary']"), send: text("[data-testid='pr-commit-blocked-send']"),
          callout: text("[data-testid='pr-commit-blocked'] strong"),
          box: colour("var(--panel-subtle)") === getComputedStyle(document.querySelector("[data-testid='pr-commit-blocked']")).backgroundColor ? "quiet" : "red",
          others: [...document.querySelectorAll("button")].map((el) => el.textContent.trim()).filter((label) => /^(Retry|Retry step|Mark done|Skip|Skip step|Resume)$/.test(label)).join(", "),
          stopped: [...document.querySelectorAll(".plan-track, [data-testid='task-review-panel']")].some((el) => /\\bStopped\\b/.test(el.textContent)),
        });
      })()`));
      const want = fixing
        ? { state: "Fixing the commit", group: "Working", plan: "", primary: "", send: "", callout: "Fixing the commit", box: "quiet", others: "", stopped: false }
        : { state: "Commit blocked", row: "Commit blocked", group: "Needs you", plan: "", primary: "Send to task", send: "Send to task", callout: "Commits blocked", box: "red", others: "", stopped: false };
      for (const [name, value] of Object.entries(want)) {
        if (seen[name] !== value) throw new Error(`With ${fixing ? "automation on it" : "the person needed"}, ${name} is "${seen[name]}" and not "${value}".`);
      }
    },
  })),
  {
    // The second button drafts a request to undo the changes, and sends nothing.
    file: "27-commit-needs-ok-undo.png",
    width: 1440,
    height: 1100,
    async prepare(page) {
      await openTask(page, "Faster gate before a push");
      await page.waitFor("[data-testid='task-answer-alt'][data-step='undo_commit_change']");
      await page.waitFor("textarea[aria-label='Message']");
      await page.click("[data-testid='task-answer-alt'][data-step='undo_commit_change']");
      const draft = await page.evaluate(`document.querySelector("textarea[aria-label='Message']").value`);
      if (!draft.startsWith("Undo your changes to the scripts that run when this project commits.") || !draft.includes("pre-push -> pnpm gate -> scripts/gate.mjs")) {
        throw new Error(`The composer holds "${draft.slice(0, 160)}".`);
      }
    },
  },
  {
    // Tool calls as compact rows: a run long enough to scroll in its own window, a failed call, an
    // interrupted one, and one call opened to its output.
    file: "13-tool-activity.png",
    width: 1040,
    height: 980,
    storage: { "meridian.taskDetailsOpen": "0" },
    async prepare(page) {
      await page.waitFor(".project-chat-activity-window[data-scrollable='true']");
      const rows = await page.evaluate(`(() => {
        const first = document.querySelector(".project-chat-activity");
        const line = first.querySelector(".project-chat-activity-line").getBoundingClientRect().height;
        const win = first.querySelector(".project-chat-activity-window").getBoundingClientRect().height;
        return { cards: document.querySelectorAll(".project-chat-tool-group, .project-chat-tool-summary").length, visible: win / line };
      })()`);
      if (rows.cards) throw new Error("A tool call is drawn as a summary card.");
      if (Math.abs(rows.visible - 10) > 0.2) throw new Error(`The activity window shows ${rows.visible.toFixed(1)} rows; it is capped at 10.`);
      await page.click(".project-chat-activity-item[data-status='failed'] .project-chat-activity-button[title^='pnpm test']");
      await page.waitFor(".project-chat-tool-output");
    },
  },
  {
    // The context ring beside the model picker, with its detail pinned open by a click. Measured too: the
    // ring keeps clear of the picker and of Send, and the popover is whole inside the window.
    file: "16-context-ring.png",
    width: 1040,
    height: 720,
    storage: { "meridian.taskDetailsOpen": "0" },
    async prepare(page) {
      // One session per state of the ring, each read from that session's own reading.
      const ring = (level) => `.project-chat-composer:not([hidden]) .context-ring[data-level='${level}']`;
      for (const [title, level] of [["Checkout: Cart API", "warn"], ["Project chat", "danger"], ["Wishlist with sharing", "unknown"]]) {
        await openTask(page, title);
        await page.waitFor(ring(level));
      }
      await openTask(page, "Checkout: Order summary panel");
      await page.waitFor(ring("ok"));
      await page.click(".project-chat-composer .context-ring");
      await page.waitFor(".context-ring-panel[data-pinned='true']");
      const fault = await page.evaluate(`(() => {
        const box = (selector) => document.querySelector(selector).getBoundingClientRect();
        const ring = box(".project-chat-composer .context-ring");
        const apart = (a, b) => a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top;
        for (const other of [".project-chat-composer .chat-model-trigger", ".project-chat-composer .project-chat-send-btn"]) {
          if (!apart(ring, box(other))) return "the ring overlaps " + other;
        }
        const panel = box(".context-ring-panel");
        if (panel.left < 0 || panel.top < 0 || panel.right > innerWidth || panel.bottom > innerHeight) return "the popover leaves the window";
        const top = document.elementFromPoint(panel.left + panel.width / 2, panel.top + 12);
        if (!top?.closest(".context-ring-panel")) return "the popover is covered";
        if (!document.querySelector(".context-ring-panel").textContent.includes("38% used")) return "the popover does not give the share";
        // A task cannot be cleared: no button, and one line on how it gets a fresh session.
        if (document.querySelector(".context-ring-clear")) return "a task's popover offers Clear chat";
        if (!document.querySelector("[data-testid='context-ring-task-note']")?.textContent.includes("change its model")) return "a task's popover does not say how it gets a fresh session";
        if (document.querySelector("[data-testid='clear-chat-nudge']")) return "a task shows the line for a full chat";
      })()`);
      if (fault) throw new Error(`Context ring: ${fault}.`);
    },
  },
  {
    file: "model-picker.png",
    checkOnly: true,
    storage: { "meridian.taskDetailsOpen": "0" },
    async prepare(page) {
      await page.waitFor(".project-chat-transcript");
      await page.evaluate('document.dispatchEvent(new KeyboardEvent("keydown", {key:"q", ctrlKey:true, bubbles:true}))');
      const trigger = ".quick-task-popover .chat-model-trigger";
      const search = ".model-search input";
      const verify = async (expression) => {
        if (!await page.evaluate(expression)) throw new Error(`Picker check failed: ${expression}`);
      };
      const key = (key) => page.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", {
        key: ${JSON.stringify(key)}, bubbles: true, cancelable: true
      }))`);
      const query = (text) => page.evaluate(`(() => {
        const input = document.querySelector(".model-search input");
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, ${JSON.stringify(text)});
        input.dispatchEvent(new Event("input", {bubbles:true}));
      })()`);
      await page.click(trigger);
      await verify('document.activeElement.matches(".model-search input")');
      await verify('document.querySelector(".model-segments [aria-pressed=true]").textContent === "Medium"');
      await verify('document.querySelector(".model-row[data-current=true]").textContent.includes("Opus 5.6")');
      // The second click chooses both provider and effort, without a provider tab or confirmation.
      const codex = '.model-main[title^="Codex"]';
      const row = await page.evaluate(`document.querySelector('${codex}').getBoundingClientRect().toJSON()`);
      await page.mouseTo(row.left + 20, row.top + 10);
      await page.click('.model-row:has(.model-main[title^="Codex"]) [data-level="high"]');
      await verify('document.activeElement.matches(".quick-task-popover .chat-model-trigger") && document.activeElement.textContent.includes("High")');
      await page.click('[aria-label="Dock Quick Task"]');
      await verify('document.activeElement.matches(".quick-task-docked textarea")');
      await page.click(".quick-task-toggle");
      await page.click(".quick-task-toggle");
      await verify('document.querySelector(".quick-task-docked .chat-model-trigger").textContent.includes("High")');
      await page.click('[aria-label="Pop out Quick Task"]');
      await verify('document.querySelectorAll(".quick-task-input").length === 1 && document.activeElement.matches(".quick-task-popover textarea")');
      await page.click(trigger);
      await page.click('.model-row[data-current=true] .model-star');
      await verify('document.querySelector("[aria-label=Favorites] .model-main").ariaPressed === "true"');
      await key("Escape");
      await page.click(trigger);
      await verify('document.querySelectorAll("[aria-label=Favorites] .model-main").length === 1');
      await query("codex");
      await verify('document.querySelectorAll(".model-main").length === 2');
      await key("ArrowDown");
      await key("ArrowRight");
      await verify('document.activeElement.dataset.level === "high"');
      await key("ArrowLeft");
      await verify('document.activeElement.dataset.level === "medium"');
      await key("Escape");
      await page.click(trigger);
      await query("antigravity");
      await key("Enter");
      await verify('document.activeElement.textContent.includes("Neon") && document.activeElement.textContent.includes("High")');
      await page.click(trigger);
      await page.click('.model-segments [data-level="medium"]');
      await verify('document.activeElement.textContent.includes("Medium")');
      await page.click(trigger);
      await page.click('.model-main[title^="OpenCode"]');
      await verify('document.activeElement.textContent.includes("Default")');
      await page.click(trigger);
      await page.click('.model-main[title*="Qwen"]');
      await verify('document.activeElement.textContent.includes("Medium")');
      await page.click(trigger);
      await page.click('.model-main[title^="Muse"]');
      await page.click(trigger);
      await verify('document.querySelector(".model-effort").textContent.includes("no adjustable effort")');
      await page.evaluate('document.querySelector(".quick-task-input").dispatchEvent(new PointerEvent("pointerdown", {bubbles:true}))');
      await verify('!document.querySelector(".chat-model-popover") && !!document.querySelector(".quick-task-popover")');
    },
  },
  // Local models in the picker: the Local group under OpenCode, by server, with state words and the swap line.
  {
    file: "20-model-picker-local.png",
    storage: { "meridian.taskDetailsOpen": "0" },
    async prepare(page) {
      await page.waitFor(".project-chat-transcript");
      await page.evaluate('document.dispatchEvent(new KeyboardEvent("keydown", {key:"q", ctrlKey:true, bubbles:true}))');
      await page.click(".quick-task-popover .chat-model-trigger");
      await page.waitFor(".model-local");
      const seen = await page.evaluate(`(() => {
        const local = document.querySelector(".model-local");
        // The last server block in view: its rows and the swap line of a model started by commands.
        [...local.querySelectorAll(".model-local-server")].at(-1).scrollIntoView({ block: "end" });
        return {
          servers: [...local.querySelectorAll(".model-local-server h6")].map((el) => el.textContent),
          words: [...local.querySelectorAll(".model-state")].map((el) => el.textContent),
          swaps: [...local.querySelectorAll("[data-testid='model-swap']")].map((el) => el.textContent),
        };
      })()`);
      const want = {
        servers: ["Ollama", "Bench llama.cpp", "Workshop PC · server offline"],
        words: ["loaded", "not loaded", "loaded", "not loaded", "server offline"],
        // A model started by saved commands says it stops what its group runs first.
        swaps: ["Unloads sparrow:7b, loads heron:latest", "Stops osprey-9b, starts pipit-2b"],
      };
      if (JSON.stringify(seen) !== JSON.stringify(want)) throw new Error(`The Local group reads ${JSON.stringify(seen)}.`);
    },
  },
  // Picking the model that is not loaded: the server swaps, then the model is the selection, marked local.
  {
    file: "21-model-picker-local-picked.png",
    storage: { "meridian.taskDetailsOpen": "0" },
    async prepare(page) {
      await page.waitFor(".project-chat-transcript");
      await page.evaluate('document.dispatchEvent(new KeyboardEvent("keydown", {key:"q", ctrlKey:true, bubbles:true}))');
      const trigger = ".quick-task-popover .chat-model-trigger";
      await page.click(trigger);
      await page.waitFor(".model-local");
      await page.click('.model-main[title^="Ollama · Heron"]');
      await page.waitFor(`${trigger} [data-testid='model-local-chip']`);
      const label = await page.evaluate(`document.querySelector(${JSON.stringify(trigger)}).textContent`);
      if (!label.includes("Heron") || !label.includes("local")) throw new Error(`The trigger reads "${label}" after picking a local model.`);
      if (await page.evaluate('!!document.querySelector(".chat-model-popover")')) throw new Error("The picker stayed open after the model was ready.");
    },
  },
  {
    file: "22-settings-local-add-endpoint.png",
    async prepare(page) {
      await page.waitFor("[data-testid='task-review-panel']");
      await page.evaluate(`[...document.querySelectorAll("button")].find((el) => el.textContent.trim() === "Settings")?.click()`);
      await page.waitFor(".settings-window");
      await page.click("[data-settings-section='local-models']");
      await page.click("[data-testid='local-add']");
      await page.waitFor("[data-testid='local-endpoint-form']");
      await page.evaluate(`[...document.querySelectorAll(".settings-local-presets button")].find((el) => el.textContent === "LM Studio").click()`);
      const values = await page.evaluate(`[...document.querySelectorAll("[data-testid='local-endpoint-form'] input")].map((el) => el.value)`);
      if (values.join("|") !== "LM Studio|http://127.0.0.1:1234/v1|") throw new Error(`The preset filled ${values.join("|")}.`);
    },
  },
  // The same form sent from another device: the reason stands in place of the form and its buttons.
  {
    file: "22-settings-local-other-device.png",
    async prepare(page) {
      await page.waitFor("[data-testid='task-review-panel']");
      await page.evaluate(`[...document.querySelectorAll("button")].find((el) => el.textContent.trim() === "Settings")?.click()`);
      await page.waitFor(".settings-window");
      await page.click("[data-settings-section='local-models']");
      await page.click("[data-testid='local-add']");
      await page.waitFor("[data-testid='local-endpoint-form']");
      await page.evaluate(`[...document.querySelectorAll(".settings-local-presets button")].find((el) => el.textContent === "LM Studio").click()`);
      await page.evaluate(`document.querySelector("[data-testid='local-endpoint-form']").requestSubmit()`);
      await page.waitFor("[data-testid='local-endpoints-readonly']");
      const left = await page.evaluate(`document.querySelectorAll("[data-testid='local-endpoint-form'], [data-testid='local-add'], .settings-local-server-actions").length`);
      if (left !== 0) throw new Error(`${left} controls that cannot work here are still shown.`);
    },
  },
  {
    file: "23-settings-local-unload-confirm.png",
    async prepare(page) {
      await page.waitFor("[data-testid='task-review-panel']");
      await page.evaluate(`[...document.querySelectorAll("button")].find((el) => el.textContent.trim() === "Settings")?.click()`);
      await page.waitFor(".settings-window");
      await page.click("[data-settings-section='local-models']");
      await page.click("[aria-label='Unload sparrow:7b']");
      await page.waitFor("[role='alertdialog']");
      const question = await page.evaluate(`document.querySelector("[role='alertdialog'] h2").textContent`);
      if (question !== "Unload sparrow:7b?") throw new Error(`The unload question reads "${question}".`);
    },
  },
  // A model started by saved commands: the editor, with the start and stop programs as they were saved.
  {
    file: "24-settings-local-commands.png",
    async prepare(page) {
      await page.waitFor("[data-testid='task-review-panel']");
      await page.evaluate(`[...document.querySelectorAll("button")].find((el) => el.textContent.trim() === "Settings")?.click()`);
      await page.waitFor(".settings-window");
      await page.click("[data-settings-section='local-models']");
      await page.click("[data-testid='local-commands-ep-bench-pipit-2b']");
      await page.waitFor("[data-testid='local-command-form']");
      const values = await page.evaluate(`(() => {
        const form = document.querySelector("[data-testid='local-command-form']");
        form.scrollIntoView({ block: "start" });
        return [...form.querySelectorAll("input")].map((el) => el.value);
      })()`);
      const want = ["C:\\Tools\\llama\\llama-server.exe", "-m C:\\Models\\pipit-2b.gguf --port 8081 --alias pipit-2b",
        "C:\\Tools\\llama\\stop-server.exe", "--port 8081", "gpu-0", "7860"];
      if (JSON.stringify(values) !== JSON.stringify(want)) throw new Error(`The command editor reads ${JSON.stringify(values)}.`);
    },
  },
  {
    file: "25-settings-local-models.png",
    async prepare(page) {
      await page.waitFor("[data-testid='task-review-panel']");
      await page.evaluate(`[...document.querySelectorAll("button")].find((el) => el.textContent.trim() === "Settings")?.click()`);
      await page.waitFor(".settings-window");
      await page.click("[data-settings-section='local-models']");
      await page.waitFor("[data-testid='local-server-default:11434']");
      const rows = await page.evaluate(`[...document.querySelectorAll(".settings-local-server")].map((el) => el.dataset.status)`);
      if (rows.join() !== "running,running,unreachable") throw new Error(`Local models lists ${rows.join()}.`);
    },
  },
  {
    // The updates pop-up with an update for four CLIs. Claude and OpenCode are updated while in use: one
    // quiet line, a plain Update. Codex is in use by another program, named by what it is: the button
    // stays, and reads Update when free. Grok failed. No button is off and nothing says to close anything.
    // Two CLIs need nothing and are not listed, one of them with a terminal tile open.
    file: "40-cli-updates-available.png",
    width: 1040,
    height: 720,
    async prepare(page) {
      await openCliUpdates(page, "available");
      await expectCliUpdates(page, {
        badge: "4",
        rows: ["Claude", "Codex", "OpenCode", "Grok"],
        buttons: ["Update Claude", "Update when free Codex", "Update OpenCode", "Retry Grok"],
        says: [
          "Running sessions keep the old version until they are started again.",
          "In use by Code.exe. The update waits for a free moment.",
          "Process ID 18244", "The update ended with an error (exit code 1). Nothing else was changed.",
        ],
        never: ["Close it", "Close them", "cmd.exe", "outside Meridian"],
      });
      const all = await page.evaluate(`[...document.querySelectorAll(".project-chat-updates-popover button")].find((el) => el.textContent.startsWith("Update all"))?.textContent`);
      if (all !== "Update all (4)") throw new Error(`Update all reads "${all}".`);
    },
  },
  {
    // One click on "Update when free": the new Codex version is downloaded and checked, and the update
    // waits for the program that uses it, with Cancel. Claude, started beside it, is updating although
    // it is in use: nothing waits for anything of Claude's.
    file: "41-cli-updates-waiting.png",
    width: 1040,
    height: 720,
    async prepare(page) {
      await openCliUpdates(page, "available");
      await page.click(".project-chat-updates-popover button[aria-label='Update when free Codex']");
      await expectCliUpdates(page, {
        badge: "4",
        rows: ["Claude", "Codex", "OpenCode", "Grok"],
        buttons: ["Update Claude", "Cancel the Codex update", "Update OpenCode", "Retry Grok"],
        says: ["Version 0.62.0 is downloaded and checked. Waiting for Code.exe to stop using Codex.", "Waiting"],
        never: ["Close it"],
      });
      await page.click(".project-chat-updates-popover button[aria-label='Update Claude']");
      await expectCliUpdates(page, {
        badge: "4",
        rows: ["Claude", "Codex", "OpenCode", "Grok"],
        buttons: ["Cancel the Codex update", "Update OpenCode (off)", "Retry Grok (off)"],
        says: ["Waiting for Code.exe to stop using Codex.", "Updating…"],
      });
    },
  },
  {
    // Claude was updated from this open pop-up while it was in use: a result with no button, no longer
    // counted by the badge, with the line about the sessions that are still running.
    file: "42-cli-updates-updated.png",
    width: 1040,
    height: 720,
    async prepare(page) {
      await openCliUpdates(page, "available");
      await page.click(".project-chat-updates-popover button[aria-label='Update when free Codex']");
      await page.waitFor(".project-chat-updates-popover button[aria-label='Cancel the Codex update']");
      await page.click(".project-chat-updates-popover button[aria-label='Update Claude']");
      await expectCliUpdates(page, {
        badge: "4", rows: ["Claude", "Codex", "OpenCode", "Grok"],
        buttons: ["Cancel the Codex update", "Update OpenCode (off)", "Retry Grok (off)"], says: ["Updating…"],
      });
      finishClaudeUpdate();
      await expectCliUpdates(page, {
        badge: "3",
        rows: ["Claude", "Codex", "OpenCode", "Grok"],
        buttons: ["Cancel the Codex update", "Update OpenCode", "Retry Grok"],
        says: ["Updated to 3.4.3", "Running sessions keep the old version until they are started again.", "Waiting for Code.exe to stop using Codex."],
      });
    },
  },
  {
    // The rest of the same pop-up, checked without a picture: Cancel ends Codex's wait and Codex is
    // offered again; Recheck drops the row that was only a result; so does closing and opening it.
    file: "cli-updates-cancel-recheck.png",
    checkOnly: true,
    width: 1040,
    height: 720,
    async prepare(page) {
      await openCliUpdates(page, "available");
      await page.click(".project-chat-updates-popover button[aria-label='Update when free Codex']");
      await page.waitFor(".project-chat-updates-popover button[aria-label='Cancel the Codex update']");
      await page.click(".project-chat-updates-popover button[aria-label='Update Claude']");
      await page.waitFor(".project-chat-updates-status.is-updating");
      finishClaudeUpdate();
      await page.waitFor(".project-chat-updates-status.is-done");
      await page.click(".project-chat-updates-popover button[aria-label='Cancel the Codex update']");
      await expectCliUpdates(page, {
        badge: "3",
        rows: ["Claude", "Codex", "OpenCode", "Grok"],
        buttons: ["Update when free Codex", "Update OpenCode", "Retry Grok"],
        says: ["Updated to 3.4.3", "In use by Code.exe. The update waits for a free moment."],
      });
      // Closed and opened again: an updated row is not carried into the next opening.
      await page.click(".project-chat-updates-close-btn");
      await page.click(".project-chat-updates-btn");
      await page.waitFor(".project-chat-updates-popover .project-chat-updates-item");
      await expectCliUpdates(page, {
        badge: "3",
        rows: ["Codex", "OpenCode", "Grok"],
        buttons: ["Update when free Codex", "Update OpenCode", "Retry Grok"],
        says: ["In use by Code.exe. The update waits for a free moment."],
      });
      // Recheck: the list is the updates that are left.
      await page.evaluate(`[...document.querySelectorAll(".project-chat-updates-popover button")].find((el) => el.textContent.trim() === "Recheck").click()`);
      await expectCliUpdates(page, {
        badge: "3",
        rows: ["Codex", "OpenCode", "Grok"],
        buttons: ["Update when free Codex", "Update OpenCode", "Retry Grok"],
        says: ["In use by Code.exe. The update waits for a free moment."],
      });
    },
  },
  {
    // Settings -> Updates on the same rows: Claude with two terminal tiles open and a plain Update, the
    // Codex wait with its Cancel and the program's process id as a detail, and "Up to date" for a CLI
    // with a terminal tile open on it. Only the CLIs with nothing to install have a button that is off.
    file: "43-settings-cli-updates.png",
    width: 1040,
    height: 980,
    async prepare(page) {
      setCliUpdatesScene("available");
      await page.waitFor("[data-testid='task-review-panel']");
      await page.evaluate(`[...document.querySelectorAll("button")].find((el) => el.textContent.trim() === "Settings")?.click()`);
      await page.waitFor(".settings-window");
      await page.click("[data-settings-section='updates']");
      await page.waitFor(".cli-updates-row button[aria-label='Update Claude']");
      const before = await page.evaluate(`[...document.querySelectorAll(".cli-updates-row button")].filter((el) => el.disabled).map((el) => el.getAttribute("aria-label")).join(", ")`);
      if (before !== "Update Antigravity, Update Muse") throw new Error(`The buttons that are off before a press: ${before}.`);
      await page.click(".cli-updates-row button[aria-label='Update when free Codex']");
      await page.waitFor(".cli-updates-row button[aria-label='Cancel the Codex update']");
      const text = await page.evaluate(`document.querySelector(".cli-updates").textContent`);
      for (const words of [
        "Running sessions keep the old version until they are started again.", "Open terminal tiles: 2",
        "Waiting to update", "Version 0.62.0 is downloaded and checked. Waiting for Code.exe to stop using Codex.",
        "Process ID 18244", "Up to date", "Open terminal tiles: 1", "Nothing is closed or stopped",
      ]) {
        if (!text.includes(words)) throw new Error(`Settings does not say "${words}".`);
      }
      for (const words of ["External process", "Close it", "Close them", "blocked"]) {
        if (text.includes(words)) throw new Error(`Settings says "${words}".`);
      }
      const off = await page.evaluate(`[...document.querySelectorAll(".cli-updates-row button")].filter((el) => el.disabled).map((el) => el.getAttribute("aria-label")).join(", ")`);
      if (off !== "Update Antigravity, Update Muse") throw new Error(`The buttons that are off: ${off}.`);
    },
  },
  {
    // Project Chat after Clear chat: the conversation before it is a folded divider above the current
    // one, and opens to be read.
    file: "17-new-session-earlier.png",
    storage: { "meridian.taskDetailsOpen": "0" },
    async prepare(page) {
      await openTask(page, "Project chat");
      await page.waitFor(".project-chat-earlier-toggle[aria-expanded='false']");
      const header = await page.evaluate(`document.querySelector(".project-chat-clear-btn").textContent.trim()`);
      if (header !== "Clear chat") throw new Error(`The header button reads "${header}".`);
      await page.click(".project-chat-earlier-toggle");
      await page.waitFor(".project-chat-earlier-body .project-chat-message");
      const read = await page.evaluate(`document.querySelector(".project-chat-earlier-body").textContent`);
      if (!read.includes("Three: the cart, the order summary and the payment page.")) throw new Error(`The earlier session reads "${read}".`);
      // A message of the opened session can be copied from the right-click menu, like one of the chat's own.
      await page.rightClick(".project-chat-earlier-body .project-chat-message[data-role='assistant'] .project-chat-prose");
      await page.waitFor(".ctx-menu [role='menuitem']");
      const first = await page.evaluate(`document.querySelector(".ctx-menu [role='menuitem']").textContent.trim()`);
      if (first !== "Copy message") throw new Error(`The menu on an earlier message starts with "${first}".`);
    },
  },
  {
    // Clear chat asks first, saying in plain words what stays and what goes.
    file: "18-new-session-confirm.png",
    storage: { "meridian.theme": "night-circuit", "meridian.taskDetailsOpen": "0" },
    async prepare(page) {
      await page.waitFor(".project-chat-transcript");
      await holdChatStreamsOpen(page);
      await openTask(page, "Project chat");
      await page.waitFor(".project-chat-clear-btn:enabled");
      await page.click(".project-chat-clear-btn");
      await page.waitFor(".meridian-confirm-dialog");
      const asked = await page.evaluate(`document.querySelector(".meridian-confirm-dialog").textContent`);
      for (const part of ["Clear the chat in", "The conversation is kept", "does not remember this chat", "reads the project's guide and work list again", "tasks and the project's files are not touched", "Clear chat"]) {
        if (!asked.includes(part)) throw new Error(`The question does not say "${part}": "${asked}".`);
      }
    },
  },
  {
    // A task has no Clear chat, in its header or in its right-click menu: its reviews read its one conversation.
    file: "19-new-session-menu.png",
    storage: { "meridian.taskDetailsOpen": "0" },
    async prepare(page) {
      await page.waitFor(".project-chat-transcript");
      const onTask = await page.evaluate(`document.querySelectorAll(".project-chat-clear-btn").length`);
      if (onTask !== 0) throw new Error("A task's header offers Clear chat.");
      await holdChatStreamsOpen(page);
      await openTask(page, "Project chat");
      await page.waitFor(".project-chat-clear-btn:enabled");
      await page.rightClick(".project-chat-message[data-role='assistant'] .project-chat-prose");
      await page.waitFor(".ctx-menu [role='menuitem']");
      const last = await page.evaluate(`[...document.querySelectorAll(".ctx-menu [role='menuitem']")].at(-1).textContent.trim()`);
      if (last !== "Clear chat…") throw new Error(`The menu ends with "${last}".`);
      const off = await page.evaluate(`[...document.querySelectorAll(".ctx-menu [role='menuitem']")].at(-1).getAttribute("aria-disabled")`);
      if (off === "true") throw new Error("Clear chat is disabled in the menu of an idle Project Chat.");
    },
  },
  {
    // A Project Chat at 83%: one amber line above the message box says so and offers Clear chat, and the
    // ring's detail has the same button beside the figures. Both run the header's action. The picture is
    // taken with the detail closed, so the line is in full view.
    file: "20-clear-chat-full.png",
    width: 1040,
    height: 720,
    storage: { "meridian.taskDetailsOpen": "0" },
    async prepare(page) {
      await page.waitFor(".project-chat-transcript");
      await holdChatStreamsOpen(page);
      await openTask(page, "Project chat");
      await page.waitFor("[data-testid='clear-chat-nudge']");
      await page.click(".project-chat-composer .context-ring");
      await page.waitFor(".context-ring-panel[data-pinned='true'] .context-ring-clear:enabled");
      const fault = await page.evaluate(checkFullChat({ phone: false }));
      if (fault) throw new Error(`Clear chat: ${fault}.`);
      // The line's button asks the same question as the header's.
      await page.click("[data-testid='clear-chat-nudge'] .project-chat-pill-btn");
      await page.waitFor(".meridian-confirm-dialog");
      const asked = await page.evaluate(`document.querySelector(".meridian-confirm-title").textContent`);
      if (!asked.startsWith("Clear the chat in")) throw new Error(`The line's button asks "${asked}".`);
      await page.click(".meridian-confirm-cancel");
      await page.waitFor(".project-chat-clear-btn:enabled");
      await page.click(".project-chat-composer .context-ring");
      await page.waitFor(".project-chat-composer .context-ring[aria-expanded='false']");
    },
  },
  {
    // The ring's detail in the same chat, pinned open: Clear chat beside the share in use.
    file: "20a-clear-chat-ring-detail.png",
    width: 1040,
    height: 720,
    storage: { "meridian.taskDetailsOpen": "0" },
    async prepare(page) {
      await page.waitFor(".project-chat-transcript");
      await holdChatStreamsOpen(page);
      await openTask(page, "Project chat");
      await page.waitFor("[data-testid='clear-chat-nudge']");
      await page.click(".project-chat-composer .context-ring");
      await page.waitFor(".context-ring-panel[data-pinned='true'] .context-ring-clear:enabled");
      // Its button asks the header's question, and the detail steps aside for it.
      await page.click(".context-ring-clear");
      await page.waitFor(".meridian-confirm-dialog");
      if (await page.evaluate(`Boolean(document.querySelector(".context-ring-panel"))`)) throw new Error("The ring's detail stays open over the question.");
      await page.click(".meridian-confirm-cancel");
      await page.waitFor(".project-chat-clear-btn:enabled");
      await page.click(".project-chat-composer .context-ring");
      await page.waitFor(".context-ring-panel[data-pinned='true']");
    },
  },
  {
    // While a reply runs nothing can be cleared, and each place says when it can: the header button in its
    // own words, the ring's detail under its button, and no amber line at all.
    file: "21-clear-chat-running.png",
    width: 1040,
    height: 720,
    storage: { "meridian.taskDetailsOpen": "0" },
    async prepare(page) {
      await page.waitFor(".project-chat-transcript");
      await holdChatStreamsOpen(page, { running: true });
      await openTask(page, "Project chat");
      await page.waitFor(".project-chat-clear-btn:disabled .project-chat-clear-btn-when");
      await page.click(".project-chat-composer .context-ring");
      await page.waitFor(".context-ring-panel[data-pinned='true'] .context-ring-clear:disabled");
      const fault = await page.evaluate(`(() => {
        const button = document.querySelector(".project-chat-clear-btn");
        if (button.textContent !== "Clear chatafter this reply") return 'the header button reads "' + button.textContent + '"';
        const when = button.querySelector(".project-chat-clear-btn-when").getBoundingClientRect();
        const header = document.querySelector(".project-chat-header").getBoundingClientRect();
        if (!when.width || when.right > header.right || when.left < header.left) return "the words on the header button are cut off";
        if (document.querySelector("[data-testid='clear-chat-nudge']")) return "the amber line shows while a reply runs";
        const said = document.querySelector("[data-testid='context-ring-clear-when']")?.textContent;
        if (said !== "Clear chat is available after this reply.") return 'the detail says "' + said + '"';
      })()`);
      if (fault) throw new Error(`Clear chat while a reply runs: ${fault}.`);
    },
  },
  {
    // The same full chat on a phone: the header button reads "Clear" and is a finger wide and tall, the
    // amber line fits the screen, and the ring's detail has Clear chat under a finger too.
    file: "22-phone-clear-chat.png",
    ...PHONE,
    storage: { "meridian.taskDetailsOpen": "0" },
    async prepare(page) {
      await page.waitFor(".project-chat-transcript");
      await holdChatStreamsOpen(page);
      await openTask(page, "Project chat");
      await page.waitFor("[data-testid='clear-chat-nudge']");
      await onePhonePane(page, ".project-chat-shell");
      await page.click(".project-chat-composer .context-ring");
      await page.waitFor(".context-ring-panel[data-pinned='true'] .context-ring-clear:enabled");
      const fault = await page.evaluate(checkFullChat({ phone: true }));
      if (fault) throw new Error(`Clear chat on a phone: ${fault}.`);
      // Closed again for the picture: the line and the header button are what a person meets first.
      await page.click(".project-chat-composer .context-ring");
      await page.waitFor(".project-chat-composer .context-ring[aria-expanded='false']");
    },
  },
  {
    // A phone while a reply runs: the header button still fits, and still says when it comes back.
    file: "23-phone-clear-chat-running.png",
    ...PHONE,
    storage: { "meridian.taskDetailsOpen": "0" },
    async prepare(page) {
      await page.waitFor(".project-chat-transcript");
      await holdChatStreamsOpen(page, { running: true });
      await openTask(page, "Project chat");
      await page.waitFor(".project-chat-clear-btn:disabled .project-chat-clear-btn-when");
      await onePhonePane(page, ".project-chat-shell");
      const fault = await page.evaluate(`(() => {
        const box = (el) => el.getBoundingClientRect();
        const button = document.querySelector(".project-chat-clear-btn");
        const when = button.querySelector(".project-chat-clear-btn-when");
        if (when.textContent !== "after this reply" || !box(when).width) return "the header button does not say when it comes back";
        const header = box(document.querySelector(".project-chat-header"));
        if (box(button).right > header.right + 1 || box(when).right > box(button).right + 1) return "the header button is cut off";
        if (document.documentElement.scrollWidth > innerWidth) return "the page scrolls sideways";
        if (document.querySelector("[data-testid='clear-chat-nudge']")) return "the amber line shows while a reply runs";
      })()`);
      if (fault) throw new Error(`Clear chat on a phone while a reply runs: ${fault}.`);
    },
  },
  {
    // The quota strip straight after a restart: the last reading at once, with the line that says how old it is.
    file: "24-usage-old-reading.png",
    wideOnly: true,
    scene() { setUsageScene("old"); },
    async prepare(page) {
      await openTerminals(page);
      await page.waitFor("[data-testid='mc-usage-age']");
      const seen = await page.evaluate(`({
        age: document.querySelector("[data-testid='mc-usage-age']").textContent,
        chips: document.querySelectorAll("[data-testid='mc-usage-chip']").length,
        beforeChips: Boolean(document.querySelector("[data-testid='mc-usage-age']").compareDocumentPosition(document.querySelector("[data-testid='mc-usage-chip']")) & Node.DOCUMENT_POSITION_FOLLOWING),
      })`);
      if (seen.age !== "Last updated 12 min ago") throw new Error(`The strip says "${seen.age}" of a reading twelve minutes old.`);
      if (seen.chips !== 3 || !seen.beforeChips) throw new Error("The age line is not in front of the three account chips.");
    },
  },
  {
    // No network: the figures stay, every account reads stale, and the open detail says when each was last read.
    file: "25-usage-stale-last-read.png",
    wideOnly: true,
    storage: { "meridian.usageStrip.open": "true" },
    scene() { setUsageScene("stale"); },
    async prepare(page) {
      await openTerminals(page);
      await page.waitFor("[data-testid='mc-usage-detail-age']");
      const seen = await page.evaluate(`({
        notes: [...document.querySelectorAll("[data-testid='mc-usage-detail-age']")].map((el) => el.textContent),
        states: [...document.querySelectorAll("[data-testid='mc-usage-chip']")].map((el) => el.dataset.state),
        age: document.querySelector("[data-testid='mc-usage-age']")?.textContent ?? null,
      })`);
      if (seen.age !== "Some figures last read 2 d ago") throw new Error(`The strip lost the age after a failed refresh: ${seen.age}`);
      if (seen.notes.length !== 3 || seen.notes.some((note) => note !== "figures last read 2 d ago")) throw new Error(`The detail says ${JSON.stringify(seen.notes)} of figures two days old.`);
      if (seen.states.some((state) => state !== "stale")) throw new Error(`The chips read ${seen.states.join(", ")}, not stale.`);
    },
  },
  // The walk through "Needs you": every way a task can need a person, opened one after another in a wide
  // window and on a phone. Each picture has to answer, by itself, what happened, what to press and what
  // happens next; the run fails when a card asks for nothing, more or fewer than one button is highlighted,
  // the row says something else, or any of it is cut short.
  ...WALK.flatMap((entry, index) => {
    const n = String(index + 1).padStart(2, "0");
    return [
      {
        file: `70-needs-you-${n}-${entry.slug}.png`,
        wideOnly: true,
        storage: { "meridian.taskSidebarGroupBy": "status" },
        scene: walkStart(entry),
        async prepare(page) {
          resetAutomation();
          await openTask(page, entry.title);
          await page.waitFor("[data-testid='task-answer-primary']");
          await page.settle();
          await showWalkRow(page, entry.title);
          await page.settle();
          const fault = await page.evaluate(walkFault(entry));
          if (fault) throw new Error(`“${entry.title}” in Needs you: ${fault}.`);
        },
      },
      {
        file: `71-phone-needs-you-${n}-${entry.slug}.png`,
        ...PHONE,
        storage: { ...STEP_STORAGE, "meridian.taskSidebarGroupBy": "status" },
        scene: walkStart(entry),
        async prepare(page) {
          resetAutomation();
          await page.waitFor(".project-chat-transcript");
          await tapTask(page, entry.title);
          // Above the message box the bar names the same thing, with a button.
          await tapPhoneTab(page, "Chat");
          const bar = await stepBar(page);
          if (!bar || !bar.label) throw new Error(`“${entry.title}” on a phone: the bar above the message box has no button.`);
          if (bar.faults.length) throw new Error(`“${entry.title}” on a phone: the bar: ${bar.faults.join("; ")}.`);
          await tapPhoneTab(page, "Details");
          await page.waitFor("[data-testid='task-answer-primary']");
          await page.settle();
          await page.evaluate(`document.querySelector("[data-testid='task-answer']").scrollIntoView({ block: "start" })`);
          await page.settle();
          const fault = await page.evaluate(walkFault(entry));
          if (fault) throw new Error(`“${entry.title}” in Needs you, on a phone: ${fault}.`);
        },
      },
    ];
  }),
  // The card's button for a step in the conversation does something that is seen. One press asks the task to
  // finish: a real double click sends one message, the card changes at once, the message is in the conversation
  // and what was being typed is still in the box.
  ...[["", { wideOnly: true }], ["phone-", { ...PHONE, upright: true }]].map(([on, device]) => ({
    file: `73-${on}ask-the-task.png`,
    ...device,
    scene: walkStart({}),
    async prepare(page) {
      resetAutomation();
      await openWithLiveChat(page, "Loyalty tier badges");
      await typeMessage(page, "Also check the badge");
      const button = device.phone ? "[data-testid='phone-next-step-action']" : "[data-testid='task-answer-primary']";
      await page.waitFor(button);
      if (!device.phone) await page.snap("73-before-the-press");
      await page.settle();
      const label = await page.evaluate(`document.querySelector("${button}").textContent.trim()`);
      if (label !== "Ask the task to finish") throw new Error(`The button reads "${label}".`);
      await page.tap(button);
      // Where it was, if it is still there: the second click of a double click.
      await page.evaluate(`document.querySelector("${button}")?.click()`);
      await page.settle();
      if (postedTo("/project-chat/send") !== 1) throw new Error(`A double press sent ${postedTo("/project-chat/send")} messages.`);
      const seen = await page.evaluate(`(() => ({
        card: document.querySelector("[data-testid='task-answer-happened']")?.textContent ?? "",
        bar: document.querySelector("[data-testid='phone-next-step-words']")?.textContent.trim() ?? "",
        draft: document.querySelector(".project-chat-shell textarea[aria-label='Message']").value,
        said: document.querySelector(".project-chat-shell .project-chat-message[data-role='user']")?.textContent ?? "",
      }))()`);
      if (seen.card !== "Asking the task to finish…") throw new Error(`After the press the card says "${seen.card}".`);
      if (device.phone && seen.bar !== "Asking the task to finish…") throw new Error(`After the press the bar says "${seen.bar}".`);
      if (!seen.said.includes("Finish the work those edits belong to")) throw new Error(`The conversation shows "${seen.said}".`);
      if (seen.draft !== "Also check the badge") throw new Error(`The message box holds "${seen.draft}".`);
    },
  })),
  {
    // A message the Bridge refuses: the card says why in the Bridge's words, and the button is still there.
    file: "73-ask-refused.png",
    wideOnly: true,
    scene() { walkScene.on = true; walkScene.refuseSend = "This task is closing."; },
    async prepare(page) {
      resetAutomation();
      await openWithLiveChat(page, "Loyalty tier badges");
      await page.tap("[data-testid='task-answer-primary']");
      await page.waitFor(".task-answer-error");
      const seen = await page.evaluate(`document.querySelector(".task-answer-error").textContent + " | " + document.querySelector("[data-testid='task-answer-primary']")?.textContent`);
      if (seen !== "This task is closing. | Ask the task to finish") throw new Error(`After a refusal the card shows "${seen}".`);
    },
  },
  {
    // A question only the person can answer: the message box takes the focus and is marked, then the mark goes.
    file: "73-reply-to-a-question.png",
    wideOnly: true,
    scene: walkStart({}),
    async prepare(page) {
      resetAutomation();
      await openWithLiveChat(page, "Delivery estimates");
      const look = `(() => {
        const box = document.querySelector(".project-chat-shell .project-chat-composer-card");
        const style = getComputedStyle(box);
        return { focus: document.activeElement === box.querySelector("textarea"), ring: style.outlineStyle === "none" ? 0 : parseFloat(style.outlineWidth), moves: style.animationName !== "none" };
      })()`;
      const before = await page.evaluate(look);
      if (before.focus || before.ring) throw new Error("The message box is marked before anything is pressed.");
      await page.tap("[data-testid='task-answer-primary']");
      const after = await page.evaluate(look);
      if (!after.focus) throw new Error("Reply did not move the focus into the message box.");
      if (after.ring !== 2) throw new Error(`Reply left the message box with a ${after.ring}px ring.`);
      if (after.moves) throw new Error("The ring moves although motion is reduced.");
      await page.snap("73-reply-pressed");
      await new Promise((done) => setTimeout(done, 1_900));
      const later = await page.evaluate(look);
      if (later.ring || !later.focus) throw new Error("The mark on the message box did not go away, or took the focus with it.");
      if (postedTo("/project-chat/send")) throw new Error("Reply sent something.");
    },
  },
  // Held down, the card's buttons look pressed in every theme: the highlighted one, and a second choice.
  ...["celestial", "night-circuit", "dusk"].map((theme) => ({
    file: `73-pressed-${theme}.png`,
    wideOnly: true,
    storage: { "meridian.theme": theme },
    scene: walkStart({}),
    async prepare(page) {
      resetAutomation();
      await openTask(page, "Shipping cost preview");
      const look = (selector) => page.evaluate(`(() => { const s = getComputedStyle(document.querySelector("${selector}")); return [s.backgroundColor, s.boxShadow, s.transform]; })()`);
      for (const selector of ["[data-testid='task-answer-primary']", "[data-testid='task-answer-alt'][data-step='merge_anyway']", "[data-testid='task-answer-alt'][data-step='view_checks']"]) {
        await page.waitFor(selector);
        await page.mouseTo(1, 1);
        await page.settle();
        const rest = await look(selector);
        const letGo = await page.holdDown(selector);
        await page.settle();
        const down = await look(selector);
        if (selector.includes("primary")) await page.snap(`73-pressed-${theme}`);
        await letGo();
        const same = rest.filter((value, index) => value === down[index]).length;
        if (same) throw new Error(`In ${theme}, ${selector} held down looks as it does at rest: ${JSON.stringify([rest, down])}.`);
      }
    },
  })),
  // The app's own update on offer, in every theme: the one filled control on the title bar, readable at rest,
  // under the pointer and held down, with nothing on the bar overlapping or pushed off it down to 601px.
  ...["celestial", "night-circuit", "dusk"].flatMap((theme) => [
    {
      file: `74-update-button-${theme}.png`,
      wideOnly: true,
      storage: { "meridian.theme": theme },
      scene() { setSettingsScene(true); },
      prepare: (page) => checkUpdateButton(page, theme),
    },
    {
      file: `74-phone-update-button-${theme}.png`,
      ...PHONE,
      storage: { "meridian.theme": theme },
      scene() { setSettingsScene(true); },
      async prepare(page) {
        await page.waitFor(UPDATE_BUTTON);
        await phoneOk(page, "the update button on the title bar");
        const fault = await page.evaluate(UPDATE_BAR_FAULT);
        if (fault) throw new Error(`The title bar on a phone: ${fault}.`);
      },
    },
  ]),
  // The same tasks as rows of the list, on a phone: every row's words are whole.
  ...[0, 1, 2, 3].map((screen) => ({
    file: `72-phone-needs-you-rows-${screen + 1}.png`,
    ...PHONE,
    storage: { ...STEP_STORAGE, "meridian.taskSidebarGroupBy": "status" },
    scene() { walkScene.on = true; },
    async prepare(page) {
      resetAutomation();
      await page.waitFor(".project-chat-transcript");
      await tapPhoneTab(page, "Tasks");
      await page.waitFor(".project-chat-session");
      await page.settle();
      const fault = await page.evaluate(`(() => {
        const rows = [...document.querySelectorAll(".project-chat-session")].filter((el) => el.querySelector(".project-chat-task-stand"));
        if (rows.length < ${WALK.length}) return "only " + rows.length + " task rows are listed";
        const first = rows[Math.floor(rows.length * ${screen} / 4)];
        first.scrollIntoView({ block: "start" });
        for (const row of rows) {
          const stand = row.querySelector(".project-chat-task-stand");
          const title = row.querySelector(".project-chat-session-title");
          if (stand.scrollWidth > stand.clientWidth + 1 || stand.scrollHeight > stand.clientHeight + 1) return "the row '" + title.textContent.trim() + "' cuts its words short: '" + stand.textContent.trim() + "'";
          const box = row.getBoundingClientRect();
          if (box.left < 0 || box.right > innerWidth + 1) return "the row '" + title.textContent.trim() + "' is wider than the screen";
        }
        return "";
      })()`);
      if (fault) throw new Error(`The Needs you rows on a phone: ${fault}.`);
    },
  })),
  // Whose turn it is, in every theme and on a phone: the agent at work, Meridian with the next step, and the
  // person's turn, told apart by the icon's shape and by the words.
  ...["celestial", "night-circuit", "dusk"].flatMap((theme) => [
    {
      file: `75-whose-turn-${theme}.png`,
      width: 1440, height: 1200,
      storage: { "meridian.theme": theme, "meridian.taskSidebarGroupBy": "status", "meridian.taskSidebarWidth": "300" },
      scene() { walkScene.on = true; walkScene.turns = true; },
      prepare: (page) => checkTurns(page),
    },
    {
      file: `75-phone-whose-turn-${theme}.png`,
      ...PHONE,
      storage: { ...STEP_STORAGE, "meridian.theme": theme, "meridian.taskSidebarGroupBy": "status" },
      scene() { walkScene.on = true; walkScene.turns = true; },
      prepare: (page) => checkTurns(page, { phone: true }),
    },
  ]),
  {
    file: "75-whose-turn-details.png",
    width: 1440, height: 1200,
    storage: { "meridian.taskSidebarGroupBy": "status", "meridian.taskSidebarWidth": "300" },
    scene() { walkScene.on = true; walkScene.turns = true; },
    prepare: checkTurnDetails,
  },
  // A waiting draft in every state, in every theme and on a phone, then the choice in its editor and its menu.
  ...["celestial", "night-circuit", "dusk"].flatMap((theme) => [
    {
      file: `76-waiting-drafts-${theme}.png`,
      width: 1440, height: 1600,
      storage: { "meridian.theme": theme, "meridian.taskSidebarGroupBy": "status", "meridian.taskSidebarWidth": theme === "dusk" ? "210" : "300" },
      scene() { draftScene.on = true; },
      prepare: (page) => checkDrafts(page),
    },
    {
      file: `76-phone-waiting-drafts-${theme}.png`,
      ...PHONE,
      storage: { ...STEP_STORAGE, "meridian.theme": theme, "meridian.taskSidebarGroupBy": "status" },
      scene() { draftScene.on = true; },
      prepare: (page) => checkDrafts(page, { phone: true }),
    },
    {
      file: `76-draft-editor-choice-${theme}.png`,
      width: 1440, height: 1000,
      storage: { "meridian.theme": theme, "meridian.taskSidebarGroupBy": "status", "meridian.taskSidebarWidth": "300" },
      scene() { draftScene.on = true; },
      async prepare(page) {
        resetAutomation();
        const seen = await checkDraftChoice(page, "Returns: Print the label");
        await page.evaluate(`[...document.querySelectorAll("[data-testid='draft-hold'] input")][1].click()`);
        for (let i = 0; i < 40 && (await seen()).words !== "Waiting for 1/3, then for you"; i++) await new Promise((done) => setTimeout(done, 50));
        const held = await seen();
        if (held.words !== "Waiting for 1/3, then for you" || held.chosen !== "Wait for me") throw new Error(`Held, the editor shows ${JSON.stringify(held)}.`);
      },
    },
    {
      file: `76-draft-menu-choice-${theme}.png`,
      width: 1440, height: 1000,
      storage: { "meridian.theme": theme, "meridian.taskSidebarGroupBy": "status", "meridian.taskSidebarWidth": "300" },
      scene() { draftScene.on = true; },
      async prepare(page) {
        resetAutomation();
        await checkDraftChoice(page, "Barcode labels");
        await openDraftMenu(page, "Barcode labels");
      },
    },
    {
      file: `76-task-then-${theme}.png`,
      width: 1440, height: 1000,
      storage: { "meridian.theme": theme, "meridian.taskSidebarGroupBy": "status", "meridian.taskSidebarWidth": "300" },
      scene() { draftScene.on = true; },
      async prepare(page) {
        resetAutomation();
        await openTask(page, "Returns: Request form");
        await page.waitFor("[data-testid='task-answer-then']");
        const line = await page.evaluate(`(() => { const el = document.querySelector("[data-testid='task-answer-then']"); return { text: el.textContent, lines: Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)) }; })()`);
        if (line.text !== "Then: Returns 2/3: Print the label\u00a0· and 1 more" || line.lines > 1) throw new Error(`What follows reads ${JSON.stringify(line)}.`);
      },
    },
    {
      // Turning it on says that the drafts which are ready stay, and how many there are.
      file: `76-settings-start-drafts-${theme}.png`,
      width: 1440, height: 1100,
      storage: { "meridian.theme": theme },
      scene() { draftScene.on = true; },
      async prepare(page) {
        resetAutomation();
        await page.waitFor(".project-chat-transcript");
        await page.evaluate(`[...document.querySelectorAll("button")].find((el) => el.textContent.trim() === "Settings")?.click()`);
        await page.waitFor(".settings-window");
        await page.click("[data-settings-section='automation']");
        await page.waitFor("[data-testid='automation-autoStartDrafts']");
        await choose(page, "automation-autoStartDrafts", "on");
        await page.waitFor("[data-testid='automation-ready-drafts']");
        const note = await page.evaluate(`document.querySelector("[data-testid='automation-ready-drafts']").textContent`);
        if (note !== "Drafts that are already ready stay for you to start. There is 1 now.") throw new Error(`The note reads "${note}".`);
        await page.evaluate(`document.querySelector("[data-testid='automation-ready-drafts']").scrollIntoView({ block: "center" })`);
      },
    },
  ]),
  {
    file: "76-phone-draft-editor-choice.png",
    ...PHONE,
    storage: { ...STEP_STORAGE, "meridian.taskSidebarGroupBy": "status" },
    scene() { draftScene.on = true; },
    async prepare(page) {
      resetAutomation();
      await checkDraftChoice(page, "Barcode labels");
      await page.evaluate(`document.querySelector("[data-testid='draft-hold']").scrollIntoView({ block: "center" })`);
    },
  },
  {
    file: "76-phone-draft-menu-choice.png",
    ...PHONE,
    storage: { ...STEP_STORAGE, "meridian.taskSidebarGroupBy": "status" },
    scene() { draftScene.on = true; },
    async prepare(page) {
      resetAutomation();
      await page.waitFor(".project-chat-transcript");
      await tapPhoneTab(page, "Tasks");
      await openDraftMenu(page, "Barcode labels");
    },
  },
  {
    file: "76-phone-draft-could-not-start.png",
    ...PHONE,
    storage: { ...STEP_STORAGE, "meridian.taskSidebarGroupBy": "status" },
    scene() { draftScene.on = true; },
    async prepare(page) {
      resetAutomation();
      await page.waitFor(".project-chat-transcript");
      await tapTask(page, "Store credit");
      await page.waitFor(".project-chat-draft-banner[data-state='failed'] .project-chat-draft-banner-more button");
      await page.evaluate(`document.querySelector(".project-chat-draft-banner").scrollIntoView({ block: "center" })`);
    },
  },
  {
    file: "76-phone-task-then.png",
    ...PHONE,
    storage: { ...STEP_STORAGE, "meridian.taskSidebarGroupBy": "status" },
    scene() { draftScene.on = true; },
    async prepare(page) {
      resetAutomation();
      await page.waitFor(".project-chat-transcript");
      await tapTask(page, "Returns: Request form");
      await tapPhoneTab(page, "Details");
      await page.waitFor("[data-testid='task-answer-then']");
    },
  },
  // What was really checked, where the merge is decided: the review, GitHub's checks and the screenshots, each in
  // its own words. No checks ran is said, and is not green. In every theme, and on a phone.
  ...["celestial", "night-circuit", "dusk"].flatMap((theme) => [false, true].map((onPhone) => ({
    file: `77-${onPhone ? "phone-" : ""}merge-facts-${theme}.png`,
    ...(onPhone ? PHONE : { wideOnly: true }),
    storage: { ...(onPhone ? STEP_STORAGE : {}), "meridian.theme": theme },
    async prepare(page) {
      resetStepScene();
      stepScene.noChecks = true;
      await page.waitFor(".project-chat-transcript");
      if (onPhone) await tapTask(page, "Store pickup");
      else await openTask(page, "Store pickup");
      if (onPhone) {
        await tapPhoneTab(page, "Chat");
        const short = REVIEW_RUN.commitSha.slice(0, 7);
        const line = await page.evaluate(`document.querySelector(".phone-next-step-detail")?.textContent ?? ""`);
        if (line !== `Approved ${short} · No checks ran · 2 screenshots`) throw new Error(`The bar says "${line}".`);
        await page.snap(`77-phone-merge-facts-${theme}-bar`);
        await tapPhoneTab(page, "Details");
      }
      await page.waitFor("[data-testid='merge-facts']");
      await page.settle();
      const seen = await page.evaluate(`(() => {
        const facts = [...document.querySelectorAll("[data-testid='merge-facts'] > div")];
        const green = (el) => { const probe = document.createElement("i"); probe.style.color = "var(--ok-text)"; document.body.append(probe); const ok = getComputedStyle(probe).color; probe.remove(); return getComputedStyle(el.querySelector(".merge-fact-mark")).color === ok; };
        return {
          lists: document.querySelectorAll("[data-testid='merge-facts']").length,
          said: facts.map((el) => el.querySelector("dt").textContent + ": " + el.querySelector("dd > span:last-child").textContent),
          green: facts.filter(green).map((el) => el.querySelector("dt").textContent).join(", "),
          merges: [...document.querySelectorAll(".project-chat-details button")].filter((el) => el.getClientRects().length && /merge/i.test(el.textContent)).length,
          wide: document.documentElement.scrollWidth > innerWidth + 1,
        };
      })()`);
      const short = REVIEW_RUN.commitSha.slice(0, 7);
      const want = [`Review: Approved commit ${short}`, `GitHub checks: No checks ran on commit ${short}`, `Screenshots: 2 of commit ${short}: Order summary wide, Order summary narrow`];
      if (JSON.stringify(seen.said) !== JSON.stringify(want)) throw new Error(`The facts read ${JSON.stringify(seen.said)}.`);
      if (seen.lists !== 1 || seen.green !== "Review") throw new Error(`The facts are shown ${seen.lists} times, with green for "${seen.green}".`);
      if (seen.merges !== 1) throw new Error(`Details has ${seen.merges} buttons that merge.`);
      if (seen.wide) throw new Error("The facts make the page scroll sideways.");
    },
  }))),
  // What waits in a folded group shows on the group's own line, in every theme and on every screen. Dusk
  // has the sidebar at its narrowest.
  ...["celestial", "night-circuit", "dusk"].map((theme) => ({
    file: `74-folded-groups-waiting-${theme}.png`,
    storage: { "meridian.theme": theme, "meridian.taskSidebarGroupBy": "date", "meridian.taskDetailsOpen": "0", ...(theme === "dusk" ? { "meridian.taskSidebarWidth": "210" } : {}) },
    scene() { moreProjectsScene.on = true; },
    prepare: (page) => checkFoldedGroups(page, theme),
  })),
  {
    file: "74-phone-folded-groups-waiting.png",
    ...PHONE,
    storage: { "meridian.taskSidebarGroupBy": "date" },
    scene() { moreProjectsScene.on = true; },
    async prepare(page) {
      await phoneTab(page, "Tasks");
      await checkFoldedGroups(page, "phone");
      await onePhonePane(page, ".project-chat-sessions");
    },
  },
  // The form that gives a project its GitHub repository, opened from the card: it stays in the card, its one filled
  // button is the card's, and nothing of it is cut off.
  ...["celestial", "night-circuit", "dusk", "phone"].map((look) => ({
    file: `79-connect-github-${look}.png`,
    ...(look === "phone" ? PHONE : {}),
    storage: { ...(look === "phone" ? STEP_STORAGE : { "meridian.theme": look }), "meridian.taskSidebarGroupBy": "status" },
    scene: walkStart(WALK.find((entry) => entry.slug === "project-not-on-github")),
    async prepare(page) {
      resetAutomation();
      if (look === "phone") {
        await page.waitFor(".project-chat-transcript");
        await tapTask(page, "Store locator");
        await tapPhoneTab(page, "Details");
      } else await openTask(page, "Store locator");
      await page.waitFor("[data-testid='task-answer'][data-blocked='true'] [data-testid='task-answer-primary']");
      await page.evaluate(`document.querySelector("[data-testid='task-answer-primary']").click()`);
      await page.waitFor("[data-testid='task-answer'] [data-testid='connect-github']");
      await page.settle();
      const fault = await page.evaluate(`(() => {
        const card = document.querySelector("[data-testid='task-answer']");
        const form = card.querySelector("[data-testid='connect-github']");
        if (card.querySelectorAll(".task-answer-primary").length !== 1) return "the card does not have exactly one filled button";
        const edge = card.getBoundingClientRect();
        for (const el of form.querySelectorAll("label, input, button, p")) {
          const box = el.getBoundingClientRect();
          if (box.right > edge.right + 1 || box.left < edge.left - 1 || el.scrollWidth > el.clientWidth + 1 && el.tagName !== "INPUT") return "'" + el.textContent.trim() + "' is cut off";
        }
        if (form.querySelector("input:not([type='radio'])").value !== "orchard") return "the name offered is '" + form.querySelector("input:not([type='radio'])").value + "'";
        if (!form.querySelector("input[type='radio']").checked) return "a private repository is not the first choice";
        return null;
      })()`);
      if (fault) throw new Error(`Connecting a project to GitHub: ${fault}.`);
    },
  })),
  // The project's and the model's name on every row, at the sidebar's usual width, however long the words beside
  // them are: whole, or cut off after enough to know them by. A row is taller only when one line cannot hold both.
  ...["celestial", "night-circuit", "dusk"].flatMap((theme) => ["status", "project"].map((groupBy) => ({
    file: `78-sidebar-names-${groupBy}-${theme}.png`,
    width: 1440, height: 1200,
    storage: { "meridian.theme": theme, "meridian.taskSidebarGroupBy": groupBy },
    scene() { walkScene.on = true; },
    async prepare(page) {
      resetAutomation();
      await page.waitFor(".project-chat-task-stand");
      await page.settle();
      const faults = await page.evaluate(`(() => {
        const faults = [];
        const rows = [...document.querySelectorAll(".project-chat-task:not(.project-chat-task-main) > .project-chat-session-row > .project-chat-session")];
        if (rows.length < 20) faults.push("only " + rows.length + " rows are listed");
        for (const row of rows) {
          const title = row.querySelector(".project-chat-session-title").textContent.trim();
          const line = row.querySelector(".project-chat-row-line2");
          const names = [line.querySelector(".project-chat-project-badge"), line.querySelector(".project-chat-session-meta > span")].filter(Boolean);
          for (const el of names) {
            const range = document.createRange();
            range.selectNodeContents(el);
            const whole = range.getBoundingClientRect().width;
            const shown = el.getBoundingClientRect().width;
            if (shown < Math.min(whole, 50)) faults.push("'" + title + "' shows " + Math.round(shown) + " of " + Math.round(whole) + "px of '" + el.textContent + "'");
          }
          const words = line.querySelector(".project-chat-task-stand");
          if (words && words.scrollHeight > words.clientHeight + 1) faults.push("'" + title + "' cuts its words short: " + words.textContent);
          const lines = Math.round(line.getBoundingClientRect().height / 14.3);
          if (lines > 2) faults.push("'" + title + "' takes " + lines + " lines under its title");
        }
        return faults;
      })()`);
      if (faults.length) throw new Error(faults.slice(0, 6).join("; ") + ` (${faults.length} in all)`);
    },
  }))),
  // The sidebar at its narrowest, in every theme, grouped by status so each group a row can sit in is on
  // screen. The run fails when two things on a row share a spot: see `checkSidebarRows`.
  ...["celestial", "night-circuit", "dusk"].map((theme) => ({
    file: `sidebar-rows-${theme}.png`,
    checkOnly: true,
    storage: {
      "meridian.theme": theme, "meridian.taskSidebarWidth": "210", "meridian.taskSidebarGroupBy": "status",
      "meridian.taskDetailsOpen": "0",
    },
    prepare: checkSidebarRows,
  })),
];
