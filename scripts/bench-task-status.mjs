// Measures what the Details panel asks of the Bridge for a selected task: the status read (GET
// /project-chat/status, repeated every 2.5 s while the task runs and every 15 s at rest) and the review
// snapshot read beside it. Nothing here touches a running Meridian: the Bridge code is loaded into this
// process with its own data folder, home folder and task home, on an invented repository, and GitHub is a
// stand-in inside the script that answers after a delay you choose.
//
//   pnpm --filter @meridian/bridge build
//   node scripts/bench-task-status.mjs
//
// Options (all optional):
//   --bridge DIR    a built Bridge folder (has dist/project-chat.js); repeat it to compare builds, run in turn
//   --files N       files in the invented repository (default 20)
//   --repo DIR      use a copy of the git repository in DIR, with its files and history, in place of the
//                   invented one; DIR itself is only read, and the copy has no link back to it
//   --tasks N       open tasks, each with its own copy, three commits and one unsaved edit (default 3)
//   --pr 0|1        whether each task has an open pull request (default 1)
//   --gh-ms N       how long the GitHub stand-in takes to answer (default 50)
//   --gh-down 1     the stand-in never answers: each call fails after --gh-ms, as a timed-out `gh` does
//   --windows N     windows polling the same task at the same moment (default 3)
//   --runs N        reads per case; medians are over them (default 7)
//   --rounds N      times each build is run, in turn (default 1)
//   --load N        processes kept busy while measuring, to stand in for a loaded computer (default 0)
//   --fixture DIR   keep the invented repository in DIR and reuse it next time (default: a temp folder, removed)
//
// Reported per build and case: median time, git processes started and GitHub calls started (these two do
// not move with machine load), and a hash of the answers at rest so two builds can be compared.
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { lazyTranscriptSnapshot } from "../shared/review-transcript.js";

const self = fileURLToPath(import.meta.url);
const repoRoot = resolve(dirname(self), "..");
const median = (list) => [...list].sort((a, b) => a - b)[list.length >> 1];
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const PROJECT = "alpha";

if (process.env.BENCH_STATUS_CHILD) await child(JSON.parse(process.env.BENCH_STATUS_CHILD));
else await parent();

// ---- parent: builds the invented repository once, then runs each build in its own process -----------------
async function parent() {
  const opts = { bridge: [], repo: "", files: 20, tasks: 3, pr: 1, "gh-ms": 50, "gh-down": 0, windows: 3, runs: 7, rounds: 1, load: 0, fixture: "" };
  for (let i = 2; i < process.argv.length; i += 2) {
    const name = process.argv[i].replace(/^--/, "");
    const value = process.argv[i + 1];
    if (!(name in opts) || value === undefined) {
      console.error(`unknown or incomplete option ${process.argv[i]}`);
      process.exit(2);
    }
    if (name === "bridge") opts.bridge.push(resolve(value));
    else if (name === "fixture" || name === "repo") opts[name] = resolve(value);
    else opts[name] = Number(value);
  }
  if (!opts.bridge.length) opts.bridge.push(join(repoRoot, "apps", "bridge"));
  for (const dir of opts.bridge) {
    if (!existsSync(join(dir, "dist", "project-chat.js"))) {
      console.error(`${dir} has no dist/project-chat.js: build the Bridge first`);
      process.exit(2);
    }
  }
  const dir = opts.fixture || mkdtempSync(join(tmpdir(), "bench-task-status-"));
  const burners = [];
  try {
    const fixture = makeFixture(dir, opts);
    for (let i = 0; i < opts.load; i++) burners.push(spawn(process.execPath, ["-e", "for(;;){}"], { stdio: "ignore" }));
    const results = new Map();
    for (let round = 0; round < opts.rounds; round++) {
      for (const bridge of opts.bridge) {
        const out = await runChild({ ...opts, marker: fixture.marker, bridge, dir, data: join(dir, `data-${randomUUID().slice(0, 8)}`) });
        if (!results.has(bridge)) results.set(bridge, []);
        results.get(bridge).push(out);
      }
    }
    const pad = (text, width) => String(text).padEnd(width);
    console.log(`repository: ${opts.repo ? `a copy of ${opts.repo} (${fixture.files} files, ${fixture.commits} commits)` : `${opts.files} files`}, ${opts.tasks} tasks, pull request ${opts.pr ? "open" : "none"}; GitHub ${opts["gh-down"] ? "never answers (fails after" : "answers in"} ${opts["gh-ms"]} ms${opts["gh-down"] ? ")" : ""}; ${opts.runs} reads per case, ${opts.rounds} round(s)${opts.load ? `; ${opts.load} busy processes` : ""}`);
    const hashes = new Set();
    for (const [bridge, rounds] of results) {
      console.log(`\n${bridge}`);
      console.log(`  ${pad("case", 62)}${pad("median ms", 11)}${pad("git", 6)}gh`);
      for (const label of rounds[0].cases.map((row) => row.label)) {
        const rows = rounds.map((round) => round.cases.find((row) => row.label === label));
        console.log(`  ${pad(label, 62)}${pad(median(rows.map((row) => row.ms)), 11)}${pad(median(rows.map((row) => row.git)), 6)}${median(rows.map((row) => row.gh))}`);
      }
      console.log(`  a pull request merged outside shows as merged on read number ${rounds[0].mergedOnRead}`);
      console.log(`  answers at rest: ${[...new Set(rounds.map((round) => round.hash))].join(", ")}`);
      for (const round of rounds) hashes.add(round.hash);
    }
    if (results.size > 1) console.log(`\nanswers at rest are ${hashes.size === 1 ? "identical across builds and rounds" : "DIFFERENT between builds or rounds"}`);
    process.exitCode = hashes.size === 1 ? 0 : 1;
  } finally {
    for (const burner of burners) burner.kill();
    if (!opts.fixture) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

function runChild(config) {
  return new Promise((done, fail) => {
    const home = join(config.dir, "home");
    const run = spawn(process.execPath, [self], {
      stdio: ["ignore", "pipe", "inherit"],
      env: { ...process.env, HOME: home, USERPROFILE: home, BENCH_STATUS_CHILD: JSON.stringify(config) },
    });
    let out = "";
    run.stdout.on("data", (chunk) => { out += chunk; });
    run.on("error", fail);
    run.on("exit", (code) => {
      rmSync(config.data, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      const line = out.split("\n").find((text) => text.startsWith("RESULT "));
      if (code !== 0 || !line) fail(new Error(`the run for ${config.bridge} failed (exit ${code})`));
      else done(JSON.parse(line.slice(7)));
    });
  });
}

/** One repository with a bare `origin`, and a copy per task on its own branch. Dates are fixed, so the
 *  commit ids and with them the answers are the same every time it is built. */
function makeFixture(dir, opts) {
  const marker = join(dir, `fixture-${opts.repo ? "repo" : opts.files}-${opts.tasks}.json`);
  if (existsSync(marker)) return { marker, ...JSON.parse(readFileSync(marker, "utf8")).size };
  rmSync(dir, { recursive: true, force: true });
  const home = join(dir, "home");
  const repo = join(dir, "projects", PROJECT);
  const origin = join(dir, "origin.git");
  for (const made of [home, repo, join(dir, "tasks", PROJECT)]) mkdirSync(made, { recursive: true });
  const env = {
    ...process.env, HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Bench", GIT_AUTHOR_EMAIL: "bench@example.invalid", GIT_COMMITTER_NAME: "Bench", GIT_COMMITTER_EMAIL: "bench@example.invalid",
    GIT_AUTHOR_DATE: "2026-01-20T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-20T00:00:00Z",
  };
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 28 }).toString().trim();
  if (opts.repo) {
    // Its own objects, its checked-out commit as `main`, and no remote: nothing here can reach DIR again.
    rmSync(repo, { recursive: true, force: true });
    git(dir, "clone", "-q", "--no-hardlinks", "--no-local", opts.repo, repo);
    git(repo, "checkout", "-q", "-B", "main");
    git(repo, "remote", "remove", "origin");
    mkdirSync(join(repo, "dir0"), { recursive: true });
    writeFileSync(join(repo, "dir0", "file0.txt"), "file 0\n");
  } else {
    git(repo, "init", "-q", "-b", "main");
    for (let i = 0; i < opts.files; i++) {
      const folder = join(repo, `dir${i % 200}`);
      if (i < 200) mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, `file${i}.txt`), `file ${i}\n`);
    }
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "Start");
  git(dir, "clone", "-q", "--bare", repo, origin);
  git(repo, "remote", "add", "origin", origin);
  git(repo, "fetch", "-q", "origin");
  const base = git(repo, "rev-parse", "HEAD");
  const tasks = [];
  for (let i = 0; i < opts.tasks; i++) {
    const branch = `task/bench-${i}`;
    const folder = join(dir, "tasks", PROJECT, `bench-${i}`);
    git(repo, "worktree", "add", "-q", "-b", branch, folder, base);
    for (let n = 0; n < 3; n++) {
      writeFileSync(join(folder, "dir0", `task${i}-${n}.txt`), `work ${n}\n`);
      writeFileSync(join(folder, "dir0", "file0.txt"), `file 0, task ${i}, change ${n}\n`);
      git(folder, "add", "-A");
      git(folder, "commit", "-q", "-m", `Task ${i}: change ${n}`);
    }
    git(folder, "push", "-q", "origin", branch);
    writeFileSync(join(folder, "dir0", "file0.txt"), "an edit that is not committed\n");
    writeFileSync(join(folder, "notes.txt"), "a file git does not know\n");
    tasks.push({ session: `bench-${i}`, branch, folder, base, tip: git(folder, "rev-parse", "HEAD") });
  }
  // `origin` moves on by one commit, so every task is one behind its base.
  writeFileSync(join(repo, "moved-on.txt"), "moved on\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "Move on");
  git(repo, "push", "-q", "origin", "main");
  git(repo, "fetch", "-q", "origin");
  const size = { files: git(repo, "ls-files").split("\n").length, commits: Number(git(repo, "rev-list", "--count", "HEAD")) };
  writeFileSync(marker, JSON.stringify({ repo, tasks, size }));
  return { marker, ...size };
}

// ---- child: one build, loaded into this process, with every git and GitHub call counted ----------------
async function child(config) {
  const { repo, tasks } = JSON.parse(readFileSync(config.marker, "utf8"));
  const load = (file) => import(pathToFileURL(join(config.bridge, "dist", file)).href);
  const { ProjectChat } = await load("project-chat.js");
  const { runGit } = await load("sessions/git-runner.js");
  const { createReviewFeature } = await load("features/review.js");

  const counts = { git: 0, gh: 0, ghOpen: 0 };
  const git = (args, cwd, timeoutMs) => { counts.git++; return runGit(args, cwd, timeoutMs); };
  const github = { merged: false };
  const gh = async (args, _cwd, timeoutMs = 60_000) => {
    counts.gh++;
    counts.ghOpen++;
    try {
      await sleep(config["gh-down"] ? Math.min(config["gh-ms"], timeoutMs) : config["gh-ms"]);
      if (config["gh-down"]) return { code: 1, stdout: "", stderr: "gh did not answer in time." };
      if (args[0] === "pr" && args[1] === "list") return { code: 0, stdout: "[]", stderr: "" };
      const task = tasks.find((row) => args[2] === prUrl(row));
      if (args[0] !== "pr" || args[1] !== "view" || !task) return { code: 1, stdout: "", stderr: "no pull requests found" };
      return {
        code: 0, stderr: "",
        stdout: JSON.stringify({
          number: prNumber(task), url: prUrl(task), state: github.merged ? "MERGED" : "OPEN", baseRefName: "main", mergeable: "MERGEABLE", headRefOid: task.tip,
        statusCheckRollup: [{ __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "SUCCESS" }],
        mergedAt: github.merged ? "2026-01-21T00:00:00Z" : null, mergeCommit: github.merged ? { oid: "a".repeat(40) } : null,
        }),
      };
    } finally {
      counts.ghOpen--;
    }
  };
  const prNumber = (task) => 100 + tasks.indexOf(task);
  const prUrl = (task) => `https://example.invalid/bench/repo/pull/${prNumber(task)}`;

  mkdirSync(config.data, { recursive: true });
  const rows = {};
  for (const task of tasks) {
    rows[`${PROJECT}\u0000${task.session}`] = {
      provider: "claude", model: "claude:model-a", sessionId: randomUUID(), messageCount: 4, project: PROJECT, session: task.session, kind: "task",
      title: `Bench task ${task.session}`, createdAt: "2026-01-20T00:00:00.000Z", updatedAt: "2026-01-20T00:00:00.000Z", lastTurnAt: "2026-01-20T00:00:00.000Z",
      root: repo, folder: task.folder, branch: task.branch, baseBranch: "main", base: task.base, lastCommitSha: task.tip, commits: 3,
      lastCommitModel: "claude:model-a", lastTurn: { outcome: "finished", at: "2026-01-20T00:00:00.000Z" },
      ...(config.pr ? { pr: { number: prNumber(task), url: prUrl(task), state: "open", base: "main", headSha: task.tip } } : {}),
    };
  }
  writeFileSync(join(config.data, "project-chat.json"), JSON.stringify(rows));
  const registry = join(config.data, "projects.json");
  writeFileSync(registry, JSON.stringify([{ key: PROJECT, folder: repo }]));

  const chat = new ProjectChat(config.data, {
    taskHome: join(config.dir, "tasks"), git, gh, idlePruneDelayMs: 3_600_000,
    findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
  });
  const feature = createReviewFeature({
    config: { appDataDir: config.data, maxBodyBytes: 1_000_000 }, options: { registryPath: registry },
    requireAuth: () => true, isClosing: () => false, log: () => {},
  }, chat);
  // The review runner takes its git from its own settings; give it the counted one.
  feature.runner.deps = { ...feature.runner.deps, git };

  const project = { key: PROJECT, folder: repo };
  // The Details panel's read. An older build takes no third argument and waits for GitHub in the read.
  const status = (task) => chat.projectStatus(project, task.session, { github: "background" });
  // The review GET and the stream's opening snapshot both omit transcripts. A matching status HEAD
  // does not trigger a third read. Measure the Bridge work, excluding transport and rendering time.
  const snapshot = async (task) => lazyTranscriptSnapshot(await feature.runner.snapshot(PROJECT, task.session));
  const open = (task) => Promise.all([status(task), snapshot(task), snapshot(task)]);
  const measure = async (fn) => {
    const before = { ...counts };
    const start = performance.now();
    await fn();
    return { ms: performance.now() - start, git: counts.git - before.git, gh: counts.gh - before.gh };
  };
  const cases = [];
  const record = (label, samples) => cases.push({
    label, ms: Math.round(median(samples.map((row) => row.ms))), git: median(samples.map((row) => row.git)), gh: median(samples.map((row) => row.gh)),
  });
  const repeat = async (fn) => {
    const samples = [];
    for (let i = 0; i < config.runs; i++) {
      samples.push(await measure(fn));
      await sleep(40);
    }
    return samples;
  };
  /** Waits for GitHub calls a read left running, so the next case starts from rest. */
  const rest = async () => { while (counts.ghOpen > 0) await sleep(10); await sleep(20); };

  try {
    const [first] = tasks;
    // Each task looked at once, straight after a start.
    record(`first look at each of ${tasks.length} tasks after a start, in turn (total)`, [await measure(async () => { for (const task of tasks) await open(task); })]);
    await rest();
    record(`second look at each of ${tasks.length} tasks, in turn (total)`, [await measure(async () => { for (const task of tasks) await open(task); })]);
    await rest();
    record("poll: status of the selected task", await repeat(() => status(first)));
    await rest();
    record("select a task: status and two slim review reads", await repeat(() => open(first)));
    await rest();
    record("one review read", await repeat(() => snapshot(first)));
    await rest();
    record(`${config.windows} windows polling the same task at once`, await repeat(() => Promise.all(Array.from({ length: config.windows }, () => status(first)))));
    await rest();

    const strip = (value) => JSON.parse(JSON.stringify(value).split(config.dir.replace(/\\/g, "\\\\")).join("<dir>"));
    const answers = [];
    // At rest: a read that says GitHub is still being asked is read again once GitHub has answered.
    const settled = async (task) => {
      for (;;) {
        const answer = await status(task);
        if (!answer.task?.githubPending) return answer;
        await rest();
      }
    };
    for (const task of tasks.slice(0, 3)) answers.push(strip(await settled(task)), strip(await snapshot(task)));
    await rest();
    const hash = createHash("sha256").update(JSON.stringify(answers)).digest("hex").slice(0, 16);

    // A pull request merged on GitHub, outside Meridian: which read first says so.
    let mergedOnRead = "none (no pull request, or GitHub does not answer)";
    if (config.pr && !config["gh-down"]) {
      // Reads far enough apart that each may ask GitHub, as the panel's are at rest.
      await sleep(5_200);
      github.merged = true;
      for (let read = 1; read <= 4; read++) {
        if ((await status(first)).task?.pr?.state === "merged") { mergedOnRead = String(read); break; }
        await rest();
        await sleep(5_200);
      }
    }
    process.stdout.write(`RESULT ${JSON.stringify({ cases, hash, mergedOnRead })}\n`);
  } finally {
    await feature.stop().catch(() => {});
    await chat.dispose().catch(() => {});
  }
  process.exit(0);
}
