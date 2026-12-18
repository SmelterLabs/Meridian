import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const mode = process.argv[2] || "claude";
const modelArg = process.argv[3] || "default";
const resumeArg = process.argv[4] || "";
const writeLine = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
const stripProjectBriefing = (s) => (s.startsWith("[Meridian] You are Project Chat ") ? s.slice(s.indexOf("\n\n") + 2) : s);

if (mode === "claude") {
  const sessionId = resumeArg || `claude-sess-${process.pid}`;
  let activeTurn = false;
  let pendingPerm = null;
  let timer = null;
  const emitResult = (stopReason = "end_turn") => {
    activeTurn = false;
    if (timer) { clearTimeout(timer); timer = null; }
    writeLine({ type: "result", subtype: "success", stop_reason: stopReason, session_id: sessionId });
  };
  createInterface({ input: process.stdin }).on("line", (line) => {
    const msg = JSON.parse(line);
    if (msg.type === "control_request" && msg.request?.subtype === "interrupt") {
      writeLine({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: {} } });
      if (pendingPerm) { pendingPerm = null; }
      if (activeTurn) emitResult("interrupted");
      return;
    }
    if (msg.type === "control_response") {
      if (!pendingPerm) return;
      const res = msg.response?.response;
      pendingPerm = null;
      writeLine({ type: "assistant", message: { id: "perm-reply", content: [{ type: "text", text: `perm:${res?.behavior}` }] } });
      emitResult();
      return;
    }
    if (msg.type !== "user") return;
    const content = msg.message?.content;
    const rawText = typeof content === "string" ? content : (content.find((b) => b.type === "text")?.text ?? "");
    const text = stripProjectBriefing(rawText);
    if (activeTurn) {
      // Mid-turn steer!
      writeLine({ type: "stream_event", api_message_id: "steer-msg", event: { type: "content_block_delta", delta: { type: "text_delta", text: `saw:${text}` } } });
      return;
    }
    activeTurn = true;
    writeLine({ type: "system", subtype: "init", session_id: sessionId, cwd: process.cwd() });
    if (modelArg === "fake-reviewer") {
      const text = ['```meridian-review', JSON.stringify({ verdict: "approve", summary: "Clean.", findings: [] }), '```'].join("\n");
      writeLine({ type: "assistant", message: { id: "review", content: [{ type: "text", text }] } });
      emitResult();
      return;
    }
    // A turn that never ends on its own, whatever it was asked: what a Bridge stop cuts off.
    if (process.env.MERIDIAN_FAKE_CLI_HANG === "1") {
      writeLine({ type: "stream_event", api_message_id: "hang-msg", event: { type: "content_block_delta", delta: { type: "text_delta", text: "working" } } });
      return;
    }
    if (text === "exit") {
      process.stderr.write("PRIVATE CLAUDE STDERR\n");
      process.exit(3);
    }
    if (text === "env") {
      writeLine({ type: "assistant", message: { id: "env-msg", content: [{ type: "text", text: `${process.env.CLAUDE_CONFIG_DIR || "none"}|${modelArg}|${resumeArg}` }] } });
      emitResult();
      return;
    }
    if (text === "wait") {
      writeLine({ type: "stream_event", api_message_id: "wait-msg", event: { type: "content_block_delta", delta: { type: "text_delta", text: `partial:${process.cwd()}` } } });
      return;
    }
    if (text === "approval") {
      pendingPerm = "req-1";
      writeLine({ type: "control_request", request_id: "req-1", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "rm -rf tmp" } } });
      return;
    }
    if (text.startsWith("tools ")) {
      const path = text.slice(6);
      writeLine({ type: "assistant", message: { id: "t1", content: [{ type: "tool_use", id: "edit-1", name: "Edit", input: { file_path: path } }] } });
      timer = setTimeout(() => {
        writeFileSync(path, "one\nTWO\nthree\n");
        writeLine({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "edit-1", content: "ok", is_error: false }] } });
        writeLine({ type: "assistant", message: { id: "t2", content: [{ type: "tool_use", id: "bash-1", name: "Bash", input: { command: "echo hi" } }] } });
        writeLine({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "bash-1", content: "hi", is_error: false }] } });
        writeLine({ type: "assistant", message: { id: "t3", content: [{ type: "text", text: "done" }] } });
        emitResult();
      }, 80);
      return;
    }
    // Plan step fixtures match inside the framed step prompt, which is never the whole message.
    if (text.includes("[fake:step-exit]")) {
      process.stderr.write("PRIVATE CLAUDE STDERR\n");
      process.exit(3);
    }
    if (text.includes("[fake:usage-limit]") && !process.env.CLAUDE_CONFIG_DIR?.endsWith(".claude-work")) {
      const limitMsg = "You've hit your Fable limit · resets Dec 19, 1pm (UTC). Switch to another model, or manage usage credits, to continue.";
      writeLine({ type: "assistant", message: { id: "limit-msg", content: [{ type: "text", text: limitMsg }] } });
      activeTurn = false;
      writeLine({ type: "result", subtype: "error_during_execution", is_error: true, result: limitMsg, session_id: sessionId });
      return;
    }
    if (text.includes("[fake:echo-prompt]")) {
      writeLine({ type: "assistant", message: { id: "echo-msg", content: [{ type: "text", text: `HOME=${process.env.CLAUDE_CONFIG_DIR || "none"}\nMODEL=${modelArg}\nRESUME=${resumeArg}\nPROMPT=${rawText}` }] } });
      emitResult();
      return;
    }
    if (text.includes("[fake:step-tools]") || text.includes("[fake:step-slow]")) {
      writeLine({ type: "assistant", message: { id: "s1", content: [{ type: "text", text: "Looking around." }] } });
      writeLine({ type: "assistant", message: { id: "s2", content: [{ type: "tool_use", id: "step-bash-1", name: "Bash", input: { command: "echo hi" } }] } });
      timer = setTimeout(() => {
        writeLine({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "step-bash-1", content: "hi", is_error: false }] } });
        writeLine({ type: "assistant", message: { id: "s3", content: [{ type: "text", text: "All done   with\nthe step." }] } });
        emitResult();
      }, text.includes("[fake:step-slow]") ? 700 : 20);
      return;
    }
    if (text === "upload" && Array.isArray(content)) {
      const img = content.find((b) => b.type === "image");
      const fileBlock = content.find((b) => b.type === "text" && b.text.includes("Attached file"));
      const match = fileBlock?.text.match(/: (.+)$/);
      const actual = match ? readFileSync(match[1], "utf8") : "";
      writeLine({ type: "assistant", message: { id: "up-1", content: [{ type: "text", text: `${img?.source?.media_type} ${img?.source?.data} ${actual}` }] } });
      emitResult();
      return;
    }
    writeLine({ type: "stream_event", event: { type: "message_start", message: { id: "m-1" } } });
    writeLine({ type: "stream_event", api_message_id: "m-1", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hello " } } });
    writeLine({ type: "stream_event", api_message_id: "m-1", event: { type: "content_block_delta", delta: { type: "text_delta", text: `from claude:${modelArg}` } } });
    emitResult();
  });
} else if (mode === "codex") {
  const send = (frame) => writeLine({ jsonrpc: "2.0", ...frame });
  let threadId = "";
  let activeTurnId = "";
  let threadCtx = 0;
  createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method, params, result } = JSON.parse(line);
    if (method === "initialize") { send({ id, result: { userAgent: "fake-codex" } }); return; }
    if (method === "initialized") return;
    if (method === "thread/start" || method === "thread/resume") {
      threadId = params?.threadId || `codex-thread-${process.pid}`;
      threadCtx = Number(params?.config?.model_context_window || 0);
      send({ id, result: { thread: { id: threadId } } });
      return;
    }
    if (method === "turn/steer") {
      send({ id, result: { turnId: activeTurnId } });
      const txt = stripProjectBriefing(params.input.find((i) => i.type === "text")?.text ?? "");
      send({ method: "item/agentMessage/delta", params: { itemId: "codex-steer", delta: `codex-saw:${txt}` } });
      return;
    }
    if (method === "turn/interrupt") {
      send({ id, result: {} });
      const tid = activeTurnId;
      activeTurnId = "";
      send({ method: "turn/completed", params: { threadId, turn: { id: tid, status: "interrupted" } } });
      return;
    }
    if (method === "turn/start") {
      activeTurnId = `turn-${id}`;
      send({ id, result: { turn: { id: activeTurnId, status: "inProgress" } } });
      const txt = stripProjectBriefing(params.input.find((i) => i.type === "text")?.text ?? "");
      if (txt === "wait") {
        send({ method: "item/agentMessage/delta", params: { itemId: "c1", delta: "codex-partial" } });
        return;
      }
      if (txt === "approval") {
        send({ id: 99, method: "item/commandExecution/requestApproval", params: { threadId, turnId: activeTurnId, itemId: "cmd-1", command: "echo approve" } });
        return;
      }
      if (txt === "fail") {
        send({ method: "turn/completed", params: { threadId, turn: { id: activeTurnId, status: "failed", error: { message: "Model not supported" } } } });
        activeTurnId = "";
        return;
      }
      send({ method: "item/agentMessage/delta", params: { itemId: "c1", delta: `codex:${params.model}:${threadCtx}:${process.env.CODEX_HOME || "none"}` } });
      send({ method: "turn/completed", params: { threadId, turn: { id: activeTurnId, status: "completed" } } });
      activeTurnId = "";
      return;
    }
    if (id === 99 && result) {
      send({ method: "item/agentMessage/delta", params: { itemId: "c2", delta: `codex-perm:${result.decision}` } });
      send({ method: "turn/completed", params: { threadId, turn: { id: activeTurnId, status: "completed" } } });
      activeTurnId = "";
    }
  });
} else {
  // antigravity ACP
  const send = (frame) => writeLine({ jsonrpc: "2.0", ...frame });
  let sid = "";
  let activeModel = modelArg;
  let waitingExt = null;
  createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method, params, result } = JSON.parse(line);
    if (id === "ext-1" && result === null && waitingExt) { const go = waitingExt; waitingExt = null; go(); return; }
    if (method === "initialize") { send({ id, result: { protocolVersion: 1 } }); return; }
    if (method === "session/new" || method === "session/load") {
      sid = params?.sessionId || `agy-sess-${process.pid}`;
      send({ id, result: { sessionId: sid } });
      return;
    }
    if (method === "session/set_config_option") {
      send({ id, result: { configOptions: [{ id: params.configId, currentValue: params.value }] } });
      return;
    }
    if (method === "session/set_mode") { send({ id, result: {} }); return; }
    if (method === "session/set_model") { activeModel = params.modelId; send({ id, result: {} }); return; }
    if (id === "ext-1") return; // the client's answer to a vendor extension call
    if (method === "session/prompt") {
      const txt = params.prompt.find((p) => p.type === "text")?.text ?? "";
      const reply = () => {
        send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${mode === "antigravity" ? "agy" : mode}:${activeModel}:${process.cwd()}:${txt}` } } } });
        send({ id, result: { stopReason: "end_turn" } });
      };
      if (mode === "grok") {
        // Grok sends vendor `_x.ai/...` requests and waits for an answer before it replies.
        waitingExt = reply;
        send({ id: "ext-1", method: "_x.ai/session/setup", params: {} });
        return;
      }
      reply();
    }
  });
}
