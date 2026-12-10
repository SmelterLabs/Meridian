/**
 * node-pty ConPTY host for the same geometries as probe_conpty.py.
 * Does not attach to Meridian. Pass argv as a JSON list in NODE_PTY_CMD.
 *
 *   node probe_nodepty.cjs --rows 24 --cols 80 --cwd DIR --out FILE
 */
"use strict";

const fs = require("fs");
const path = require("path");

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const ptyPath = process.env.NODE_PTY_MODULE;
if (!ptyPath) {
  console.error("NODE_PTY_MODULE is required");
  process.exit(2);
}
const pty = require(ptyPath);

const rows = Number(arg("--rows"));
const cols = Number(arg("--cols"));
const cwd = arg("--cwd");
const out = arg("--out");
const seconds = Number(arg("--seconds", "6"));
const resizeAt = Number(arg("--resize-at", "1.5"));
const resize = arg("--resize", "");
const cmd = JSON.parse(process.env.NODE_PTY_CMD || "[]");
if (!cmd.length) {
  console.error("NODE_PTY_CMD JSON list is required");
  process.exit(2);
}

const env = { ...process.env };
delete env.LINES;
delete env.COLUMNS;
delete env.NODE_PTY_CMD;
delete env.NODE_PTY_MODULE;
env.TERM = "xterm-256color";
env.COLORTERM = "truecolor";
if (process.env.PROBE_LINES) env.LINES = process.env.PROBE_LINES;
if (process.env.PROBE_COLUMNS) env.COLUMNS = process.env.PROBE_COLUMNS;

const chunks = [];
let liveRows = rows;
let liveCols = cols;
let carry = Buffer.alloc(0);

function answerQueries(pending) {
  const replies = [];
  let i = 0;
  let consumed = 0;
  while (i < pending.length) {
    if (pending[i] !== 0x1b || i + 1 >= pending.length || pending[i + 1] !== 0x5b) {
      i += 1;
      continue;
    }
    let termAt = -1;
    const limit = Math.min(pending.length, i + 24);
    for (let j = i + 2; j < limit; j++) {
      const b = pending[j];
      if (b >= 0x40 && b <= 0x7e) {
        termAt = j;
        break;
      }
    }
    if (termAt < 0) break;
    const seq = pending.subarray(i, termAt + 1);
    const final = String.fromCharCode(seq[seq.length - 1]);
    const body = seq.subarray(2, seq.length - 1).toString("ascii");
    let reply = null;
    if (final === "n" && body === "6") reply = "\u001b[1;1R";
    else if (final === "c" && (body === "" || body === "0")) reply = "\u001b[?64;1;2;6;9;15;22c";
    else if (final === "c" && (body === ">" || body === ">0")) reply = "\u001b[>0;0;0c";
    else if (final === "t" && body === "18") reply = `\u001b[8;${liveRows};${liveCols}t`;
    else if (final === "t" && body === "14") reply = `\u001b[4;${liveRows * 16};${liveCols * 8}t`;
    else if (final === "t" && body === "16") reply = "\u001b[6;16;8t";
    if (reply) replies.push(reply);
    consumed = termAt + 1;
    i = consumed;
  }
  return { reply: replies.join(""), consumed };
}

const term = pty.spawn(cmd[0], cmd.slice(1), {
  name: "xterm-256color",
  cols,
  rows,
  cwd,
  env,
  useConpty: true,
});
term.onData((data) => {
  const buf = Buffer.from(data, "utf8");
  chunks.push(buf);
  carry = Buffer.concat([carry, buf]);
  const answered = answerQueries(carry);
  if (answered.consumed) carry = carry.subarray(answered.consumed);
  if (answered.reply) term.write(answered.reply);
});

let resized = false;
let resizeAtByte = null;
const timer = setInterval(() => {
  const elapsed = process.uptime();
  if (resize && !resized && elapsed >= resizeAt) {
    const [r, c] = resize.split(",").map(Number);
    liveRows = r;
    liveCols = c;
    resizeAtByte = Buffer.concat(chunks).length;
    term.resize(c, r);
    resized = true;
  }
}, 50);

setTimeout(() => {
  clearInterval(timer);
  try { term.write("\x03"); } catch { /* already gone */ }
  setTimeout(() => {
    try { term.kill(); } catch { /* already gone */ }
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, Buffer.concat(chunks));
    process.stdout.write(JSON.stringify({ pid: term.pid, bytes: Buffer.concat(chunks).length, resized, resizeAtByte, out }) + "\n");
    process.exit(0);
  }, 400);
}, seconds * 1000);
