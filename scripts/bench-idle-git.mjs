// node scripts/bench-idle-git.mjs 60 idle [base-dist candidate-dist]
// Three one-minute samples per build. With --fast, advance the Bridge clock between rounds
// instead of sleeping. Counts then describe 15 rounds, not a wall-clock minute.
import cp from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const fast = process.argv.includes("--fast");
const [size = "10", mode = "idle", ...builds] = process.argv.slice(2).filter(x => x !== "--fast");
const projects = size === "1" ? [1] : size === "10" ? [4, 2, 2, 1, 1, 0, 0, 0, 0] : [22, 11, 8, 5, 4, 3, 3, 2, 2];
if (!["1", "10", "60"].includes(size) || !["idle", "busy", "tabs", "build", "fail", "large"].includes(mode)) throw Error("Unknown workload");

async function bridge(dist) {
  const exec = cp.execFile, watch = fs.watch;
  let git = 0, blockMs = 0, watches = 0;
  cp.execFile = (file, args, ...rest) => {
    if (/(^|[\\/])gh(\.exe)?$/i.test(file)) return exec(process.execPath, ["-e", "process.exit(1)"], ...rest);
    if (!/(^|[\\/])git(\.exe)?$/i.test(file)) return exec(file, args, ...rest);
    const start = performance.now();
    const child = exec(file, args, ...rest);
    git++;
    blockMs += performance.now() - start;
    return child;
  };
  fs.watch = (path, ...args) => {
    if (mode === "fail" && String(path).startsWith(process.env.MERIDIAN_TASK_HOME)) throw Error("No watch");
    const watcher = watch(path, ...args);
    watches++;
    return watcher.once("close", () => watches--);
  };
  syncBuiltinESMExports();
  process.on("message", tick => {
    if (fast) Date.now = () => tick;
    process.send({ git, blockMs, watches });
  });
  await import(pathToFileURL(join(dist, "index.js")));
}

function seed(home, data, tasks) {
  const rows = {}, registry = [];
  let selected;
  const git = (cwd, ...args) => cp.execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();
  for (const dir of [join(home, ".meridian"), data, tasks]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(join(home, ".gitconfig"), "[user]\n name = Test\n email = test@example.invalid\n[core]\n autocrlf = false\n");
  for (const [i, open] of projects.entries()) {
    const key = "proj" + i, root = join(home, key), origin = root + "-origin.git";
    registry.push({ key, folder: root, name: key });
    git(home, "init", "-q", "-b", "main", root);
    for (let j = 0; j < 20; j++) fs.mkdirSync(join(root, "d" + j));
    for (let j = 0; j < (mode === "large" ? 50000 : 300); j++) fs.writeFileSync(join(root, "d" + j % 20, j + ".txt"), "file " + j);
    git(root, "add", "-A");
    git(root, "commit", "-qm", "initial");
    git(home, "clone", "-q", "--bare", root, origin);
    git(root, "remote", "add", "origin", origin);
    git(root, "fetch", "-q", "origin");
    const base = git(root, "rev-parse", "HEAD");
    for (let j = i; j < 340; j += projects.length) {
      const session = randomUUID(), folder = join(tasks, key, "copy" + j), branch = "task/t" + j;
      const landed = j >= open * projects.length;
      if (!landed) {
        git(root, "worktree", "add", "-qb", branch, folder, "main");
        fs.writeFileSync(join(folder, "change.txt"), "work");
        git(folder, "add", "change.txt");
        git(folder, "commit", "-qm", "change");
        selected ??= { key, session, folder };
      }
      rows[key + "\0" + session] = { project: key, session, root, folder, branch, base, baseBranch: "main",
        provider: "claude", model: "claude:test", sessionId: randomUUID(), messageCount: 1, title: "Task " + j,
        commits: 1, landed, done: landed, linked: [], seeded: [] };
    }
  }
  fs.writeFileSync(join(home, ".meridian", "projects.json"), JSON.stringify(registry));
  fs.writeFileSync(join(data, "project-chat.json"), JSON.stringify(rows));
  return selected;
}

async function measure(dist, selected, port, token) {
  const child = cp.fork(fileURLToPath(import.meta.url), [size, mode, dist, ...(fast ? ["--fast"] : [])], { silent: true });
  const burners = [];
  let writer;
  try {
    child.stderr.pipe(process.stderr);
    await new Promise((ok, fail) => {
      child.once("exit", () => fail(Error("Bridge exited")));
      child.stdout.on("data", data => { if (String(data).includes("listening on")) ok(); });
    });
    const get = async path => {
      const r = await fetch("http://127.0.0.1:" + port + "/project-chat/" + path, { headers: { Authorization: "Bearer " + token } });
      if (!r.ok) throw Error(path + " " + r.status);
      return r.json();
    };
    const tab = i => Promise.all([...projects.map((_, j) => get("sessions?project=proj" + j)),
      ...(i % 4 ? [] : ["status", "review"].map(k => get(k + "?project=" + selected.key + "&session=" + selected.session)))]);
    const first = await tab(0);
    if (first.flatMap(x => x.sessions ?? []).filter(x => x.kind === "task" && !x.landed).length !== Number(size)) throw Error("Unexpected task count");
    await sleep(18000);
    if (mode === "busy") for (let i = 0; i < 16; i++) burners.push(cp.spawn(process.execPath, ["-e", "for(;;){}"], { stdio: "ignore" }));
    if (mode === "build") writer = setInterval(() => fs.writeFileSync(join(selected.folder, "output"), String(Date.now())), 20);
    let tick = Date.now() + 61000;
    const sample = async () => { child.send(tick); return (await once(child, "message"))[0]; };
    let previous = await sample();
    for (let run = 0; run < 3; run++) {
      const times = [];
      for (let i = 0; i < 15; i++) {
        const start = performance.now();
        await Promise.all(Array.from({ length: mode === "tabs" ? 3 : 1 }, () => tab(i)));
        times.push(Math.round(performance.now() - start));
        await sleep(fast ? 10 : Math.max(0, 4000 - times.at(-1)));
        tick += 4001;
        if (fast) await sample();
      }
      const current = await sample();
      times.sort((a, b) => a - b);
      console.log(dist, { git: current.git - previous.git, blockMs: Math.round(current.blockMs - previous.blockMs),
        watches: current.watches, medianMs: times[7], p90Ms: times[13] });
      previous = current;
    }
  } finally {
    clearInterval(writer);
    for (const burner of burners) burner.kill();
    child.kill();
    if (child.exitCode === null && !child.signalCode) await once(child, "exit");
  }
}

if (process.send && process.env.MERIDIAN_IDLE_BENCH === "1") await bridge(builds[0]);
else {
  const home = fs.mkdtempSync(join(tmpdir(), "idle-git-"));
  const data = join(home, "data"), tasks = join(home, "tasks"), token = randomUUID();
  const stub = http.createServer((_, res) => res.end("[]")).listen(0, "127.0.0.1");
  try {
    await once(stub, "listening");
    const probe = http.createServer().listen(0, "127.0.0.1");
    await once(probe, "listening");
    const port = probe.address().port;
    probe.close();
    if (port <= 18760) throw Error("Retry with a high port");
    Object.assign(process.env, { MERIDIAN_IDLE_BENCH: "1", MERIDIAN_BRIDGE_PORT: String(port), MERIDIAN_APP_DATA: data, MERIDIAN_TASK_HOME: tasks,
      HOME: home, USERPROFILE: home, APPDATA: join(home, "roaming"), LOCALAPPDATA: join(home, "local"),
      MERIDIAN_TERMHOST_ORIGIN: "http://127.0.0.1:" + stub.address().port });
    const selected = seed(home, data, tasks);
    fs.writeFileSync(join(data, "daemon-token"), token);
    for (const dist of builds.length ? builds : ["apps/bridge/dist"]) await measure(resolve(dist), selected, port, token);
  } finally {
    stub.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
}
