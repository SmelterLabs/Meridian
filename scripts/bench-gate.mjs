// Times the checks that run on every push: the quick gate, each package's typecheck and the Bridge build.
// It only runs the repository's own commands, so the same script measures any commit.
//
//   node scripts/bench-gate.mjs
//
// Options (all optional):
//   --runs N       runs per command; the median is reported (default 5)
//   --at-once N    start N copies of each command at the same moment, like several pushes at once (default 1)
//   --load 1       keep every processor core busy while measuring, like a heavily loaded computer (default 0)
//   --only NAME    measure one command: quick-gate, typecheck-bridge, typecheck-ui or build-bridge
//
// The Bridge build writes apps/bridge/dist, as `pnpm build` does. Times move with whatever else the computer
// is doing; the "cpu" column is how busy the whole computer was during the run, so a loaded run can be told
// from a quiet one.
import { spawn } from "node:child_process";
import os from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function option(name, fallback) {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? fallback : process.argv[at + 1];
}
const runs = Number(option("runs", 5));
const atOnce = Number(option("at-once", 1));
const load = option("load", "0") === "1";
const only = option("only", null);

const commands = [
  { name: "quick-gate", line: "node scripts/gate.mjs --quick" },
  { name: "typecheck-bridge", line: "pnpm --filter @meridian/bridge typecheck" },
  { name: "typecheck-ui", line: "pnpm --filter @meridian/ui typecheck" },
  { name: "build-bridge", line: "pnpm --filter @meridian/bridge build" },
].filter((command) => !only || command.name === only);

function cpuSnapshot() {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    for (const value of Object.values(cpu.times)) total += value;
    idle += cpu.times.idle;
  }
  return { idle, total };
}

function runOnce(line) {
  return new Promise((done) => {
    const started = performance.now();
    const child = spawn(line, { cwd: repoRoot, shell: true, stdio: "ignore", windowsHide: true });
    child.on("error", () => done({ ms: performance.now() - started, code: 1 }));
    child.on("close", (code) => done({ ms: performance.now() - started, code: code ?? 1 }));
  });
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

const seconds = (ms) => (ms / 1000).toFixed(2);

const burners = [];
if (load) {
  for (let i = 0; i < os.cpus().length; i += 1) {
    burners.push(spawn(process.execPath, ["-e", "for(;;){}"], { stdio: "ignore", windowsHide: true }));
  }
}

console.log(`runs ${runs}, at once ${atOnce}, load ${load ? "every core busy" : "none added"}, cores ${os.cpus().length}`);
console.log("command            median    min    max   cpu   exit codes");
try {
  for (const command of commands) {
    const times = [];
    const codes = new Set();
    const before = cpuSnapshot();
    for (let run = 0; run < runs; run += 1) {
      const results = await Promise.all(Array.from({ length: atOnce }, () => runOnce(command.line)));
      for (const result of results) {
        times.push(result.ms);
        codes.add(result.code);
      }
    }
    const after = cpuSnapshot();
    const busy = Math.round(100 * (1 - (after.idle - before.idle) / (after.total - before.total)));
    console.log(
      `${command.name.padEnd(17)} ${seconds(median(times)).padStart(6)}s ${seconds(Math.min(...times)).padStart(5)}s ${seconds(Math.max(...times)).padStart(5)}s ${String(busy).padStart(4)}%   ${[...codes].join(",")}`,
    );
  }
} finally {
  for (const burner of burners) burner.kill();
}
