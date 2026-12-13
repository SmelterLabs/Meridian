import {
  memo, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode, type RefObject, type TouchEvent, type UIEvent, type WheelEvent,
} from "react";
import { createPortal } from "react-dom";
import Markdown, { type Options } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { ProjectChatAttachment, ProjectChatFileRef, ProjectChatMessage } from "../../../../shared/contracts/project-chat";
import { useModalFocus } from "../components/useModalFocus";
import { formatProviderModelLabel } from "../mc/modelDisplayName";
import type { ChatSession, ChatSessionSummary } from "./chatClient";
import { ProviderIcon, providerName } from "./ChatModelPicker";
import {
  IconCheck, IconChevron, IconClose, IconCopy, IconError, IconFile, IconInterrupted, IconMerge,
  isInterruptedNotice, shortenPath,
  type ShownImage,
} from "./chatShared";

export type { ShownImage };

function parseToolTitle(title: string | undefined): { kind: string; detail: string; fullDetail: string } {
  const raw = (title ?? "Tool").trim();
  const colon = raw.indexOf(":");
  if (colon <= 0) return { kind: raw || "Tool", detail: "", fullDetail: "" };
  const kind = raw.slice(0, colon).trim();
  const fullDetail = raw.slice(colon + 1).trim();
  const isPath = /[\\/]/.test(fullDetail) && !/\s/.test(fullDetail);
  const detail = isPath ? shortenPath(fullDetail) : fullDetail;
  return { kind, detail, fullDetail };
}

function toolBucket(kind: string): "read" | "edit" | "command" | "search" | "other" {
  const lower = kind.toLowerCase();
  if (lower === "read" || lower === "read_file" || lower === "view_file") return "read";
  if (lower === "edit" || lower === "write" || lower === "multiedit" || lower === "edit_file" || lower === "write_file" || lower.startsWith("edit")) return "edit";
  if (lower === "bash" || lower === "shell" || lower === "run_command") return "command";
  if (lower === "grep" || lower === "glob" || lower === "search" || lower === "find" || lower.includes("search")) return "search";
  return "other";
}

function summarizeToolGroup(tools: ProjectChatMessage[]): { primary: string; meta: string; status: "running" | "failed" | "interrupted" | "completed" } {
  const running = [...tools].reverse().find((t) => t.status === "running");
  const failedCount = tools.filter((t) => t.status === "failed").length;
  const interruptedCount = tools.filter((t) => t.status === "interrupted").length;
  if (running) {
    const { kind, detail } = parseToolTitle(running.title);
    const primary = detail ? `${kind}: ${detail}` : kind;
    const prior = tools.length - 1;
    return { primary, meta: prior > 0 ? `+${prior} prior` : "Running…", status: "running" };
  }
  const status: "failed" | "interrupted" | "completed" =
    failedCount > 0 ? "failed" : interruptedCount > 0 ? "interrupted" : "completed";
  if (tools.length === 1) {
    const { kind, detail } = parseToolTitle(tools[0]!.title);
    return {
      primary: detail ? `${kind}: ${detail}` : kind,
      meta: failedCount > 0 ? "Failed" : interruptedCount > 0 ? "Interrupted" : "",
      status,
    };
  }
  const counts = { read: 0, edit: 0, command: 0, search: 0, other: 0 };
  for (const tool of tools) counts[toolBucket(parseToolTitle(tool.title).kind)]++;
  const parts: string[] = [];
  if (counts.read) parts.push(`${counts.read} ${counts.read === 1 ? "read" : "reads"}`);
  if (counts.edit) parts.push(`${counts.edit} ${counts.edit === 1 ? "edit" : "edits"}`);
  if (counts.command) parts.push(`${counts.command} ${counts.command === 1 ? "command" : "commands"}`);
  if (counts.search) parts.push(`${counts.search} ${counts.search === 1 ? "search" : "searches"}`);
  if (counts.other) parts.push(`${counts.other} ${counts.other === 1 ? "tool" : "tools"}`);
  if (failedCount > 0) parts.push(`${failedCount} failed`);
  if (interruptedCount > 0) parts.push(`${interruptedCount} interrupted`);
  return {
    primary: `${tools.length} tool calls`,
    meta: parts.join(" · "),
    status,
  };
}

export type TranscriptItem =
  | { kind: "message"; message: ProjectChatMessage; showProvider: boolean }
  | { kind: "tools"; id: string; tools: ProjectChatMessage[] };

export function groupTranscript(messages: ProjectChatMessage[]): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  let assistantSeenSinceUser = false;
  for (const message of messages) {
    if (message.role === "tool") {
      const last = items.at(-1);
      if (last?.kind === "tools") {
        last.tools.push(message);
      } else {
        items.push({ kind: "tools", id: message.id, tools: [message] });
      }
      continue;
    }
    if (message.role === "notice") {
      if (message.status === "model") assistantSeenSinceUser = false;
      items.push({ kind: "message", message, showProvider: false });
    } else if (message.role === "user") {
      assistantSeenSinceUser = false;
      items.push({ kind: "message", message, showProvider: false });
    } else {
      items.push({ kind: "message", message, showProvider: !assistantSeenSinceUser });
      assistantSeenSinceUser = true;
    }
  }
  return items;
}

function UserAttachments({
  images,
  files,
  openImage,
}: {
  images?: ProjectChatAttachment[] | undefined;
  files?: ProjectChatFileRef[] | undefined;
  openImage?: ((image: ShownImage) => void) | undefined;
}) {
  return (
    <>
      {!!images?.length && (
        <div className="project-chat-images">
          {images.map((image, index) => {
            const src = `data:${image.mediaType};base64,${image.base64}`;
            return (
              <button
                key={index}
                type="button"
                className="project-chat-thumb"
                title={image.name}
                onClick={() => openImage?.({ src, name: image.name })}
              >
                <img src={src} alt={image.name} />
              </button>
            );
          })}
        </div>
      )}
      {!!files?.length && (
        <div className="project-chat-sent-files">
          {files.map((file, index) => (
            <span key={index} className="project-chat-file-chip" title={file.name}>
              <IconFile />
              <span>{file.name}</span>
            </span>
          ))}
        </div>
      )}
    </>
  );
}

export function ImageLightbox({ image, onClose }: { image: ShownImage | null; onClose: () => void }) {
  const closeButton = useRef<HTMLButtonElement>(null);
  const dialogRef = useModalFocus({ active: image !== null, onClose, initialFocus: closeButton });
  if (!image) return null;
  const dialog = (
    <div
      ref={dialogRef}
      className="project-chat-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={image.name}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
    >
      <button
        ref={closeButton}
        type="button"
        className="project-chat-lightbox-close"
        aria-label="Close image"
        title="Close (Esc)"
        onClick={onClose}
      >
        <IconClose />
      </button>
      <img src={image.src} alt={image.name} />
    </div>
  );
  return typeof document !== "undefined" ? createPortal(dialog, document.body) : dialog;
}

/* ------------------------------------------------------------------ */
/*  Copy button & Markdown components                                  */
/* ------------------------------------------------------------------ */

function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  return (
    <button
      type="button"
      className="project-chat-copy-btn"
      aria-label={copied ? "Copied" : label}
      title={copied ? "Copied" : label}
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setCopied(true);
          if (timer.current) clearTimeout(timer.current);
          timer.current = setTimeout(() => setCopied(false), 1600);
        }).catch(() => {});
      }}
    >
      {copied ? <IconCheck /> : <IconCopy />}
      <span>{copied ? "Copied" : "Copy"}</span>
    </button>
  );
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const child = Array.isArray(children) ? children[0] : children;
  const props = child && typeof child === "object" && "props" in child
    ? (child as { props?: { className?: string; children?: ReactNode } }).props
    : undefined;
  const className = props?.className ?? "";
  const langMatch = /language-([\w-]+)/.exec(className);
  const lang = langMatch?.[1] ?? "";
  const rawCode = typeof props?.children === "string"
    ? props.children.replace(/\n$/, "")
    : Array.isArray(props?.children)
      ? props.children.join("").replace(/\n$/, "")
      : "";
  return (
    <div className="project-chat-codeblock">
      <div className="project-chat-codeblock-bar">
        <span className="project-chat-codeblock-lang">{lang || "code"}</span>
        {rawCode && <CopyButton text={rawCode} label="Copy code" />}
      </div>
      <pre>{children}</pre>
    </div>
  );
}

const remarkPlugins = [remarkGfm];
const markdownComponents: Options["components"] = {
  img: ({ alt }) => <span className="project-chat-img-placeholder">{alt ? `[Image: ${alt}]` : "[Image]"}</span>,
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  table: ({ children }) => <div className="project-chat-table-wrap"><table>{children}</table></div>,
};

export function FirstMessageSent({
  text,
  attachments = [],
  status,
  openImage,
}: {
  text: string;
  attachments?: ProjectChatAttachment[] | undefined;
  status: string;
  openImage?: ((image: ShownImage) => void) | undefined;
}) {
  const images = attachments.filter((att) => att.mediaType.startsWith("image/"));
  const files = attachments.filter((att) => !att.mediaType.startsWith("image/"));
  return (
    <>
      <article className="project-chat-message" data-role="user">
        <UserAttachments images={images} files={files} openImage={openImage} />
        {text && <div className="project-chat-plain">{text}</div>}
      </article>
      <div className="project-chat-working" role="status">
        <span className="project-chat-working-dots" aria-hidden="true">
          <span /><span /><span />
        </span>
        <span>{status}</span>
      </div>
    </>
  );
}

export const ToolGroupRow = memo(function ToolGroupRow({ tools }: { tools: ProjectChatMessage[] }) {
  const [open, setOpen] = useState(false);
  const [expandedTools, setExpandedTools] = useState<ReadonlySet<string>>(() => new Set());
  const summary = useMemo(() => summarizeToolGroup(tools), [tools]);

  const toggleTool = (id: string) => {
    setExpandedTools((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <section className="project-chat-tool-group" data-status={summary.status} data-open={open ? "true" : "false"}>
      <button
        type="button"
        className="project-chat-tool-summary"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="project-chat-tool-indicator" data-status={summary.status} aria-hidden="true">
          {summary.status === "running" ? <span className="project-chat-tool-pulse" />
            : summary.status === "failed" ? <IconError />
            : summary.status === "interrupted" ? <IconInterrupted />
            : <IconCheck />}
        </span>
        <span className="project-chat-tool-summary-text" title={summary.primary}>{summary.primary}</span>
        {summary.meta && <span className="project-chat-tool-summary-meta">{summary.meta}</span>}
        <span className="project-chat-tool-chevron" aria-hidden="true"><IconChevron /></span>
      </button>
      {open && (
        <div className="project-chat-tool-list">
          {tools.map((tool) => {
            const { kind, detail, fullDetail } = parseToolTitle(tool.title);
            const hasOutput = Boolean(tool.text);
            const isExpanded = expandedTools.has(tool.id);
            const status = tool.status === "running" ? "running"
              : tool.status === "failed" ? "failed"
              : tool.status === "interrupted" ? "interrupted"
              : "completed";
            return (
              <div key={tool.id} className="project-chat-tool-item" data-status={status}>
                {hasOutput ? (
                  <button
                    type="button"
                    className="project-chat-tool-item-row"
                    aria-expanded={isExpanded}
                    onClick={() => toggleTool(tool.id)}
                    title={fullDetail || kind}
                  >
                    <span className="project-chat-tool-dot" data-status={status} aria-hidden="true" />
                    <span className="project-chat-tool-kind">{kind}</span>
                    {detail && <span className="project-chat-tool-detail">{detail}</span>}
                    <span className="project-chat-tool-item-chevron" data-open={isExpanded ? "true" : "false"} aria-hidden="true">
                      <IconChevron />
                    </span>
                  </button>
                ) : (
                  <div className="project-chat-tool-item-row project-chat-tool-item-static" title={fullDetail || kind}>
                    <span className="project-chat-tool-dot" data-status={status} aria-hidden="true" />
                    <span className="project-chat-tool-kind">{kind}</span>
                    {detail && <span className="project-chat-tool-detail">{detail}</span>}
                  </div>
                )}
                {hasOutput && isExpanded && (
                  <div className="project-chat-tool-output">
                    <div className="project-chat-tool-output-bar">
                      <span>{fullDetail || kind}</span>
                      <CopyButton text={tool.text} label="Copy tool output" />
                    </div>
                    <pre>
                      {tool.text.split("\n").map((line, index) => (
                        <span
                          key={index}
                          data-line={!tool.text.startsWith("@@ line ") ? undefined :
                            line.startsWith("+ ") ? "added" : line.startsWith("- ") ? "removed" : undefined}
                        >
                          {line + "\n"}
                        </span>
                      ))}
                    </pre>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
});

/* ------------------------------------------------------------------ */
/*  Message Row                                                        */
/* ------------------------------------------------------------------ */

type Streaming = ReturnType<ChatSession["getState"]>["streaming"];

export const MessageRow = memo(function MessageRow({
  message,
  provider,
  showProvider,
  streaming,
  reducedMotion,
  scrollToTail,
  openImage,
  onResume,
}: {
  message: ProjectChatMessage;
  provider: string;
  showProvider: boolean;
  streaming: Streaming;
  reducedMotion: boolean;
  scrollToTail: () => void;
  openImage: (image: ShownImage) => void;
  onResume?: (() => void) | undefined;
}) {
  const { text, images, files, status } = message;
  const reviewer = message.role === "notice" && status?.startsWith("reviewer-");
  const role = reviewer && status === "reviewer-question" ? "user"
    : reviewer && status === "reviewer-answer" ? "assistant" : message.role;
  const [reveal, setReveal] = useState<{ stream: Streaming; length: number; target: number; minimumStep: number }>();
  const previous = reveal?.stream === streaming ? reveal : undefined;
  const length = streaming && !reducedMotion
    ? Math.min(text.length, previous?.length ?? streaming.initialLength)
    : text.length;
  const visibleText = text.slice(0, length);
  const remaining = text.length - length;
  // Keep the step size for this target so even a large burst drains within 18 frames.
  const minimumStep = previous?.target === text.length ? previous.minimumStep : Math.ceil(remaining / 18);

  useLayoutEffect(() => {
    if (!streaming) return;
    if (reducedMotion) {
      setReveal({ stream: streaming, length: text.length, target: text.length, minimumStep: 0 });
      return;
    }
    if (!remaining) return;
    const frame = requestAnimationFrame(() => {
      let end = Math.min(text.length, length + Math.max(4, Math.ceil(remaining * 0.14), minimumStep));
      // Keep UTF-16 surrogate pairs together.
      const last = text.charCodeAt(end - 1);
      if (end < text.length && last >= 0xd800 && last <= 0xdbff) end++;
      setReveal({ stream: streaming, length: end, target: text.length, minimumStep });
    });
    return () => cancelAnimationFrame(frame);
  }, [streaming, reducedMotion, text, length, minimumStep, remaining]);

  useLayoutEffect(() => {
    if (streaming) scrollToTail();
  }, [streaming, visibleText, scrollToTail]);

  const markdown = useMemo(() => role === "assistant" && (
    <Markdown remarkPlugins={remarkPlugins} skipHtml components={markdownComponents}>{visibleText}</Markdown>
  ), [role, visibleText]);

  if (role === "notice") {
    if (reviewer) {
      const pending = status === "reviewer-pending";
      return (
        <p className="project-chat-record" role="status" data-status={pending ? "pending" : "failed"}>
          {pending && <span className="project-chat-task-spinner" aria-hidden="true" />}
          <strong>Reviewer</strong> · {text}
        </p>
      );
    }
    if (status === "model") {
      const displayText = message.model && /^Switched to /i.test(text)
        ? `Switched to ${formatProviderModelLabel(message.model, { preferredLabel: text.replace(/^Switched to /i, "") })}`
        : text;
      return (
        <div className="project-chat-model-switch" role="status">
          <span className="project-chat-model-switch-line" aria-hidden="true" />
          <span className="project-chat-model-switch-pill">
            {message.model && <ProviderIcon model={message.model} size={13} />}
            <span>{displayText}</span>
          </span>
          <span className="project-chat-model-switch-line" aria-hidden="true" />
        </div>
      );
    }
    if (isInterruptedNotice(message)) {
      return (
        <div className="project-chat-interrupted" data-status="interrupted" role="status">
          <span className="project-chat-interrupted-icon" aria-hidden="true">
            <IconInterrupted />
          </span>
          <span className="project-chat-interrupted-text">{text}</span>
          {onResume && (
            <button
              type="button"
              className="project-chat-interrupted-resume"
              onClick={onResume}
            >
              Resume
            </button>
          )}
        </div>
      );
    }
    return <p className="project-chat-record" data-status={status} role="status">{text}</p>;
  }

  if (role === "user") {
    return (
      <article className="project-chat-message" data-role="user" data-message-id={message.id}>
        {reviewer && <strong>To reviewer</strong>}
        <UserAttachments images={images} files={files} openImage={openImage} />
        {text && <div className="project-chat-plain">{text}</div>}
        {status === "refused" && (
          <p className="project-chat-refused" role="note">Not delivered: the CLI did not take this message mid-turn. Send it again.</p>
        )}
      </article>
    );
  }

  return (
    <article className="project-chat-message" data-role="assistant" data-message-id={message.id} data-streaming={streaming ? "true" : undefined}>
      {(reviewer || showProvider || streaming) && (
        <div className="project-chat-assistant-head">
          <h4>{reviewer ? "Reviewer" : provider}</h4>
          {!streaming && text && <CopyButton text={text} label="Copy message" />}
        </div>
      )}
      <div className="project-chat-prose">{markdown}</div>
    </article>
  );
});

export function TranscriptView({
  projectName,
  connection,
  messages,
  items,
  firstMessage,
  activeProvider,
  streaming,
  reducedMotion,
  resumableNoticeId,
  turnId,
  isMerging,
  interrupting,
  mergingLabel,
  transcriptRef,
  contentRef,
  onScroll,
  onWheel,
  onKeyDown,
  onPointerDown,
  onTouchStart,
  onTouchMove,
  onContentClickCapture,
  scrollToTail,
  openImage,
  onResume,
  hidden = false,
}: {
  projectName: string;
  connection: ReturnType<ChatSession["getState"]>["connection"];
  messages: ProjectChatMessage[];
  items: TranscriptItem[];
  firstMessage?: { text: string; attachments?: ProjectChatAttachment[] } | undefined;
  activeProvider: string;
  streaming: Streaming;
  reducedMotion: boolean;
  resumableNoticeId: string | null;
  turnId: string | null;
  isMerging: boolean;
  interrupting: boolean;
  mergingLabel: string;
  transcriptRef: RefObject<HTMLDivElement | null>;
  contentRef?: RefObject<HTMLDivElement | null>;
  onScroll: (event: UIEvent<HTMLDivElement>) => void;
  onWheel?: (event: WheelEvent<HTMLDivElement>) => void;
  onKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void;
  onPointerDown?: (event: PointerEvent<HTMLDivElement>) => void;
  onTouchStart?: (event: TouchEvent<HTMLDivElement>) => void;
  onTouchMove?: (event: TouchEvent<HTMLDivElement>) => void;
  onContentClickCapture?: (event: MouseEvent<HTMLDivElement>) => void;
  scrollToTail: () => void;
  openImage: (image: ShownImage) => void;
  onResume: () => void;
  /** Kept mounted but out of view (a plan step's inspector is shown instead), so its scroll place survives. */
  hidden?: boolean;
}) {
  const connected = connection === "connected";
  return (
    <div
      className="project-chat-transcript"
      ref={transcriptRef}
      role="region"
      aria-label="Conversation"
      hidden={hidden || undefined}
      tabIndex={0}
      onScroll={onScroll}
      onWheel={onWheel}
      onKeyDown={onKeyDown}
      onPointerDown={onPointerDown}
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
    >
      <div className="project-chat-reading" ref={contentRef} onClickCapture={onContentClickCapture}>
        {connection === "loading" && (firstMessage && messages.length === 0 ? (
          <FirstMessageSent
            text={firstMessage.text}
            attachments={firstMessage.attachments}
            status="Starting the task…"
            openImage={openImage}
          />
        ) : (
          <div className="project-chat-empty">
            <p className="project-chat-notice" role="status">Loading conversation…</p>
          </div>
        ))}
        {connected && messages.length === 0 && (
          <div className="project-chat-empty">
            <h3>{projectName}</h3>
            <p>Ask the PM anything, paste a screenshot, or drop files here.</p>
          </div>
        )}
        {items.map((item) => item.kind === "tools" ? (
          <ToolGroupRow key={item.id} tools={item.tools} />
        ) : (
          <MessageRow
            key={item.message.id}
            message={item.message}
            provider={item.message.role === "assistant"
              ? (item.message.model ? providerName(item.message.model) : activeProvider)
              : ""}
            showProvider={item.showProvider}
            streaming={streaming?.id === item.message.id ? streaming : null}
            reducedMotion={streaming?.id === item.message.id && reducedMotion}
            scrollToTail={scrollToTail}
            openImage={openImage}
            onResume={item.message.id === resumableNoticeId ? onResume : undefined}
          />
        ))}
        {(turnId !== null || isMerging) && (
          <div className="project-chat-working" data-state={isMerging && !interrupting ? "merging" : undefined} role="status">
            <span className="project-chat-working-dots" aria-hidden="true">
              <span /><span /><span />
            </span>
            <span>{interrupting ? "Stopping…" : isMerging ? mergingLabel : `${activeProvider} is working…`}</span>
          </div>
        )}
      </div>
    </div>
  );
}

export function LandedFooter({ task }: { task?: ChatSessionSummary | undefined }) {
  const localCopyRemains = Boolean(task && !task.landed && !task.merging);
  return (
    <div className="project-chat-landed-footer" role="status">
      <span className="project-chat-landed-footer-icon" aria-hidden="true">
        {task?.pr?.number ? <IconMerge /> : <IconCheck />}
      </span>
      <span className="project-chat-landed-footer-text">
        {task?.pr?.number ? (
          <>
            {task.pr.url ? (
              <a
                className="project-chat-landed-footer-link"
                href={task.pr.url}
                target="_blank"
                rel="noreferrer"
              >
                {`PR #${task.pr.number}`}
              </a>
            ) : (
              `PR #${task.pr.number}`
            )}
            {" merged · Branch finished · Read-only"}
          </>
        ) : (
          "Branch finished · Read-only"
        )}
        {localCopyRemains && " — Local copy still exists on disk. Cleanup retries automatically. See Details for the reason."}
      </span>
    </div>
  );
}
