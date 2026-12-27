import {
  Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode, type RefObject, type TouchEvent, type UIEvent, type WheelEvent,
} from "react";
import { createPortal } from "react-dom";
import Markdown, { type Options } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { ProjectChatAttachment, ProjectChatFileRef, ProjectChatImageRef, ProjectChatMessage, ProjectChatShownImage } from "../../../../shared/contracts/project-chat";
import { useModalFocus } from "../components/useModalFocus";
import { formatProviderModelLabel } from "../mc/modelDisplayName";
import type { ChatSession, ChatSessionSummary } from "./chatClient";
import { useChatImage } from "./chatImages";
import { ProviderIcon, providerName } from "./ChatModelPicker";
import {
  IconCheck, IconClose, IconCopy, IconError, IconFile, IconInterrupted, IconMerge,
  isInterruptedNotice,
  type ShownImage,
} from "./chatShared";
import {
  ACTIVITY_RENDER_LIMIT, ACTIVITY_RENDER_STEP, NO_SCROLL_EDGES, WHEEL_GESTURE_MS,
  canScrollBy, formatToolDuration, hiddenErrorsLabel, hiddenLines, isAtActivityEnd, moreLinesLabel, nextFollowing,
  parseToolTitle, scrollEdges, shownTools, toolState, wheelDeltaPx,
  type ScrollEdges, type ScrollMetrics, type ToolState,
} from "./toolActivity";

export type { ShownImage };

export type TranscriptItem =
  | { kind: "message"; message: ProjectChatMessage; showProvider: boolean }
  | { kind: "tools"; id: string; tools: ProjectChatMessage[] };

/** The line that says a commit waits for the person's OK is shown only while it does, and only once: after the
 *  commit is made nothing is left of it. `waiting` is whether the task's commit waits now. */
export function withoutSettledCommitWaits(messages: ProjectChatMessage[], waiting: boolean): ProjectChatMessage[] {
  const last = waiting ? [...messages].reverse().find((message) => message.role === "notice" && message.status === "commit-wait") : undefined;
  if (!messages.some((message) => message.status === "commit-wait" && message !== last)) return messages;
  return messages.filter((message) => message.status !== "commit-wait" || message === last);
}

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

/** An image the chat sent by reference: a thumbnail once its bytes are here, and until then, or when they
 *  cannot be had, a box of about a thumbnail's size that says which. */
export function ReferencedImage({ image, openImage }: {
  image: ProjectChatImageRef;
  openImage?: ((image: ShownImage) => void) | undefined;
}) {
  const view = useChatImage(image);
  if (view.state === "shown") {
    return (
      <button type="button" className="project-chat-thumb" title={image.name} onClick={() => openImage?.({ src: view.src, name: image.name })}>
        <img src={view.src} alt={image.name} />
      </button>
    );
  }
  if (view.state === "failed") {
    return (
      <button type="button" className="project-chat-thumb project-chat-thumb-missing" data-state="failed" title={`Couldn’t load ${image.name}. Try again.`} onClick={view.retry}>
        <span>Couldn’t load image</span>
        <span className="project-chat-thumb-retry">Try again</span>
      </button>
    );
  }
  return view.state === "gone" ? (
    <span className="project-chat-thumb project-chat-thumb-missing" data-state="gone" title={`${image.name} is no longer kept in this conversation.`}>
      <span>Image no longer kept</span>
    </span>
  ) : (
    <span className="project-chat-thumb project-chat-thumb-missing" data-state="loading" role="status" aria-label={`Loading ${image.name}`} title={image.name}>
      <span aria-hidden="true">Loading image…</span>
    </span>
  );
}

function UserAttachments({
  images,
  files,
  openImage,
}: {
  images?: ProjectChatShownImage[] | undefined;
  files?: ProjectChatFileRef[] | undefined;
  openImage?: ((image: ShownImage) => void) | undefined;
}) {
  return (
    <>
      {!!images?.length && (
        <div className="project-chat-images">
          {images.map((image, index) => {
            if (!("base64" in image)) return <ReferencedImage key={index} image={image} openImage={openImage} />;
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

/** The part of a parsed Markdown node this file reads. */
export interface MarkdownBlock {
  type: string;
  position?: { start: { offset?: number }; end?: { offset?: number } } | undefined;
  children?: MarkdownBlock[];
  [field: string]: unknown;
}

const hasDefinition = (blocks: readonly MarkdownBlock[]): boolean => blocks.some((block) =>
  block.type === "definition" || block.type === "footnoteDefinition" || hasDefinition(block.children ?? []));

function afterBlankLine(text: string, lineStart: number): boolean {
  let at = lineStart - 1;
  if (at <= 0 || text[at] !== "\n") return false;
  if (text[at - 1] === "\r") at--;
  while (at > 0 && (text[at - 1] === " " || text[at - 1] === "\t")) at--;
  return at > 0 && text[at - 1] === "\n";
}

/**
 * Where a reply that is still being written can be cut in two so that parsing the halves separately draws what
 * parsing it whole draws: the start of the line its last top-level block begins on, given the blocks one parse of
 * `text` found. 0 is no cut yet; -1 is a link or footnote definition still in the last block (draw whole, keep
 * listening in case more words on that block turn it into prose); null is a definition already closed above a
 * later block after a blank line (never cut this reply).
 *
 * Everything before the last block is closed: more text cannot change it. The last block counts only once its
 * first line has ended, because a line still being written can turn out to continue the block before it
 * ("2" after a numbered list is a paragraph, "2. " is the list's next item). The cut is only made after a blank
 * line: a line that directly follows another can be read as its continuation once more text arrives.
 */
export function settledCut(text: string, blocks: readonly MarkdownBlock[], minCut = 0): number | null {
  const definition = hasDefinition(blocks);
  for (let index = blocks.length - 1; index > 0; index--) {
    const offset = blocks[index]!.position?.start.offset;
    if (offset === undefined) return definition ? -1 : 0;
    if (text.indexOf("\n", offset) === -1) continue;
    const lineStart = text.lastIndexOf("\n", offset - 1) + 1;
    if (!definition && lineStart < minCut) return 0;
    if (afterBlankLine(text, lineStart)) {
      if (!definition) return lineStart;
      return hasDefinition(blocks.slice(0, index)) ? null : -1;
    }
  }
  return definition ? -1 : 0;
}

/**
 * True when a selection endpoint (`anchorNode` or `focusNode`) sits inside any of the trailing block elements that
 * a cut at `cut` would move into a new `MarkdownPiece`. Holding only on an endpoint inside the moving block keeps
 * its DOM nodes in place without stopping splitting during Select All or selections anchored outside it.
 */
function selectionInMovedBlocks(
  container: HTMLElement | null | undefined,
  blocks: readonly MarkdownBlock[],
  cut: number,
): boolean {
  if (!container || typeof document === "undefined" || typeof document.getSelection !== "function") return false;
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed) return false;
  const { anchorNode, focusNode } = selection;
  if (!anchorNode && !focusNode) return false;
  let movedElements = 0;
  for (const block of blocks) {
    if ((block.position?.start.offset ?? 0) >= cut && block.type !== "html") movedElements++;
  }
  const elements = container.children;
  for (let index = elements.length - 1, end = Math.max(0, elements.length - movedElements); index >= end; index--) {
    const element = elements[index]!;
    if ((anchorNode && element.contains(anchorNode)) || (focusNode && element.contains(focusNode))) return true;
  }
  return false;
}

/** Everything a parse found, as text: what each block is, what it holds and where it lies, `shift` characters on. */
function parsedShape(blocks: readonly MarkdownBlock[], shift: number): string {
  return blocks.map(({ position, children, ...fields }) =>
    `${JSON.stringify(fields)}@${(position?.start.offset ?? NaN) + shift}-${(position?.end?.offset ?? NaN) + shift}[${parsedShape(children ?? [], shift)}]`).join("");
}

type OnParsed = (index: number, text: string, blocks: readonly MarkdownBlock[]) => void;

/** One separately parsed stretch of a reply. Given `onParsed`, it reports the blocks each of its parses found. */
const MarkdownPiece = memo(function MarkdownPiece({ text, index, onParsed }: { text: string; index: number; onParsed?: OnParsed | undefined }) {
  const blocks = useRef<readonly MarkdownBlock[]>([]);
  const reportingPlugins = useMemo<NonNullable<Options["remarkPlugins"]>>(() => [
    ...remarkPlugins,
    () => (tree: { children: MarkdownBlock[] }) => { blocks.current = tree.children; },
  ], []);
  useLayoutEffect(() => { onParsed?.(index, text, blocks.current); });
  return <Markdown remarkPlugins={onParsed ? reportingPlugins : remarkPlugins} skipHtml components={markdownComponents}>{text}</Markdown>;
});

/** What is set aside of a reply: `pieces` are the stretches of `prefix` that are not parsed again. */
interface SettledMarkdown {
  prefix: string;
  pieces: readonly string[];
  /** Offset in the tail past `prefix` below which a cut already failed, so it is not tried again. */
  minCut: number;
  /** Text present when `pieces`, `minCut` or `whole` was recorded; kept only while `text` still starts with it. */
  guard: string;
  whole: boolean;
}
const NOTHING_SETTLED: SettledMarkdown = { prefix: "", pieces: [], minCut: 0, guard: "", whole: false };

function keepsSettled(held: SettledMarkdown, text: string): boolean {
  if (!held.guard || !text.startsWith(held.guard)) return false;
  return held.whole || text.length > held.prefix.length;
}

/**
 * A reply's Markdown. A finished reply is parsed once, whole. While one is being written (`live`), the blocks that
 * can no longer change are set aside as pieces that are not parsed again, so each frame parses only the block
 * still growing instead of the whole reply. The pieces stay when the reply ends: redrawing it whole would freeze
 * the page for as long as the reply is long, to draw the same thing.
 *
 * Every cut is checked before anything is painted: the two halves, parsed apart, must come to exactly what the
 * parse of both together found. A cut that fails is undone and skipped until a later block boundary, because the
 * parser has context-sensitive readings (a numbered list after tab-indented code is a paragraph, but a list on its own).
 */
export function MessageMarkdown({
  text,
  live,
  containerRef,
}: {
  text: string;
  live: boolean;
  containerRef?: RefObject<HTMLElement | null> | undefined;
}) {
  const [held, setHeld] = useState(NOTHING_SETTLED);
  const valid = keepsSettled(held, text);
  // Text that no longer starts with what was set aside is another text: start again.
  const settled = valid ? held : NOTHING_SETTLED;
  const pieces = [...settled.pieces, text.slice(settled.prefix.length)];
  const latestHeld = useRef(held);
  latestHeld.current = held;
  const updateHeld = useCallback((next: SettledMarkdown) => {
    latestHeld.current = next;
    setHeld(next);
  }, []);
  const now = useRef({ text, settled, live, containerRef });
  now.current = { text, settled, live, containerRef };
  /** The cut still to be checked: the piece it ended, what the parse before it found, and what to go back to. */
  const unchecked = useRef<{ text: string; index: number; cut: number; whole: string; first?: string; before: SettledMarkdown } | null>(null);
  if (!valid) unchecked.current = null;
  const onParsed = useCallback<OnParsed>((index, parsed, blocks) => {
    const { text, settled, live, containerRef } = now.current;
    const check = unchecked.current?.text === text ? unchecked.current : null;
    if (check && index === check.index) {
      check.first = parsedShape(blocks, 0);
      return;
    }
    unchecked.current = null;
    if (index !== settled.pieces.length) return;
    if (check && check.first + parsedShape(blocks, check.cut) !== check.whole) {
      updateHeld({ ...check.before, minCut: check.cut + 1, guard: text, whole: false });
      return;
    }
    const cut = settledCut(parsed, blocks, settled.minCut);
    if (cut === null) {
      updateHeld(settled.pieces.length > 0 ? NOTHING_SETTLED : { prefix: "", pieces: [], minCut: 0, guard: text, whole: true });
    } else if (cut < 0) {
      if (settled.pieces.length > 0) updateHeld(NOTHING_SETTLED);
    } else if (cut > 0 && (live || settled.pieces.length > 0) && !selectionInMovedBlocks(containerRef?.current, blocks, cut)) {
      const prefix = settled.prefix + parsed.slice(0, cut);
      unchecked.current = { text, index, cut, whole: parsedShape(blocks, 0), before: settled };
      // A piece is kept without its last line break. A code fence left open inside a list item or quote is closed
      // by the block that follows, and the parser then leaves out the last line break before that block; at the
      // end of a text it keeps it.
      updateHeld({ prefix, pieces: [...settled.pieces, parsed.slice(0, cut).replace(/\r?\n$/, "")], minCut: 0, guard: prefix, whole: false });
    }
  }, [updateHeld]);
  useLayoutEffect(() => {
    if (!valid && latestHeld.current === held && held !== NOTHING_SETTLED) {
      updateHeld(NOTHING_SETTLED);
    }
  }, [valid, held, updateHeld]);
  // A reply that was never live and has nothing set aside is parsed as it always was, with nothing listening.
  const listening = !settled.whole && (live || settled.pieces.length > 0);
  // Every piece is drawn the same way, so the one still growing keeps its elements when it is set aside. The
  // line break is the one a whole parse puts between two blocks.
  return pieces.map((piece, index) => (
    <Fragment key={index}>
      {index > 0 && "\n"}
      <MarkdownPiece text={piece} index={index} onParsed={listening ? onParsed : undefined} />
    </Fragment>
  ));
}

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

/* ------------------------------------------------------------------ */
/*  Tool activity: one compact row per call                            */
/* ------------------------------------------------------------------ */

const STATE_LABEL: Record<ToolState, string> = {
  running: "running",
  failed: "failed",
  interrupted: "interrupted",
  completed: "done",
};

/** One tool call as a single line: state, tool name, key argument and how long it took. A click shows the
 *  call's command, output or diff underneath. */
const ToolActivityLine = memo(function ToolActivityLine({
  tool,
  expanded,
  onToggle,
}: {
  tool: ProjectChatMessage;
  expanded: boolean;
  onToggle: (id: string) => void;
}) {
  const { kind, detail, fullDetail } = parseToolTitle(tool.title);
  const state = toolState(tool);
  const expandable = Boolean(tool.text);
  const duration = state === "running" || state === "interrupted" ? "" : formatToolDuration(tool.durationMs);
  const line = (
    <>
      <span className="project-chat-activity-glyph" aria-hidden="true">
        {state === "running" ? <span className="project-chat-activity-spinner" />
          : state === "failed" ? <IconError />
          : state === "interrupted" ? <IconInterrupted />
          : <IconCheck />}
      </span>
      <span className="project-chat-activity-name">{kind}</span>
      {state !== "interrupted" && <span className="project-chat-activity-sr">{STATE_LABEL[state]}</span>}
      <span className="project-chat-activity-summary">{detail}</span>
      {state === "interrupted" && <span className="project-chat-activity-note">Interrupted</span>}
      {duration && <span className="project-chat-activity-duration">{duration}</span>}
    </>
  );
  return (
    <div className="project-chat-activity-item" data-status={state}>
      {expandable ? (
        <button
          type="button"
          className="project-chat-activity-line project-chat-activity-button"
          aria-expanded={expanded}
          title={fullDetail || kind}
          onClick={() => onToggle(tool.id)}
        >
          {line}
        </button>
      ) : (
        <div className="project-chat-activity-line" title={fullDetail || kind}>{line}</div>
      )}
      {expandable && expanded && (
        <div className="project-chat-tool-output">
          <div className="project-chat-tool-output-bar">
            <span>{fullDetail || kind}</span>
            <CopyButton text={tool.text} label="Copy tool output" />
          </div>
          <pre>
            {tool.text.split("\n").map((text, index) => (
              <span
                key={index}
                data-line={!tool.text.startsWith("@@ line ") ? undefined :
                  text.startsWith("+ ") ? "added" : text.startsWith("- ") ? "removed" : undefined}
              >
                {text + "\n"}
              </span>
            ))}
          </pre>
        </div>
      )}
    </div>
  );
});

function scrollMetrics(el: HTMLElement): ScrollMetrics {
  return { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };
}

/** The nearest element above `el` that scrolls vertically: the transcript the window sits in. */
function scrollParent(el: HTMLElement): HTMLElement | null {
  if (typeof getComputedStyle !== "function") return null;
  for (let node = el.parentElement; node; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowY;
    if ((overflow === "auto" || overflow === "scroll") && node.scrollHeight > node.clientHeight) return node;
  }
  return null;
}

/**
 * The tool calls between two messages, as consecutive one-line rows with no card around them.
 *
 * The rows grow to `ACTIVITY_WINDOW_ROWS`; from there the list is a window with its own scroll, so a long
 * run of calls does not push the conversation away. While a call is running the window follows its newest
 * row, until the reader scrolls back inside it. Failed rows scrolled out of view are counted at that edge.
 */
export const ToolActivity = memo(function ToolActivity({ tools }: { tools: ProjectChatMessage[] }) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [extraLines, setExtraLines] = useState(0);
  const [edges, setEdges] = useState<ScrollEdges>(NO_SCROLL_EDGES);
  const [hiddenErrors, setHiddenErrors] = useState({ above: 0, below: 0 });
  const windowRef = useRef<HTMLDivElement>(null);
  const linesRef = useRef<HTMLDivElement>(null);
  /** The window keeps its newest row in view until the reader scrolls back inside it. */
  const following = useRef(true);
  const lastScrollTop = useRef(0);
  /** Time of the last wheel event that belongs to a gesture scrolling this window. */
  const lastWheelInside = useRef(Number.NEGATIVE_INFINITY);

  const running = tools.some((tool) => toolState(tool) === "running");
  const runningRef = useRef(running);
  runningRef.current = running;
  const { shown, hidden } = shownTools(tools, ACTIVITY_RENDER_LIMIT + extraLines, running);
  const lastId = tools.at(-1)?.id;
  // A call that fails out of view changes no height and adds no row: its count is what re-reads the edges.
  const failedCount = tools.reduce((count, tool) => count + (toolState(tool) === "failed" ? 1 : 0), 0);

  /** The one-line part of every failed row (not its expanded output). */
  const errorLines = useCallback((): HTMLElement[] => {
    const lines = linesRef.current;
    if (!lines || typeof lines.querySelectorAll !== "function") return [];
    return Array.from(lines.querySelectorAll<HTMLElement>(
      ':scope > [data-status="failed"] > .project-chat-activity-line',
    ));
  }, []);

  const lineBoxes = useCallback((els: HTMLElement[]) => {
    const top = windowRef.current?.getBoundingClientRect().top ?? 0;
    return els.map((el) => {
      const rect = el.getBoundingClientRect();
      return { top: rect.top - top, height: rect.height };
    });
  }, []);

  /** Reads where the window stands: whether it scrolls, the fades, the failed rows out of view. */
  const measure = useCallback(() => {
    const el = windowRef.current;
    if (!el) return;
    const next = scrollEdges(scrollMetrics(el));
    setEdges((prev) => prev.scrollable === next.scrollable && prev.above === next.above && prev.below === next.below
      ? prev : next);
    let above = 0;
    let below = 0;
    if (next.scrollable) {
      const out = hiddenLines(lineBoxes(errorLines()), el.clientHeight);
      above = out.above.length;
      below = out.below.length;
    } else {
      following.current = true;
    }
    setHiddenErrors((prev) => prev.above === above && prev.below === below ? prev : { above, below });
  }, [errorLines, lineBoxes]);

  /** Follows the newest row of a running call; otherwise only re-reads the position. */
  const settle = useCallback(() => {
    const el = windowRef.current;
    if (el && runningRef.current && following.current) {
      el.scrollTop = el.scrollHeight;
      lastScrollTop.current = el.scrollTop;
    }
    measure();
  }, [measure]);

  useLayoutEffect(() => {
    settle();
  }, [settle, tools.length, lastId, shown.length, running, failedCount]);

  // Height changes that are not new rows: an expanded output, the text size, the width of the chat.
  useEffect(() => {
    const el = windowRef.current;
    const lines = linesRef.current;
    if (!el || !lines || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(settle);
    observer.observe(el);
    observer.observe(lines);
    return () => observer.disconnect();
  }, [settle]);

  // The wheel scrolls the window while it can move that way. At either end a new wheel gesture scrolls the
  // conversation by itself; a gesture that began inside the window stays attached to it by the browser, so
  // its remaining events are passed on here. Attached by hand because it may cancel the event.
  const scrollable = edges.scrollable;
  useEffect(() => {
    const el = windowRef.current;
    if (!el || !scrollable) return;
    const onWheel = (event: globalThis.WheelEvent) => {
      if (event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.deltaY === 0 || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      if (canScrollBy(scrollMetrics(el), event.deltaY)) {
        lastWheelInside.current = event.timeStamp;
        // Reading back inside the window is not scrolling back in the conversation.
        event.stopPropagation();
        return;
      }
      if (event.timeStamp - lastWheelInside.current > WHEEL_GESTURE_MS) return;
      const scroller = scrollParent(el);
      if (!scroller) return;
      lastWheelInside.current = event.timeStamp;
      if (event.cancelable) event.preventDefault();
      scroller.scrollTop += wheelDeltaPx(event.deltaY, event.deltaMode, scroller.clientHeight);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [scrollable]);

  const handleScroll = () => {
    const el = windowRef.current;
    if (!el) return;
    const metrics = scrollMetrics(el);
    following.current = nextFollowing(following.current, metrics, lastScrollTop.current);
    lastScrollTop.current = metrics.scrollTop;
    measure();
  };

  /** Brings the nearest failed row on that side into the middle of the window. */
  const jumpToError = (side: "above" | "below") => {
    const el = windowRef.current;
    if (!el) return;
    const els = errorLines();
    const boxes = lineBoxes(els);
    const out = hiddenLines(boxes, el.clientHeight);
    const index = side === "above" ? out.above.at(-1) : out.below[0];
    const box = index === undefined ? undefined : boxes[index];
    if (index === undefined || !box) return;
    el.scrollTop += box.top - (el.clientHeight - box.height) / 2;
    lastScrollTop.current = el.scrollTop;
    if (!isAtActivityEnd(scrollMetrics(el))) following.current = false;
    measure();
    els[index]?.focus({ preventScroll: true });
  };

  const toggle = useCallback((id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) {
        next.add(id);
        // Opening a call's output is reading: a running list stops following.
        if (runningRef.current) following.current = false;
      }
      return next;
    });
  }, []);

  const moreLines = hidden > 0 && (
    <button
      type="button"
      className="project-chat-activity-line project-chat-activity-button project-chat-activity-more"
      onClick={() => setExtraLines((count) => count + ACTIVITY_RENDER_STEP)}
    >
      {moreLinesLabel(hidden, running)}
    </button>
  );

  return (
    <section className="project-chat-activity" data-running={running ? "true" : undefined}>
      <div
        ref={windowRef}
        className="project-chat-activity-window"
        role="group"
        aria-label={`Tool activity, ${tools.length} ${tools.length === 1 ? "call" : "calls"}`}
        tabIndex={scrollable ? 0 : undefined}
        data-scrollable={scrollable ? "true" : undefined}
        data-fade-top={edges.above ? "true" : undefined}
        data-fade-bottom={edges.below ? "true" : undefined}
        onScroll={handleScroll}
      >
        <div ref={linesRef} className="project-chat-activity-lines">
          {running && moreLines}
          {shown.map((tool) => (
            <ToolActivityLine key={tool.id} tool={tool} expanded={expanded.has(tool.id)} onToggle={toggle} />
          ))}
          {!running && moreLines}
        </div>
      </div>
      {(["above", "below"] as const).map((side) => hiddenErrors[side] > 0 && (
        <button
          key={side}
          type="button"
          className="project-chat-activity-jump"
          data-side={side}
          title="Scroll to the failed call"
          onClick={() => jumpToError(side)}
        >
          <span aria-hidden="true">{side === "above" ? "↑" : "↓"}</span> {hiddenErrorsLabel(hiddenErrors[side], side)}
        </button>
      ))}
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

  const proseRef = useRef<HTMLDivElement>(null);
  const live = Boolean(streaming);
  const markdown = useMemo(
    () => role === "assistant" && <MessageMarkdown text={visibleText} live={live} containerRef={proseRef} />,
    [role, visibleText, live],
  );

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
      <div ref={proseRef} className="project-chat-prose">{markdown}</div>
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
  lead,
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
  /** Drawn above the conversation: a Project Chat's earlier sessions. */
  lead?: ReactNode;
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
        {lead}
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
          <ToolActivity key={item.id} tools={item.tools} />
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
