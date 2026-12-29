/**
 * A Claude Code that starts turns by itself, sending the frames the real CLI sends (recorded from 2.1.358):
 * what each result names (`user_message_uuids`), its `origin`, and `command_lifecycle` for every message.
 *
 * A message is answered by what it holds:
 *   [edit NAME]        asks to run a command, writes NAME when allowed, then answers
 *   [background MS]    answers, then MS later its background command ends and Claude starts a turn of its own,
 *                      which asks to run a command and writes own.txt when allowed
 *   [background-until FILE]  the same, but its command ends when FILE exists
 *   [own-hold]         with [background]: that turn goes on until it is stopped or a [join] message reaches it
 *   [own-says TEXT]    with [background]: what that turn answers with
 *   [join]             sent during a turn: taken into it. Any other message waits for the turn to end
 *   anything else      answered with `answer:` and the message's last line
 *
 * MERIDIAN_FAKE_NOTICE=1: the process has a notice waiting when it starts, as after `--resume` of a session
 * that was killed with a background command running, and ends that turn before it begins on the message.
 * MERIDIAN_FAKE_EDIT=NAME: every message is answered as [edit NAME].
 */
import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const session = process.argv[2] || `turns-${process.pid}`;
const origin = { kind: "task-notification", producer: "session-task" };
const out = (frame) => process.stdout.write(JSON.stringify({ session_id: session, ...frame }) + "\n");
const state = (id, value) => out({ type: "command_lifecycle", command_uuid: id, state: value });
const queue = [];
let turn = null;
let answer = null;
let messages = 0;
let notice = process.env.MERIDIAN_FAKE_NOTICE === "1";

const say = (text) => {
  const id = `msg-${process.pid}-${++messages}`;
  out({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id } } });
  out({ type: "assistant", parent_tool_use_id: null, message: { id, role: "assistant", content: [{ type: "text", text }] } });
};

function begin(ids, own) {
  turn = { ids, own };
  for (const id of ids) state(id, "started");
  out({ type: "system", subtype: "init", ...(ids.length ? { user_message_uuids: ids } : {}) });
}

function end(result = { subtype: "success", is_error: false, stop_reason: "end_turn" }) {
  const { ids, own } = turn;
  turn = null;
  answer = null;
  out({
    type: "result", usage: { input_tokens: 1, output_tokens: 1 }, ...result,
    ...(own ? { origin } : {}),
    ...(ids.length ? { user_message_uuid: ids[0], user_message_uuids: ids } : {}),
  });
  for (const id of ids) state(id, "completed");
  const next = queue.shift();
  if (next) work(next);
}

function edit(name, done) {
  const id = `tool-${process.pid}-${++messages}`;
  out({ type: "assistant", parent_tool_use_id: null, message: { id: `${id}-m`, role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command: `write ${name}` } }] } });
  answer = (allowed) => {
    if (allowed) writeFileSync(name, "written\n");
    out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: allowed ? "ok" : "refused", is_error: !allowed }] } });
    done(allowed);
  };
  out({ type: "control_request", request_id: id, request: { subtype: "can_use_tool", tool_name: "Bash", tool_use_id: id, input: { command: `write ${name}` } } });
}

function work({ id, text }) {
  begin([id], false);
  const file = process.env.MERIDIAN_FAKE_EDIT || /\[edit ([^\]]+)\]/.exec(text)?.[1];
  if (file) return edit(file, (allowed) => { say(allowed ? `wrote ${file}` : `refused ${file}`); end(); });
  const after = /\[background (\d+)\]/.exec(text)?.[1];
  const until = /\[background-until ([^\]]+)\]/.exec(text)?.[1];
  say(after || until ? "started" : `answer:${text.trim().split("\n").at(-1)}`);
  end();
  const ended = () => {
    out({ type: "system", subtype: "task_notification", status: "completed", summary: "Background command completed (exit code 0)" });
    begin([], true);
    if (text.includes("[own-hold]")) return say("The command ended. Working on it.");
    edit("own.txt", (allowed) => { say(/\[own-says ([^\]]+)\]/.exec(text)?.[1] ?? (allowed ? "own turn wrote own.txt" : "own turn was refused")); end(); });
  };
  if (after) setTimeout(ended, Number(after));
  if (until) {
    const look = setInterval(() => {
      if (!existsSync(until)) return;
      clearInterval(look);
      ended();
    }, 10);
  }
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const frame = JSON.parse(line);
  if (frame.type === "control_response") {
    const go = answer;
    answer = null;
    go?.(frame.response?.response?.behavior === "allow");
    return;
  }
  if (frame.type === "control_request" && frame.request?.subtype === "interrupt") {
    const cancelled = frame.request.cancel_queued ? queue.splice(0).map(({ id }) => id) : [];
    for (const id of cancelled) state(id, "cancelled");
    out({ type: "control_response", response: { subtype: "success", request_id: frame.request_id, response: { still_queued: queue.map(({ id }) => id), cancelled } } });
    if (turn) end({ subtype: "error_during_execution", is_error: true, stop_reason: "tool_use" });
    return;
  }
  if (frame.type !== "user") return;
  const { content } = frame.message;
  const message = { id: frame.uuid, text: typeof content === "string" ? content : content.find((block) => block.type === "text")?.text ?? "" };
  if (notice) {
    notice = false;
    out({ type: "system", subtype: "task_notification", status: "stopped", reason: "unfinished_at_resume", summary: "Background shell command didn't finish before the previous session ended" });
    state(message.id, "queued");
    out({ type: "system", subtype: "init" });
    out({ type: "result", subtype: "success", is_error: false, num_turns: 0, stop_reason: null, result: "", usage: { input_tokens: 0, output_tokens: 0 }, origin: { kind: "task-notification" } });
    // The model's first word comes long after the turn begins.
    state(message.id, "started");
    setTimeout(() => work(message), 400);
    return;
  }
  state(message.id, "queued");
  if (!turn) return work(message);
  if (!message.text.includes("[join]")) return void queue.push(message);
  turn.ids.push(message.id);
  state(message.id, "started");
  say(`answer:${message.text.trim().split("\n").at(-1)}`);
  end();
});
