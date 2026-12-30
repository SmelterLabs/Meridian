import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";

const mode = process.argv[2] || "claude";
const modelArg = process.argv[3] || "default";
const resumeArg = process.argv[4] || "";
const writeLine = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
/**
 * Account failures, asked for by a marker anywhere in the prompt:
 *   [fake:acct-payment]      the subscription was refused (what the real CLI answers with HTTP 403)
 *   [fake:acct-limit]        the account's usage limit
 *   [fake:acct-login]        an expired login (HTTP 401)
 *   [fake:acct-limit-reply]  the limit said as an ordinary reply of a turn that ends cleanly
 *   [fake:acct-overloaded]   a busy server (HTTP 529): a failure that is NOT the account's
 * The failure happens on every account home except the one named "*-work" / "*-work1", or on every home
 * with [fake:acct-all]. [fake:acct-edit] writes `rollover-edit.txt` and says a line before failing, and
 * [fake:acct-session] saves the session where the real Claude CLI keeps one.
 */
const ACCOUNT_FAILURES = {
  payment: {
    said: "Claude Code can't use your Claude subscription, usually because your plan has ended or a payment is past due · Pay or renew in your account settings (if you just paid, try again shortly)",
    frame: { subtype: "success", terminal_reason: "api_error", api_error_status: 403, api_error_code: "oauth_not_allowed_for_organization", api_error_type: "permission_error" },
    assistant: { error: "oauth_org_not_allowed", is_api_error_message: true },
  },
  limit: {
    said: "You've hit your Fable limit · resets Dec 19, 1pm (UTC). Switch to another model, or manage usage credits, to continue.",
    frame: { subtype: "error_during_execution" },
  },
  login: {
    said: "Failed to authenticate. API Error: 401 OAuth token has expired. Please run /login",
    frame: { subtype: "success", terminal_reason: "api_error", api_error_status: 401, api_error_type: "authentication_error" },
  },
  overloaded: {
    said: "API Error: 529 Overloaded",
    frame: { subtype: "success", terminal_reason: "api_error", api_error_status: 529, api_error_type: "overloaded_error" },
  },
};
const accountFailureKind = (text) => text.match(/\[fake:acct-(payment|limit-reply|limit|login|overloaded)\]/)?.[1];
const failsOnThisHome = (text, home) => text.includes("[fake:acct-all]") || !/-work1?$/.test(home || "");
const editBeforeFailing = (text) => {
  if (!text.includes("[fake:acct-edit]") || existsSync("rollover-edit.txt")) return false;
  writeFileSync("rollover-edit.txt", `made-by:${basename(process.env.CLAUDE_CONFIG_DIR || process.env.CODEX_HOME || "none")}\n`);
  return true;
};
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
    const home = process.env.CLAUDE_CONFIG_DIR || "";
    if (rawText.includes("[fake:acct-session]") && home) {
      const dir = join(home, "projects", process.cwd().replace(/[^A-Za-z0-9]/g, "-"));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${sessionId}.jsonl`), JSON.stringify({ type: "user", text: rawText }) + "\n");
    }
    // A session that was carried across to another account's home and resumed there.
    if (rawText.includes("[Meridian] The account this session was running on")) {
      const kept = existsSync(join(home, "projects", process.cwd().replace(/[^A-Za-z0-9]/g, "-"), `${resumeArg}.jsonl`));
      writeLine({ type: "assistant", message: { id: "carried-msg", content: [{ type: "text", text: `CARRIED RESUME=${resumeArg} FILE=${kept ? "yes" : "no"} HOME=${home}\nPROMPT=${rawText}` }] } });
      emitResult();
      return;
    }
    const failing = accountFailureKind(rawText);
    if (failing && failsOnThisHome(rawText, home)) {
      if (editBeforeFailing(rawText)) {
        writeLine({ type: "assistant", message: { id: "acct-work", content: [{ type: "text", text: "Started the work: wrote rollover-edit.txt." }] } });
      }
      if (failing === "limit-reply") {
        writeLine({
          type: "assistant",
          message: { id: "acct-msg", model: "<synthetic>", content: [{ type: "text", text: "You've hit your Fable limit · resets Dec 19, 1pm (UTC)." }] },
          is_api_error_message: true,
        });
        emitResult();
        return;
      }
      const { said, frame, assistant } = ACCOUNT_FAILURES[failing];
      writeLine({ type: "assistant", message: { id: "acct-msg", model: "<synthetic>", content: [{ type: "text", text: said }] }, ...assistant });
      activeTurn = false;
      writeLine({ type: "result", is_error: true, result: said, session_id: sessionId, ...frame });
      return;
    }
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
    // `tools-held` makes its edit when `<path>.go` appears, for a test that has to see the call start first.
    if (text.startsWith("tools ") || text.startsWith("tools-held ")) {
      const held = text.startsWith("tools-held ");
      const path = text.slice(text.indexOf(" ") + 1);
      writeLine({ type: "assistant", message: { id: "t1", content: [{ type: "tool_use", id: "edit-1", name: "Edit", input: { file_path: path } }] } });
      const edit = () => {
        if (held && !existsSync(`${path}.go`)) {
          timer = setTimeout(edit, 10);
          return;
        }
        writeFileSync(path, "one\nTWO\nthree\n");
        writeLine({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "edit-1", content: "ok", is_error: false }] } });
        writeLine({ type: "assistant", message: { id: "t2", content: [{ type: "tool_use", id: "bash-1", name: "Bash", input: { command: "echo hi" } }] } });
        writeLine({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "bash-1", content: "hi", is_error: false }] } });
        writeLine({ type: "assistant", message: { id: "t3", content: [{ type: "text", text: "done" }] } });
        emitResult();
      };
      timer = setTimeout(edit, 80);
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
    if (text.startsWith("[fake:say] ")) {
      writeLine({ type: "assistant", message: { id: "say-1", model: modelArg, content: [{ type: "text", text: text.slice(11) }] } });
      emitResult();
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
      if (txt.includes("[fake:acct-limit]") && failsOnThisHome(txt, process.env.CODEX_HOME)) {
        if (editBeforeFailing(txt)) send({ method: "item/agentMessage/delta", params: { itemId: "c0", delta: "Started the work: wrote rollover-edit.txt." } });
        send({ method: "turn/completed", params: { threadId, turn: { id: activeTurnId, status: "failed", error: { message: "You've hit your usage limit. Try again in 3 hours.", codexErrorInfo: "usageLimitExceeded" } } } });
        activeTurnId = "";
        return;
      }
      if (txt.includes("[fake:echo-prompt]")) {
        send({ method: "item/agentMessage/delta", params: { itemId: "c1", delta: `HOME=${process.env.CODEX_HOME || "none"}\nPROMPT=${txt}` } });
        send({ method: "turn/completed", params: { threadId, turn: { id: activeTurnId, status: "completed" } } });
        activeTurnId = "";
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
