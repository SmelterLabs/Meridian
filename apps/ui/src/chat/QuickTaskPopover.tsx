import { createPortal } from "react-dom";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { ProjectChatModel } from "../../../../shared/contracts/project-chat";
import { composerViewport, watchComposerBounds } from "./composerViewport";
import { isPhoneScreen } from "../smallScreen";
import { ChatModelPicker } from "./ChatModelPicker";
import { AttachmentPicker, ComposerAttachments, DropOverlay, pasteImages, useFileDrop, useImagePreviews } from "./ChatComposer";
import { ImageLightbox } from "./TranscriptView";
import { attachmentError, IconClose, IconSend, type RegisteredProject, type ShownImage } from "./chatShared";

/** The keys of a keyboard event that the Quick Task rules read. */
export type QuickKeyEvent = {
  key: string;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  repeat?: boolean;
  isComposing?: boolean;
};

export const QUICK_TASK_SHORTCUT_LABEL = "Ctrl+Q";

/** Ctrl+Q, with no other modifier, opens the Quick Task composer for the active project.
 *  Matching Ctrl alone keeps it off Alt-based dictation hotkeys, AltGr (Ctrl+Alt), and macOS Cmd+Q. */
export function isQuickTaskShortcut(event: QuickKeyEvent): boolean {
  return Boolean(event.ctrlKey) && !event.altKey && !event.metaKey && !event.shiftKey && !event.repeat &&
    event.key.toLowerCase() === "q";
}

export type QuickComposerAction = "go" | "draft" | "newline" | "close";

/** What a key pressed in the composer's prompt box does. Enter and Shift+Enter are both actions, so a line
 *  break is Ctrl+Enter or Alt+Enter. A key that confirms an input method's composition is left to it. */
export function quickComposerKeyAction(event: QuickKeyEvent): QuickComposerAction | null {
  if (event.isComposing) return null;
  if (event.key === "Escape") return "close";
  if (event.key !== "Enter") return null;
  if (event.ctrlKey || event.altKey || event.metaKey) return "newline";
  return event.shiftKey ? "draft" : "go";
}

/** Which project a Quick Task composer targets: the row whose button was clicked, or, opened by the
 *  shortcut, the active project. */
export function quickTaskTarget(
  source: { kind: "row"; projectKey: string } | { kind: "shortcut" },
  activeProjectKey: string | null,
): string | null {
  return source.kind === "row" ? source.projectKey : activeProjectKey;
}

/** What was typed for each project and not yet sent, kept for the life of the page so that Escape, or a click
 *  elsewhere, never costs the person their words. Cleared when the task or draft is created. */
type QuickContent = { text: string; files: File[] };
const empty: QuickContent = { text: "", files: [] };
const unsent = new Map<string, QuickContent>();

export function clearQuickTask(projectKey: string) {
  unsent.delete(projectKey);
}

const preparedListeners = new Set<() => void>();

/** Puts prepared words in a project's Quick Task composer, for the person to read, change and send. Words
 *  they had already typed are kept above it, and the same words are never added twice. */
export function prepareQuickTask(projectKey: string, text: string) {
  const now = unsent.get(projectKey);
  if (!now?.text.includes(text)) {
    unsent.set(projectKey, { text: now?.text.trim() ? `${now.text.trimEnd()}\n\n${text}` : text, files: now?.files ?? [] });
  }
  for (const listener of preparedListeners) listener();
}

/** Keep the preferred position for this opening only. A temporary loss of space
 * (keyboard, zoom, taller prompt) shouldn't permanently move the composer. */
function useQuickPosition(floating: boolean) {
  const root = useRef<HTMLDivElement>(null);
  const header = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!floating) return;
    const card = root.current!;
    const handle = header.current!;
    let preferred: { left: number; top: number } | undefined;
    let drag: { id: number; dx: number; dy: number } | undefined;

    function place(point = preferred) {
      const view = composerViewport();
      const { width, height } = card.getBoundingClientRect();
      // On a phone it is a sheet along the bottom of what is visible, so it sits on the keyboard.
      const sheet = isPhoneScreen();
      const x = sheet ? view.left : point?.left ?? view.left + (view.width - width) / 2;
      const y = sheet ? view.top + view.height - height : point?.top ?? view.top + Math.min(view.height * 0.18, 140);
      const left = Math.max(view.left, Math.min(x, view.left + view.width - width));
      const top = Math.max(view.top, Math.min(y, view.top + view.height - height));
      card.style.left = `${left}px`;
      card.style.top = `${top}px`;
      return { left, top };
    }

    function fit() {
      const { width, height } = composerViewport();
      card.style.maxWidth = `${Math.max(0, width - 24)}px`;
      card.style.maxHeight = `${height}px`;
      place();
    }

    function start(event: PointerEvent) {
      if (drag || !event.isPrimary || event.button !== 0) return;
      const target = event.target as Element;
      if (target !== handle && !target.closest?.(".quick-task-label, .project-chat-project-badge")) return;
      const rect = card.getBoundingClientRect();
      handle.setPointerCapture(event.pointerId);
      drag = { id: event.pointerId, dx: event.clientX - rect.left, dy: event.clientY - rect.top };
      handle.setAttribute("data-dragging", "true");
      event.preventDefault(); // Keep the textarea focus and selection.
    }

    function move(event: PointerEvent) {
      if (drag?.id !== event.pointerId) return;
      preferred = place({ left: event.clientX - drag.dx, top: event.clientY - drag.dy });
    }

    function finish(event: PointerEvent) {
      if (drag?.id !== event.pointerId) return;
      drag = undefined;
      handle.removeAttribute("data-dragging");
      if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId);
    }

    fit();
    const unwatch = watchComposerBounds(card, fit);
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    handle.addEventListener("pointerdown", start, options);
    handle.addEventListener("pointermove", move, options);
    handle.addEventListener("pointerup", finish, options);
    handle.addEventListener("pointercancel", finish, options);
    handle.addEventListener("lostpointercapture", finish, options);
    return () => {
      unwatch();
      listeners.abort();
    };
  }, [floating]);
  return { root, header };
}

const COLLAPSED_KEY = "meridian.quickTaskCollapsed";

/** Only the controls move. The composer stays mounted outside the scrollable sidebar
 * so the floating card is never clipped by a themed pane's backdrop filter. */
export function QuickTaskPopover({ dock, floating, submitted, onPopOut, project, projects, models, model, effort, busy, error, onSelectProject, onSelectModel, onGo, onSaveDraft, onClose }: {
  dock: HTMLElement;
  floating: boolean;
  submitted: number;
  onPopOut: () => void;
  project: RegisteredProject;
  projects: readonly RegisteredProject[];
  models: ProjectChatModel[];
  model: string;
  effort?: string | undefined;
  busy: "go" | "draft" | null;
  error: string | null;
  onSelectProject: (projectKey: string) => void;
  onSelectModel: (model: string, effort?: string) => void;
  onGo: (prompt: string, files: File[]) => void;
  onSaveDraft: (prompt: string, files: File[]) => void;
  onClose: () => void;
}) {
  const { root, header } = useQuickPosition(floating);
  const [collapsed, setCollapsed] = useState(() => {
    try { return localStorage.getItem(COLLAPSED_KEY) === "1"; } catch { return false; }
  });
  const toggle = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef<HTMLElement | null>(null);
  const focusDock = useRef(false);
  const lastSubmission = useRef(submitted);
  const visible = floating || !collapsed;

  const box = useRef<HTMLTextAreaElement>(null);
  const caret = useRef<number | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const [lightbox, setLightbox] = useState<ShownImage | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [content, setContent] = useState(() => unsent.get(project.key) ?? empty);
  const { text, files } = content;
  const previews = useImagePreviews(files);
  const ready = Boolean(text.trim() || files.length) && Boolean(model) && busy === null;

  useLayoutEffect(() => {
    setContent(unsent.get(project.key) ?? empty);
    setFileError(null);
    setLightbox(null);
  }, [project.key, submitted]);

  // Words prepared for this project while the composer was already showing it.
  useLayoutEffect(() => {
    const prepared = () => setContent(unsent.get(project.key) ?? empty);
    preparedListeners.add(prepared);
    return () => { preparedListeners.delete(prepared); };
  }, [project.key]);

  function fold(next: boolean) {
    setCollapsed(next);
    try { localStorage.setItem(COLLAPSED_KEY, next ? "1" : "0"); } catch { /* Keep the local preference. */ }
  }

  function dismiss() {
    if (floating) onClose();
    else {
      fold(true);
      toggle.current?.focus();
    }
  }

  function change(next: string, selected = files) {
    const value = { text: next, files: selected };
    setContent(value);
    if (next || selected.length) unsent.set(project.key, value);
    else unsent.delete(project.key);
  }

  function addFiles(incoming: File[]) {
    if (busy || !incoming.length) return;
    const next = [...files, ...incoming];
    const issue = attachmentError(next);
    setFileError(issue);
    if (!issue) change(text, next);
    box.current?.focus();
  }

  const { dragging, dragHandlers } = useFileDrop(addFiles);

  function switchProject(nextKey: string) {
    if (busy || !nextKey || nextKey === project.key) return;
    if (text || files.length) {
      if (unsent.has(nextKey)) {
        setFileError("That project has unsent work. Use its lightning button in the sidebar to open it separately.");
        return;
      }
      unsent.delete(project.key);
      unsent.set(nextKey, content);
    }
    onSelectProject(nextKey);
    box.current?.focus();
  }

  // Never take focus from a conversation on startup or while browsing.
  useLayoutEffect(() => {
    const sent = lastSubmission.current !== submitted;
    lastSubmission.current = submitted;
    if (floating) {
      restoreFocus.current = document.activeElement as HTMLElement | null;
      box.current?.focus();
    } else if (focusDock.current || (sent && !restoreFocus.current &&
      (!document.activeElement || document.activeElement === document.body || dock.contains(document.activeElement)))) {
      box.current?.focus();
    } else if (restoreFocus.current) {
      const before = restoreFocus.current;
      if (before !== document.body && before.isConnected !== false) before.focus();
      else (box.current ?? toggle.current)?.focus();
    }
    if (!floating) {
      restoreFocus.current = null;
      focusDock.current = false;
    }
  }, [floating, submitted, collapsed, dock]);

  // Project ordering can change under an open composer. A draggable row is also a
  // navigation target, so wait for an actual click there before dismissing.
  useEffect(() => {
    if (!floating) return;
    let pendingRow: Element | null = null;
    const outside = (event: PointerEvent) => {
      pendingRow = null;
      if (busy !== null || lightbox) return;
      const target = event.target as Element;
      if (root.current?.contains(target) || target.closest?.(".chat-model-popover, .chat-attach-menu, [data-project-order-control]")) return;
      if (event.button === 2 && target.closest?.(".project-chat-group-head, .project-chat-task-main")) return;
      if (!target.closest?.(".project-chat-group-actions, .project-chat-row-end")) {
        pendingRow = target.closest?.("[data-draggable-pin]") ?? null;
      }
      if (!pendingRow) onClose();
    };
    const finishClick = (event: MouseEvent) => {
      if (pendingRow?.contains(event.target as Node)) onClose();
      pendingRow = null;
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("click", finishClick);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("click", finishClick);
    };
  }, [floating, busy, lightbox, onClose]);

  // After a line break is inserted by hand, the caret goes after it.
  useEffect(() => {
    if (caret.current === null) return;
    const at = caret.current;
    caret.current = null;
    box.current?.setSelectionRange(at, at);
  }, [text]);

  function onKeyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>) {
    const action = quickComposerKeyAction({
      key: event.key,
      altKey: event.altKey,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      shiftKey: event.shiftKey,
      isComposing: event.nativeEvent.isComposing,
    });
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    if (busy !== null) return;
    if (action === "close") {
      dismiss();
    } else if (action === "newline") {
      const el = event.currentTarget;
      const start = el.selectionStart ?? text.length;
      const end = el.selectionEnd ?? start;
      caret.current = start + 1;
      change(`${text.slice(0, start)}\n${text.slice(end)}`);
    } else if (ready) {
      if (action === "go") onGo(text, files);
      else onSaveDraft(text, files);
    }
  }

  const selector = projects.length > 1 ? (
    <select
      className="project-chat-project-select quick-task-project quick-task-project-select"
      aria-label="Target project"
      title={project.folder}
      value={project.key}
      disabled={busy !== null}
      onChange={(event) => switchProject(event.target.value)}
    >
      {projects.map((entry) => (
        <option key={entry.key} value={entry.key}>
          {entry.name}{entry.key !== project.key && unsent.has(entry.key) ? " (unsent)" : ""}
        </option>
      ))}
    </select>
  ) : (
    <span className="project-chat-project-badge quick-task-project" title={project.folder}>{project.name}</span>
  );

  const card = visible && (
    <div
      className={`project-chat-composer-card ${floating ? "quick-task-popover" : "quick-task-docked"}`}
      role={floating ? "dialog" : "group"}
      aria-label={floating ? `Quick Task for ${project.name}` : `Targeting ${project.name}`}
      ref={root}
      {...dragHandlers}
      onKeyDown={(event) => {
        // Escape from a button in the composer; the model list closes itself first when it is open.
        if (event.key !== "Escape" || event.defaultPrevented || busy !== null || lightbox) return;
        if (root.current?.querySelector?.(".chat-model-popover")) return;
        event.preventDefault();
        dismiss();
      }}
    >
      {floating ? (
        <div className="quick-task-head" ref={header} title="Drag to move Quick Task">
          <span className="quick-task-label">
            <svg width="10" height="16" viewBox="0 0 10 16" fill="currentColor" aria-hidden="true">
              <path d="M1 1h3v3H1zM6 1h3v3H6zM1 6.5h3v3H1zM6 6.5h3v3H6zM1 12h3v3H1zM6 12h3v3H6z" />
            </svg>
            Quick Task
          </span>
          {selector}
          <button type="button" className="project-chat-icon-btn quick-task-return" aria-label="Dock Quick Task"
            title="Dock Quick Task" onClick={() => { focusDock.current = true; fold(false); onClose(); }}>
            <DockIcon />
          </button>
          <button
            type="button"
            className="project-chat-icon-btn quick-task-close"
            aria-label="Close Quick Task"
            title="Close (Esc)"
            disabled={busy !== null}
            onClick={onClose}
          >
            <IconClose />
          </button>
        </div>
      ) : <div className="quick-task-target"><span>To</span>{selector}</div>}
      <ComposerAttachments files={files} previews={previews} disabled={busy !== null}
        onRemove={(index) => {
          change(text, files.filter((_, i) => i !== index));
          setFileError(null);
          box.current?.focus();
        }}
        onOpenImage={setLightbox}
      />
      <textarea
        ref={box}
        className="quick-task-input"
        aria-label={`Task for ${project.name}`}
        placeholder={floating ? `What should a task in ${project.name} do?` : "What needs doing?"}
        rows={floating ? 4 : 2}
        maxLength={32768}
        value={text}
        readOnly={busy !== null}
        onChange={(event) => change(event.target.value)}
        onPaste={pasteImages(files.length, addFiles)}
        onKeyDown={onKeyDown}
      />
      {fileError && <p className="project-chat-field-error quick-task-error" role="alert">{fileError}</p>}
      {error && <p className="project-chat-sessions-error quick-task-error" role="alert">{error}</p>}
      <div className="project-chat-composer-bar">
        <div className="project-chat-composer-left">
          <AttachmentPicker input={input} disabled={busy !== null} onAdd={addFiles} />
          {model && (
            <ChatModelPicker models={models} model={model} effort={effort} disabled={busy !== null} onSelect={onSelectModel} />
          )}
        </div>
        <div className="project-chat-actions quick-task-actions">
          <button
            type="button"
            className="project-chat-pill-btn project-chat-save-draft-btn"
            aria-keyshortcuts="Shift+Enter"
            title="Save a draft with the project brief (Shift+Enter), without starting the task. A title is suggested when you start it."
            disabled={!ready}
            onClick={() => onSaveDraft(text, files)}
          >
            <span>{busy === "draft" ? "Saving…" : floating ? "Save as Draft" : "Save Draft"}</span>
            <kbd>Shift+Enter</kbd>
          </button>
          <button
            type="button"
            className="project-chat-send-btn"
            aria-keyshortcuts="Enter"
            title="Create the task (Enter) with this project’s context brief and start it now"
            disabled={!ready}
            onClick={() => onGo(text, files)}
          >
            <IconSend />
            <span>{busy === "go" ? "Starting…" : floating ? "Go" : "Start"}</span>
            <kbd>Enter</kbd>
          </button>
        </div>
      </div>
      {floating && <p className="quick-task-hint">
        Ctrl+Enter or Alt+Enter for a new line · Esc to close
      </p>}
      {dragging && <DropOverlay />}
      <ImageLightbox image={lightbox} onClose={() => setLightbox(null)} />
    </div>
  );

  if (floating) return card;
  return createPortal(
    <section className="quick-task-dock" aria-label="Quick Task">
      <div className="quick-task-dock-head">
        <button type="button" className="quick-task-toggle" ref={toggle} aria-expanded={!collapsed}
          onClick={() => { focusDock.current = collapsed; fold(!collapsed); }}>
          <span aria-hidden="true">{collapsed ? "▸" : "▾"}</span>
          <IconQuickTask /> Quick Task
          {collapsed && (text || files.length) && <span className="quick-task-unsent">Unsent</span>}
        </button>
        <button type="button" className="project-chat-icon-btn" title="Pop out Quick Task"
          aria-label="Pop out Quick Task" onClick={onPopOut}>
          <DockIcon out />
        </button>
      </div>
      {card}
    </section>, dock,
  );
}

function DockIcon({ out = false }: { out?: boolean }) {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M7 3H2v11h11V9M7 9l7-7" />
      <path d={out ? "M9 2h5v5" : "M7 4v5h5"} />
    </svg>
  );
}

export function IconQuickTask() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6.75 1.25 2.5 6.75h3L5.25 10.75 9.5 5.25h-3z" />
    </svg>
  );
}
