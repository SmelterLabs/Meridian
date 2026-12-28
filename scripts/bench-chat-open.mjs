// How long opening a saved chat or task takes until its conversation is on screen, when its CLI is not
// running (after a Bridge restart, after the idle timeout, past the idle-CLI cap), and what a Send typed
// right after costs. It drives the built ProjectChat in this process with the repository's fake CLI
// (apps/bridge/src/project-chat/fake-cli.mjs) behind a wrapper that can start slowly, never answer, or exit
// during the handshake. Everything is in a scratch folder under the system's temporary folder: no real
// Bridge, project, chat or model is read, started or changed.
//
//   pnpm --filter @meridian/bridge build
//   node scripts/bench-chat-open.mjs [--bridge DIR]... [--runs N] [--only name,name] [--wait ms]
//
// --bridge is a folder that holds a built Bridge (dist/project-chat.js); it defaults to apps/bridge. Repeat
// it to compare builds: they are run in turn, case by case, so a busy computer slows both alike.
// --wait is how long a case waits for a conversation that never shows (default 6000).
//
// Printed per case and build, as medians over the runs: `shown ms` (open -> conversation on screen),
// `CLI starts before shown`, `messages`, `snapshot KB` (the conversation first shown) and `all snapshots
// KB` (every whole-conversation snapshot the tab was sent); these four do not depend on how busy the computer
// is. Then `live ms` (open -> the CLI is up and the chat is live), `reply ms` (open -> the end of the reply
// to a message sent as soon as the conversation shows), and what the chat says when its CLI fails.
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const REPO = resolve(dirname(SELF), "..");
const FAKE_CLI = join(REPO, "apps", "bridge", "src", "project-chat", "fake-cli.mjs");

// ---- The CLI stand-in: the repository's fake CLI, after a start delay or with a start-up fault.
if (process.argv[2] === "--cli") {
  const fault = process.env.BENCH_CLI_FAULT ?? "";
  await sleep(Number(process.env.BENCH_CLI_START_MS || 0));
  if (fault === "exit") {
    process.stderr.write("bench: this CLI is not signed in\n");
    process.exit(7);
  }
  if (fault === "silent") {
    // Reads what it is sent and never answers, until its input closes.
    process.stdin.resume();
    await new Promise((done) => process.stdin.once("close", done));
    process.exit(0);
  }
  process.argv.splice(2, 1);
  await import(pathToFileURL(FAKE_CLI).href);
  await new Promise(() => {});
}

// ---- The benchmark.
const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i < 0 ? undefined : args.splice(i, 2)[1]; };
const bridges = [];
for (let dir; (dir = flag("--bridge")) !== undefined;) bridges.push(resolve(dir));
if (!bridges.length) bridges.push(join(REPO, "apps", "bridge"));
const runs = Number(flag("--runs") ?? 5);
const only = flag("--only")?.split(",");
const waitMs = Number(flag("--wait") ?? 6000);
for (const dir of bridges) {
  if (!existsSync(join(dir, "dist", "project-chat.js"))) {
    console.error(`${dir} has no dist/project-chat.js: build the Bridge first`);
    process.exit(2);
  }
}

const homeKeys = ["USERPROFILE", "HOME", "MERIDIAN_APP_DATA", "MERIDIAN_TASK_HOME", "APPDATA", "LOCALAPPDATA"];
const originalHomes = homeKeys.map((name) => [name, process.env[name]]);
const scratch = mkdtempSync(join(tmpdir(), "meridian-bench-open-"));
// Nothing the Bridge code reads from the home or data folders may be the real one.
for (const name of homeKeys) process.env[name] = scratch;

const builds = [];
for (const dir of bridges) {
  const { ProjectChat } = await import(pathToFileURL(join(dir, "dist", "project-chat.js")).href);
  builds.push({ name: bridges.length > 1 ? dir.slice(REPO.length + 1) || dir : "build", ProjectChat });
}

const median = (values) => {
  const known = values.filter((value) => typeof value === "number");
  return known.length ? [...known].sort((a, b) => a - b)[known.length >> 1] : null;
};

/** One browser tab, as the Bridge sees it: every line it is sent, stamped on arrival. */
function openTab() {
  class TabResponse extends EventEmitter {
    destroyed = false;
    writableEnded = false;
    writableLength = 0;
    socket = { setNoDelay() {} };
    flushHeaders() {}
    writeHead() { return this; }
    end() {}
    destroy() { tab.leave(); }
    write(chunk) {
      const at = performance.now();
      for (const line of chunk.split("\n")) {
        if (!line.trim()) continue;
        const event = { at, bytes: Buffer.byteLength(line), ...JSON.parse(line) };
        tab.events.push(event);
        for (const waiter of [...tab.waiters]) {
          if (!waiter.test(event)) continue;
          tab.waiters.splice(tab.waiters.indexOf(waiter), 1);
          waiter.resolve(event);
        }
      }
      return true;
    }
  }
  const res = new TabResponse();
  const tab = { res, events: [], waiters: [] };
  /** The first event that passes `test`, one already received included; null after `ms`. */
  tab.next = (test, ms = 30_000) => {
    const seen = tab.events.find(test);
    if (seen) return Promise.resolve(seen);
    return new Promise((resolveNext) => {
      const waiter = { test, resolve: resolveNext };
      tab.waiters.push(waiter);
      setTimeout(() => {
        const i = tab.waiters.indexOf(waiter);
        if (i >= 0) { tab.waiters.splice(i, 1); resolveNext(null); }
      }, ms).unref();
    });
  };
  tab.leave = () => { if (!res.destroyed) { res.destroyed = true; res.emit("close"); } };
  return tab;
}

const turnEnded = (event) => event.type === "turn" && event.state !== "running" && event.state !== "interrupting";

/** A Bridge on `data`. `cli()` says how the CLIs it starts behave; `starts` records each start. */
function bridge(build, work, cli, starts) {
  const spawnCli = (req) => {
    const { startMs = 0, fault = "" } = cli();
    const child = spawn(process.execPath, [SELF, "--cli", req.provider, req.modelId, req.resumeId ?? ""], {
      stdio: "pipe", cwd: req.cwd,
      env: { ...req.env, BENCH_CLI_START_MS: String(startMs), BENCH_CLI_FAULT: fault },
    });
    starts.push({ at: performance.now(), cwd: req.cwd, child });
    return child;
  };
  return new build.ProjectChat(join(work, "data"), {
    spawnCli, taskHome: join(work, "tasks"), findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
  });
}

/**
 * One case: `chats` chats on `provider`, each with `turns` saved turns of `kb` KB, are made and their Bridge
 * stopped. A new Bridge (nothing running, as after a restart) is then asked to open them all at once, with a
 * CLI that takes `startMs` to start or has `fault`. `send`: a message is sent that many ms after the
 * conversation shows.
 */
async function measure(build, { provider, startMs = 0, fault = "", chats = 1, turns = 1, kb = 0, send = 0 }) {
  const work = mkdtempSync(join(scratch, "case-"));
  mkdirSync(join(work, "data"), { recursive: true });
  const projects = Array.from({ length: chats }, (_, i) => {
    const folder = join(work, `project-${i}`);
    mkdirSync(folder, { recursive: true });
    return { key: `bench-${i}`, folder };
  });
  const filler = "an invented line of an invented conversation\n".repeat(Math.ceil(kb * 1024 / 45)).slice(0, kb * 1024);

  // The saved chats, made with a CLI that starts at once.
  const seedStarts = [];
  const seeding = bridge(build, work, () => ({}), seedStarts);
  for (const project of projects) {
    const tab = openTab();
    await seeding.stream(project, tab.res);
    const first = await tab.next((event) => event.type === "snapshot");
    if (provider !== "claude") {
      const model = first.models.find(({ id }) => id.startsWith(`${provider}:`))?.id;
      if (!model) throw new Error(`No ${provider} model is offered.`);
      await seeding.edit(project, model);
    }
    for (let i = 0; i < turns; i++) {
      const from = tab.events.length;
      seeding.send(project, `[fake:echo-prompt] turn ${i} ${filler}`, []);
      const end = await tab.next((event) => tab.events.indexOf(event) >= from && turnEnded(event));
      if (end?.state !== "finished") throw new Error(`A seeding turn ended ${end?.state}.`);
    }
    tab.leave();
  }
  await seeding.dispose();

  // The restart, and the open.
  const starts = [];
  let cli = { startMs, fault };
  const chat = bridge(build, work, () => cli, starts);
  let stopped = false;
  // Live: the chat's CLI is up (its start-up has ended, or it holds a driver). Read from the Bridge's own
  // state, the same in every build, from before the open: with more idle CLIs than the cap, one that came
  // up is closed again.
  const liveAt = async (project) => {
    let starting = false;
    for (const until = performance.now() + 60_000; performance.now() < until && !stopped; await sleep(1)) {
      const state = chat.projects.get(project.key);
      if (state?.conversation?.driver || (starting && !state?.opening)) return performance.now();
      starting ||= Boolean(state?.opening);
    }
    throw new Error("A chat never came up.");
  };
  try {
    const t0 = performance.now();
    const live = fault ? [] : projects.map(liveAt);
    for (const watching of live) watching.catch(() => {});
    const opened = await Promise.all(projects.map(async (project) => {
      const tab = openTab();
      let refused = null;
      const streaming = chat.stream(project, tab.res).catch((error) => { refused = { at: performance.now(), message: String(error?.message ?? error) }; });
      const shown = await Promise.race([
        tab.next((event) => event.type === "snapshot", waitMs),
        streaming.then(() => refused ? null : tab.next((event) => event.type === "snapshot", waitMs)),
      ]);
      const startsBeforeShown = Boolean(shown) && starts.some(({ at, cwd }) => cwd === project.folder && at <= shown.at);
      return { project, tab, shown, startsBeforeShown, refused: () => refused, streaming };
    }));
    const last = opened.reduce((a, b) => (!a.shown || !b.shown ? (a.shown ? b : a) : a.shown.at >= b.shown.at ? a : b));
    const one = opened[0];
    const result = {
      shownMs: last.shown ? last.shown.at - t0 : null,
      // Of all the chats opened: a CLI start counts when it came before its own chat showed.
      startsBeforeShown: opened.filter((item) => item.startsBeforeShown).length,
      messages: one.shown?.messages.length ?? null,
      snapshotKb: one.shown ? one.shown.bytes / 1024 : null,
      liveMs: null, replyMs: null, delivered: null, said: null, sameConversation: null,
    };
    if (fault) {
      // What the person is told: an error line in the open conversation, or the open refused outright.
      const told = await Promise.race([
        one.tab.next((event) => event.type === "error", waitMs),
        one.streaming.then(() => one.refused() ?? new Promise(() => {})),
        sleep(waitMs).then(() => null),
      ]);
      result.said = told ? `${told.type === "error" ? "in the conversation" : "open refused"} at ${Math.round(told.at - t0)} ms: ${told.message}` : `nothing within ${waitMs} ms`;
      return result;
    }
    if (!one.shown) return result;
    const sending = (async () => {
      if (send) await sleep(send);
      const from = one.tab.events.length;
      chat.send(one.project, "[fake:echo-prompt] sent right after opening", []);
      const end = await one.tab.next((event) => one.tab.events.indexOf(event) >= from && turnEnded(event), 60_000);
      const reply = one.tab.events.slice(from).filter((event) => event.type === "message" && event.message.role === "assistant").at(-1);
      return { at: end?.at, delivered: end?.state === "finished" && Boolean(reply?.message.text.includes("sent right after opening")) };
    })();
    result.liveMs = Math.max(...await Promise.all(live)) - t0;
    const reply = await sending;
    result.replyMs = reply.at ? reply.at - t0 : null;
    result.delivered = reply.delivered;
    // The conversation first shown is the one the live chat holds: same messages, in the same order.
    // (A chat past the idle-CLI cap has had its CLI closed again; its transcript is kept for the next start.)
    const held = chat.projects.get(one.project.key)?.conversation ?? chat.evictedTranscripts.get(one.project.key);
    const liveIds = (held?.messages ?? []).map(({ id }) => id);
    const shownIds = one.shown.messages.map(({ id }) => id);
    result.sameConversation = shownIds.every((id, i) => liveIds[i] === id);
    result.cliStarts = starts.length;
    // Every whole-conversation snapshot the tab was sent, the one that made it live included.
    result.snapshotsKb = one.tab.events.filter((event) => event.type === "snapshot").reduce((sum, event) => sum + event.bytes, 0) / 1024;
    return result;
  } finally {
    stopped = true;
    cli = {};
    // A CLI that never answers would hold the Bridge's stop until its handshake times out.
    if (fault === "silent") for (const { child } of starts) child.kill();
    await chat.dispose();
    rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

const CASES = {
  "claude":            { title: "Claude chat (unchanged path)", provider: "claude" },
  "codex-instant":     { title: "Codex chat, CLI starts at once", provider: "codex" },
  "codex-1500":        { title: "Codex chat, CLI takes 1.5 s to start", provider: "codex", startMs: 1500 },
  "acp-1500":          { title: "ACP chat (Antigravity), CLI takes 1.5 s", provider: "antigravity", startMs: 1500 },
  "codex-5000":        { title: "Codex chat, CLI takes 5 s to start", provider: "codex", startMs: 5000 },
  "send-50ms":         { title: "Codex 1.5 s, message sent 50 ms after it shows", provider: "codex", startMs: 1500, send: 50 },
  "ten-chats":         { title: "Ten Codex chats opened at once, 1.5 s CLI", provider: "codex", startMs: 1500, chats: 10 },
  "huge-transcript":   { title: "Codex 1.5 s, transcript at its 2 MB ceiling", provider: "codex", startMs: 1500, turns: 60, kb: 50 },
  "never-answers":     { title: "Codex CLI that never answers", provider: "codex", fault: "silent" },
  "exits-in-handshake": { title: "Codex CLI that exits during the handshake", provider: "codex", fault: "exit", startMs: 300 },
};

const round = (value) => value === null || value === undefined ? "-" : String(Math.round(value));
try {
  console.log(`runs per case: ${runs}; a conversation that has not shown after ${waitMs} ms is reported as "-"\n`);
  for (const [name, spec] of Object.entries(CASES)) {
    if (only && !only.includes(name)) continue;
    const { title, provider, startMs, fault, chats, turns, kb, send } = spec;
    const options = { provider, startMs, fault, chats, turns, kb, send };
    const samples = builds.map(() => []);
    for (let run = 0; run < runs; run++) {
      for (const [i, build] of builds.entries()) samples[i].push(await measure(build, options));
    }
    console.log(`${title}  [${name}]`);
    for (const [i, build] of builds.entries()) {
      const of = (field) => median(samples[i].map((sample) => sample[field]));
      const all = (field) => samples[i].every((sample) => sample[field] === true);
      const line = [
        `shown ${round(of("shownMs"))} ms`,
        `CLI starts before shown ${round(of("startsBeforeShown"))}`,
        `messages ${round(of("messages"))}`,
        `snapshot ${of("snapshotKb") === null ? "-" : of("snapshotKb").toFixed(1)} KB`,
      ];
      if (options.fault) line.push(`said: ${samples[i].at(-1).said}`);
      else line.push(`all snapshots ${of("snapshotsKb")?.toFixed(1) ?? "-"} KB`, `live ${round(of("liveMs"))} ms`, `reply ${round(of("replyMs"))} ms`, `CLI starts ${round(of("cliStarts"))}`,
        `message delivered ${all("delivered") ? "yes" : "NO"}`, `same conversation ${all("sameConversation") ? "yes" : "NO"}`);
      console.log(`  ${build.name.padEnd(24)} ${line.join(" | ")}`);
    }
    console.log("");
  }
} finally {
  for (const [name, value] of originalHomes) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
process.exit(0);
