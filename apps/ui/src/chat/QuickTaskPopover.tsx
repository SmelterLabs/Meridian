import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { ProjectChatModel } from "../../../../shared/contracts/project-chat";
import { composerViewport, watchComposerBounds } from "./composerViewport";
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

/** Keep the preferred position for this opening only. A temporary loss of space
 * (keyboard, zoom, taller prompt) shouldn't permanently move the composer. */
function useQuickPosition() {
  const root = useRef<HTMLDivElement>(null);
  const header = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const card = root.current!;
    const handle = header.current!;
    let preferred: { left: number; top: number } | undefined;
    let drag: { id: number; dx: number; dy: number } | undefined;

    function place(point = preferred) {
      const view = composerViewport();
      const { width, height } = card.getBoundingClientRect();
      const x = point?.left ?? view.left + (view.width - width) / 2;
      const y = point?.top ?? view.top + Math.min(view.height * 0.18, 140);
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
  }, []);
  return { root, header };
}

/** A compact composer that floats over the current tab: one prompt, one model, one project. It does not
 *  create anything itself; Go and Save as Draft hand the prompt to the workspace, which makes the one create call. */
export function QuickTaskPopover({ project, projects, models, model, effort, busy, error, onSelectProject, onSelectModel, onGo, onSaveDraft, onClose }: {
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
  const { root, header } = useQuickPosition();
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
  }, [project.key]);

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
    if (text.trim() || files.length) {
      if (unsent.has(nextKey)) {
        setFileError("That project already has an unsent prompt. Close this one and open the other project’s Quick Task first.");
        return;
      }
      unsent.delete(project.key);
      unsent.set(nextKey, content);
    }
    onSelectProject(nextKey);
    box.current?.focus();
  }

  // Focus goes to the prompt box on opening and back to where it was on closing.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    box.current?.focus();
    return () => {
      if (before && before !== document.body && typeof before.focus === "function") before.focus();
    };
  }, []);

  // Project ordering can change under an open composer. A draggable row is also a
  // navigation target, so wait for an actual click there before dismissing.
  useEffect(() => {
    let pendingRow: Element | null = null;
    const outside = (event: PointerEvent) => {
      pendingRow = null;
      if (busy !== null || lightbox) return;
      const target = event.target as Element;
      if (root.current?.contains(target) || target.closest?.(".chat-model-popover, [data-project-order-control]")) return;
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
  }, [busy, lightbox, onClose]);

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
      onClose();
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

  return (
    <div
      className="project-chat-composer-card quick-task-popover"
      role="dialog"
      aria-label={`Quick Task for ${project.name}`}
      ref={root}
      {...dragHandlers}
      onKeyDown={(event) => {
        // Escape from a button in the composer; the model list closes itself first when it is open.
        if (event.key !== "Escape" || event.defaultPrevented || busy !== null || lightbox) return;
        if (root.current?.querySelector?.(".chat-model-popover")) return;
        event.preventDefault();
        onClose();
      }}
    >
      <div className="quick-task-head" ref={header} title="Drag to move Quick Task">
        <span className="quick-task-label">
          <svg width="10" height="16" viewBox="0 0 10 16" fill="currentColor" aria-hidden="true">
            <path d="M1 1h3v3H1zM6 1h3v3H6zM1 6.5h3v3H1zM6 6.5h3v3H6zM1 12h3v3H1zM6 12h3v3H6z" />
          </svg>
          Quick Task
        </span>
        {projects.length > 1 ? (
          <select
            className="project-chat-project-select quick-task-project quick-task-project-select"
            aria-label="Target project"
            title={project.folder}
            value={project.key}
            disabled={busy !== null}
            onChange={(event) => switchProject(event.target.value)}
          >
            {projects.map((entry) => (
              <option key={entry.key} value={entry.key}>{entry.name}</option>
            ))}
          </select>
        ) : (
          <span className="project-chat-project-badge quick-task-project" title={project.folder}>{project.name}</span>
        )}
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
        placeholder={`What should a task in ${project.name} do?`}
        rows={4}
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
            title="Save as a draft with this project’s context brief: no worktree and no CLI until you start it"
            disabled={!ready}
            onClick={() => onSaveDraft(text, files)}
          >
            <span>{busy === "draft" ? "Saving…" : "Save as Draft"}</span>
            <kbd>Shift+Enter</kbd>
          </button>
          <button
            type="button"
            className="project-chat-send-btn"
            title="Create the task with this project’s context brief and start it now"
            disabled={!ready}
            onClick={() => onGo(text, files)}
          >
            <IconSend />
            <span>{busy === "go" ? "Starting…" : "Go"}</span>
            <kbd>Enter</kbd>
          </button>
        </div>
      </div>
      <p className="quick-task-hint">
        Ctrl+Enter or Alt+Enter for a new line · Esc to close
      </p>
      {dragging && <DropOverlay />}
      <ImageLightbox image={lightbox} onClose={() => setLightbox(null)} />
    </div>
  );
}

export function IconQuickTask() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6.75 1.25 2.5 6.75h3L5.25 10.75 9.5 5.25h-3z" />
    </svg>
  );
}
