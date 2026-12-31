import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ChangeEvent, type ClipboardEvent, type DragEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { isPhoneOrTouchScreen } from "../smallScreen";
import { getAppearance, subscribeAppearance } from "../theme/appearance";
import { chatEffort } from "../../../../shared/chat-effort.js";
import { DRAFT_EDIT_MS, draftHasChoice } from "../../../../shared/draft-start.js";
import type { ProjectChatAttachment, ProjectChatContextUsage, ProjectChatModel } from "../../../../shared/contracts/project-chat";
import {
  ChatSession, closeChatSession, reportDraftEditing, startDraftSession, updateDraftSession,
  type ChatSessionSummary,
} from "./chatClient";
import { useConfirmDialog } from "../components/ConfirmDialog";
import { ChatModelPicker } from "./ChatModelPicker";
import { ContextRing, type ContextRingClearing } from "./ContextRing";
import { PlanProgressTrack } from "./PlanProgressTrack";
import { FirstMessageSent, ImageLightbox } from "./TranscriptView";
import {
  IconCamera, IconClose, IconFile, IconFolder, IconImage, IconPaperclip, IconSend, IconStop,
  attachmentError, extractPastedImages, formatBytes, readAttachments,
  DRAFT_HOLD_LABELS, draftStartConfirmation, draftStartsAreOff, draftWords, drafts, startedByMeridian, type RegisteredProject, type ShownImage,
} from "./chatShared";
import { openProjectAutomation } from "../settings/settingsStore";
import { NEW_TASK_DRAFT_KEY } from "./draftStore";
import { composerViewport, watchComposerBounds } from "./composerViewport";
import { pickerPosition } from "./modelPicker";

export function useImagePreviews(files: File[]): Map<File, string> {
  // Pasted and attached images preview from object URLs, released when the list changes or the composer unmounts.
  const [previews, setPreviews] = useState(() => new Map<File, string>());
  useLayoutEffect(() => {
    const urls = new Map<File, string>();
    if (typeof URL.createObjectURL === "function") {
      for (const file of files) {
        if (file.type.startsWith("image/") && !urls.has(file)) urls.set(file, URL.createObjectURL(file));
      }
    }
    setPreviews(urls);
    return () => urls.forEach(url => URL.revokeObjectURL(url));
  }, [files]);
  return previews;
}

export function useFileDrop(onFiles: (files: File[]) => void) {
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const dragHandlers = {
    onDragEnter(event: DragEvent<HTMLDivElement>) {
      if (!event.dataTransfer?.types?.includes("Files")) return;
      event.preventDefault();
      dragDepth.current++;
      setDragging(true);
    },
    onDragOver(event: DragEvent<HTMLDivElement>) {
      if (!event.dataTransfer?.types?.includes("Files")) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
    },
    onDragLeave(event: DragEvent<HTMLDivElement>) {
      if (!event.dataTransfer?.types?.includes("Files")) return;
      event.preventDefault();
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (dragDepth.current === 0) setDragging(false);
    },
    onDrop(event: DragEvent<HTMLDivElement>) {
      event.preventDefault();
      dragDepth.current = 0;
      setDragging(false);
      const dropped = Array.from(event.dataTransfer?.files ?? []);
      if (dropped.length) onFiles(dropped);
    },
  };
  return { dragging, dragHandlers };
}

export function pasteImages(count: number, onAdd: (files: File[]) => void) {
  return (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const images = extractPastedImages(event.clipboardData, count);
    if (!images.length) return;
    event.preventDefault();
    onAdd(images);
  };
}

/** The image types a message can carry; `attachmentError` refuses any other image. */
const IMAGE_TYPES = "image/png,image/jpeg,image/gif,image/webp";
const ATTACH_MENU = { width: 208, room: 168, least: 168, most: 320 };
const ATTACH_SOURCES = [
  { key: "gallery", label: "Gallery", Icon: IconImage },
  { key: "camera", label: "Camera", Icon: IconCamera },
  { key: "files", label: "Files", Icon: IconFolder },
] as const;
type AttachSource = typeof ATTACH_SOURCES[number]["key"];

/**
 * The paperclip. On a desktop it opens the file picker directly. On a phone or a touch screen it first offers
 * Gallery, Camera and Files, each with a file input of its own: an input that accepts anything makes Android
 * ask with its own sheet, which lists the camera twice (photo and video) and has no gallery.
 */
export function AttachmentPicker({ input, disabled, onAdd }: {
  input: RefObject<HTMLInputElement | null>;
  disabled: boolean;
  onAdd: (files: File[]) => void;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const gallery = useRef<HTMLInputElement>(null);
  const camera = useRef<HTMLInputElement>(null);
  const [visible, setVisible] = useState(false);
  const [position, setPosition] = useState<ReturnType<typeof pickerPosition>>();
  const open = visible && !disabled;
  const inputs: Record<AttachSource, RefObject<HTMLInputElement | null>> = { gallery, camera, files: input };

  function close() {
    setVisible(false);
    trigger.current?.focus();
  }

  useLayoutEffect(() => {
    // A menu hidden by a send or a read does not come back by itself when the composer is free again.
    if (disabled) setVisible(false);
  }, [disabled]);

  useLayoutEffect(() => {
    if (!open) return;
    function place() {
      // Above the paperclip, inside what the on-screen keyboard leaves visible.
      if (trigger.current) setPosition(pickerPosition(trigger.current.getBoundingClientRect(), true,
        composerViewport(), window.innerHeight, ATTACH_MENU));
    }
    function outside(event: PointerEvent) {
      if (!menu.current?.contains(event.target as Node) && !trigger.current?.contains(event.target as Node)) setVisible(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing) return;
      // The composer and the Quick Task sheet also act on Escape; this one only closes the menu.
      event.preventDefault();
      event.stopPropagation();
      close();
    }
    place();
    menu.current?.querySelector("button")?.focus({ preventScroll: true });
    document.addEventListener("pointerdown", outside, true);
    window.addEventListener("keydown", escape, true);
    window.addEventListener("scroll", place, true);
    const unwatch = watchComposerBounds(trigger.current?.closest?.(".project-chat-composer-card") ?? null, place);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("keydown", escape, true);
      window.removeEventListener("scroll", place, true);
      unwatch();
    };
  }, [open]);

  function pick(source: AttachSource) {
    close();
    inputs[source].current?.click();
  }

  function move(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key === "Tab") return void setVisible(false);
    const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button")];
    const at = items.indexOf(event.target as HTMLButtonElement);
    const next = event.key === "ArrowDown" ? items[(at + 1) % items.length]
      : event.key === "ArrowUp" ? items[(at - 1 + items.length) % items.length]
      : event.key === "Home" ? items[0]
      : event.key === "End" ? items[items.length - 1]
      : undefined;
    if (!next) return;
    event.preventDefault();
    next.focus();
  }

  function add(event: ChangeEvent<HTMLInputElement>) {
    onAdd(Array.from(event.currentTarget.files ?? []));
    // So the same file can be chosen again after it was removed.
    event.currentTarget.value = "";
  }

  return (
    <>
      <button type="button" ref={trigger} className="project-chat-icon-btn" aria-label="Attach files"
        title="Attach files or paste screenshot" disabled={disabled}
        aria-expanded={open || undefined} aria-controls={open ? id : undefined}
        onClick={() => {
          if (open) setVisible(false);
          else if (isPhoneOrTouchScreen()) setVisible(true);
          else input.current?.click();
        }}>
        <IconPaperclip />
      </button>
      <input ref={input} type="file" multiple hidden disabled={disabled} data-attach-source="files" onChange={add} />
      <input ref={gallery} type="file" accept={IMAGE_TYPES} multiple hidden disabled={disabled}
        data-attach-source="gallery" onChange={add} />
      <input ref={camera} type="file" accept="image/*" capture="environment" hidden disabled={disabled}
        data-attach-source="camera" onChange={add} />
      {open && createPortal(
        <div className="chat-attach-menu" ref={menu} id={id} role="menu" aria-label="Attach from" style={position} onKeyDown={move}>
          {ATTACH_SOURCES.map(({ key, label, Icon }) => (
            <button key={key} type="button" role="menuitem" data-attach-source={key} onClick={() => pick(key)}>
              <Icon />
              <span>{label}</span>
            </button>
          ))}
        </div>, document.body)}
    </>
  );
}

export function ComposerAttachments({
  files,
  previews,
  disabled,
  onRemove,
  onOpenImage,
}: {
  files: File[];
  previews: Map<File, string>;
  disabled: boolean;
  onRemove: (index: number) => void;
  onOpenImage: (image: ShownImage) => void;
}) {
  if (!files.length) return null;
  return (
    <div className="project-chat-attachments">
      {files.map((file, index) => {
        const preview = previews.get(file);
        return preview ? (
          <span key={index} className="project-chat-composer-thumb">
            <button type="button" title={file.name} onClick={() => onOpenImage({ src: preview, name: file.name })}>
              <img src={preview} alt={file.name} />
            </button>
            <button
              type="button"
              className="project-chat-composer-remove"
              title={`Remove ${file.name}`}
              aria-label={`Remove ${file.name}`}
              disabled={disabled}
              onClick={() => onRemove(index)}
            >
              ×
            </button>
          </span>
        ) : (
          <span key={index} className="project-chat-composer-file" title={file.name}>
            <IconFile />
            <span className="project-chat-composer-file-name">{file.name}</span>
            <span className="project-chat-composer-file-size">{formatBytes(file.size)}</span>
            <button
              type="button"
              className="project-chat-composer-file-remove"
              aria-label={`Remove ${file.name}`}
              disabled={disabled}
              onClick={() => onRemove(index)}
            >
              ×
            </button>
          </span>
        );
      })}
    </div>
  );
}

export function DropOverlay() {
  return (
    <div className="project-chat-drop-overlay" aria-hidden="true">
      <div className="project-chat-drop-card">
        <IconPaperclip />
        <span>Drop screenshots or files to attach</span>
      </div>
    </div>
  );
}

// A change in density can wrap an existing draft onto a different number of lines.
function useComposerHeight(textareaRef: RefObject<HTMLTextAreaElement | null>, draft: string) {
  const { density } = useSyncExternalStore(subscribeAppearance, getAppearance, getAppearance);
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el || typeof el.scrollHeight !== "number") return;
    el.style.height = "auto";
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 36), 200)}px`;
  }, [textareaRef, draft, density]);
}

export function DraftTaskComposer({ projects, projectKey, models, model, effort, busy, error, onChangeProject, onSelectModel, onCancel, onSubmit, onSaveDraft }: {
  projects: RegisteredProject[];
  projectKey: string;
  models: ProjectChatModel[];
  model: string;
  effort?: string | undefined;
  busy: boolean;
  error: string | null;
  onChangeProject: (key: string) => void;
  onSelectModel: (model: string, effort?: string) => void;
  onCancel: () => void;
  onSubmit: (text: string, attachments: ProjectChatAttachment[]) => void;
  onSaveDraft?: ((text: string, attachments: ProjectChatAttachment[]) => void) | undefined;
}) {
  // Kept in the draft store, so a new task being written survives a reload or a cold start like any message.
  const [draft, setDraft] = useState(() => drafts.get(NEW_TASK_DRAFT_KEY) ?? "");
  useEffect(() => {
    if (draft) drafts.set(NEW_TASK_DRAFT_KEY, draft);
    else drafts.delete(NEW_TASK_DRAFT_KEY);
  }, [draft]);
  const [files, setFiles] = useState<File[]>([]);
  const [reading, setReading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<ShownImage | null>(null);
  const [submitted, setSubmitted] = useState<{ text: string; files: File[]; attachments: ProjectChatAttachment[] } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const mounted = useRef(true);
  const project = projects.find((p) => p.key === projectKey) ?? projects[0];
  const previews = useImagePreviews(files);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  function addFiles(incoming: File[]) {
    if (busy || reading || !incoming.length) return;
    const all = [...files, ...incoming];
    const issue = attachmentError(all);
    if (issue) {
      setFileError(issue);
      return;
    }
    setFiles(all);
    setFileError(null);
  }

  const { dragging, dragHandlers } = useFileDrop(addFiles);

  useComposerHeight(textareaRef, draft);

  useEffect(() => {
    textareaRef.current?.focus();
  }, [projectKey]);

  useEffect(() => {
    if (!busy && error && submitted !== null) {
      setDraft(submitted.text);
      setFiles(submitted.files);
      setSubmitted(null);
    }
  }, [busy, error, submitted]);

  const canSend = Boolean((draft.trim() || files.length > 0) && model && !busy && !reading);

  async function handleSend(save = false) {
    if (!canSend) return;
    const text = draft;
    const selectedFiles = files;
    let attachments: ProjectChatAttachment[] = [];
    if (selectedFiles.length) {
      setReading(true);
      setFileError(null);
      try {
        attachments = await readAttachments(selectedFiles);
      } catch {
        if (mounted.current) {
          setReading(false);
          setFileError("Couldn’t read an attachment. Remove it or try again.");
        }
        return;
      }
      if (!mounted.current) return;
      setReading(false);
    }
    if (save && onSaveDraft) {
      onSaveDraft(text, attachments);
      return;
    }
    setSubmitted({ text, files: selectedFiles, attachments });
    setDraft("");
    setFiles([]);
    onSubmit(text, attachments);
  }

  return (
    <div
      className="project-chat-shell"
      data-dragging={dragging ? "true" : undefined}
      {...dragHandlers}
    >
      <div className="project-chat-header">
        <div className="project-chat-header-title">
          <h2>New task</h2>
          <select
            className="project-chat-draft-project"
            aria-label="Project"
            value={projectKey}
            disabled={busy}
            onChange={(event) => onChangeProject(event.target.value)}
          >
            {projects.map((p) => <option key={p.key} value={p.key}>{p.name}</option>)}
          </select>
        </div>
        <div className="project-chat-header-actions">
          <button type="button" className="project-chat-pill-btn" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
        </div>
      </div>

      <div className="project-chat-transcript" role="region" aria-label="New task">
        <div className="project-chat-reading">
          {submitted ? (
            <FirstMessageSent
              text={submitted.text}
              attachments={submitted.attachments}
              status={`Setting up this task’s copy of ${project?.name ?? "the project"}…`}
              openImage={setLightbox}
            />
          ) : (
            <div className="project-chat-empty">
              <h2 className="project-chat-empty-title">New task in {project?.name ?? "project"}</h2>
              <p className="project-chat-empty-hint">Works in its own copy of the project, on its own branch. Type what you want done, paste a screenshot, or drop files here.</p>
            </div>
          )}
        </div>
      </div>

      <div className="project-chat-dock">
        {error && <div className="project-chat-status project-chat-status-error" role="alert"><span>{error}</span></div>}
        <form
          className="project-chat-composer"
          onSubmit={(event) => {
            event.preventDefault();
            void handleSend();
          }}
        >
          <div className="project-chat-composer-card">
            <ComposerAttachments
              files={files}
              previews={previews}
              disabled={busy || reading}
              onRemove={(index) => { setFiles(files.filter((_, i) => i !== index)); setFileError(null); }}
              onOpenImage={setLightbox}
            />
            <textarea
              ref={textareaRef}
              rows={1}
              aria-label="Task prompt"
              placeholder={busy ? "Starting task…" : `What should this task do in ${project?.name ?? "this project"}?`}
              value={draft}
              disabled={busy || reading}
              autoFocus
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape" && !busy && !lightbox) {
                  event.preventDefault();
                  onCancel();
                  return;
                }
                if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
                event.preventDefault();
                void handleSend();
              }}
              onPaste={pasteImages(files.length, addFiles)}
            />
            <div className="project-chat-composer-bar">
              <div className="project-chat-composer-left">
                <AttachmentPicker input={fileInput} disabled={busy || reading} onAdd={addFiles} />
                {model && (
                  <ChatModelPicker
                    models={models}
                    model={model}
                    effort={effort}
                    disabled={busy}
                    placement="up"
                    onSelect={onSelectModel}
                  />
                )}
              </div>
              <div className="project-chat-actions">
                {onSaveDraft && (
                  <button
                    type="button"
                    className="project-chat-pill-btn project-chat-save-draft-btn"
                    title="Save as draft without starting a worktree or CLI"
                    disabled={!canSend}
                    onClick={() => void handleSend(true)}
                  >
                    Save as draft
                  </button>
                )}
                <button
                  className="project-chat-send-btn"
                  type="submit"
                  aria-label={busy ? "Starting task…" : "Start task"}
                  title="Start task (Enter)"
                  disabled={!canSend}
                >
                  <IconSend />
                </button>
              </div>
            </div>
          </div>
          {fileError && <div className="project-chat-field-error" role="alert">{fileError}</div>}
        </form>
      </div>

      {dragging && <DropOverlay />}
      <ImageLightbox image={lightbox} onClose={() => setLightbox(null)} />
    </div>
  );
}

export type OpenDraftStartResult =
  | { ok: true; fields: { title?: string; prompt: string; model?: string; effort?: string | undefined } }
  | { ok: false; error: string };

export type OpenDraftStartHandle = {
  prepareForStart: () => OpenDraftStartResult | Promise<OpenDraftStartResult>;
};

/**
 * Whether a draft that waits for other tasks starts by itself or waits for the person. Saved the moment it is
 * chosen; the words above it follow what the Bridge answers. Where the project's setting is off nothing starts by
 * itself, so it says that and leads there: the choice is kept for when it is on.
 */
function DraftHoldChoice({ hold, off, disabled, onChoose, onOpenSettings }: {
  hold: boolean; off: boolean; disabled: boolean; onChoose: (hold: boolean) => void; onOpenSettings: () => void;
}) {
  const id = useId();
  return (
    <fieldset className="project-chat-draft-hold" data-testid="draft-hold" disabled={disabled} aria-describedby={off ? `${id}-off` : undefined}>
      <legend className="project-chat-draft-label">When what it waits for has merged</legend>
      <div className="project-chat-draft-hold-options">
        {([[false, DRAFT_HOLD_LABELS.start], [true, DRAFT_HOLD_LABELS.hold]] as const).map(([value, label]) => (
          <label key={label} data-chosen={hold === value ? "true" : undefined}>
            <input type="radio" name={id} checked={hold === value} onChange={() => onChoose(value)} />
            {label}
          </label>
        ))}
      </div>
      {off && (
        <p id={`${id}-off`} className="project-chat-draft-hold-off" data-testid="draft-hold-off">
          Starting by itself is off for this project, so you start this draft either way.{" "}
          <button type="button" className="automation-link" onClick={onOpenSettings}>Open the setting</button>
        </p>
      )}
    </fieldset>
  );
}

export function DraftTaskEditor({
  project,
  task,
  models,
  onUpdated,
  onStarted,
  onDeleted,
  onClose,
  headerActions,
  startRequest,
  startingElsewhere = false,
  onRegisterStartHandle,
}: {
  project: { key: string; name: string };
  task: ChatSessionSummary;
  models: ProjectChatModel[];
  onUpdated: (updated: ChatSessionSummary) => void;
  onStarted: (started: ChatSessionSummary, sentPrompt: string) => void;
  /** Sends the start request. A host that can also start this draft from elsewhere passes its own, so both share one guard. */
  startRequest?: (fields: { title?: string; prompt: string; model?: string; effort?: string | undefined }) => Promise<ChatSessionSummary | null>;
  /** True while the host is starting this draft from outside the editor. */
  startingElsewhere?: boolean;
  /** Registers a handle while open so a sidebar start can await any in-flight save and use current edits. */
  onRegisterStartHandle?: (handle: OpenDraftStartHandle | null) => void;
  onDeleted: () => void;
  onClose?: (() => void) | undefined;
  headerActions?: ReactNode;
}) {
  // Follow the persisted title until the user takes ownership. Never echo a stale
  // preview back to the Bridge on an unrelated autosave or start.
  const [editedTitle, setTitle] = useState<string | null>(null);
  const title = editedTitle ?? task.title;
  const titleEdited = useRef(false);
  // Picker changes are saved immediately. Until a fresh choice, let the Bridge resolve
  // the Quick Task draft's saved pair even if its model has left the catalogue.
  const modelEdited = useRef(false);
  const launchChoice = useCallback((model: string, effort?: string) =>
    task.quickContext && !modelEdited.current ? {} : { ...(model ? { model } : {}), effort },
  [task.quickContext]);
  const [prompt, setPrompt] = useState(task.draftPrompt ?? "");
  const [model, setModel] = useState(task.model);
  const [draftModels, setDraftModels] = useState<ProjectChatModel[]>([]);
  const effectiveModels = models.length ? models : draftModels;
  const [savedEffort, setEffort] = useState(task.effort);
  const selected = effectiveModels.find((entry) => entry.id === model);
  const effort = selected ? chatEffort(selected, savedEffort) : savedEffort;
  const [saving, setSaving] = useState(false);
  const [starting, setStarting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const savedRef = useRef({ title: task.title, prompt: task.draftPrompt ?? "", model: task.model, effort: task.effort });
  useEffect(() => {
    if (!titleEdited.current) savedRef.current.title = task.title;
  }, [task.title]);
  const fieldsRef = useRef({ title: task.title, prompt: task.draftPrompt ?? "", model: task.model, effort: task.effort });
  fieldsRef.current = { title, prompt, model, effort };
  const inFlightSaveRef = useRef<Promise<{ ok: true } | { ok: false; error: string }> | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    };
  }, []);

  // A cold reload can land directly on a draft. Its passive stream has the full catalogue
  // without launching a driver or changing the Project Chat selection.
  useEffect(() => {
    if (models.length) return;
    const session = new ChatSession(project.key, () => true, task.id);
    const unsubscribe = session.subscribe(() => {
      const state = session.getState();
      if (!state.models.length) return;
      setDraftModels(state.models);
      session.close();
    });
    session.connect();
    return () => { unsubscribe(); session.close(); };
  }, [models.length, project.key, task.id]);

  const flushSave = useCallback(async (
    nextTitle: string,
    nextPrompt: string,
    nextModel: string,
    nextEffort?: string,
    removeAttachment?: number,
  ): Promise<{ ok: true } | { ok: false; error: string }> => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const prev = savedRef.current;
    const trimmedTitle = nextTitle.trim() || "Draft task";
    if (removeAttachment === undefined && !inFlightSaveRef.current && trimmedTitle === prev.title && nextPrompt === prev.prompt && nextModel === prev.model && nextEffort === prev.effort) {
      return { ok: true };
    }
    const titlePatch = titleEdited.current ? { title: trimmedTitle } : {};
    setSaving(true);
    setError(null);
    let promise!: Promise<{ ok: true } | { ok: false; error: string }>;
    promise = (async (): Promise<{ ok: true } | { ok: false; error: string }> => {
      try {
        if (inFlightSaveRef.current) await inFlightSaveRef.current;
        const updated = await updateDraftSession(project.key, task.id, {
          ...titlePatch,
          ...(removeAttachment !== undefined ? { removeAttachment } : {}),
          prompt: nextPrompt,
          ...(task.quickContext && nextModel === prev.model && nextEffort === prev.effort
            ? {} : { ...(nextModel ? { model: nextModel } : {}), effort: nextEffort }),
        });
        savedRef.current = { title: updated.title, prompt: updated.draftPrompt ?? "", model: updated.model, effort: updated.effort };
        if (mountedRef.current) {
          setError(null);
          onUpdated(updated);
        }
        return { ok: true };
      } catch (failure) {
        const message = failure instanceof Error ? failure.message : "Couldn’t save the draft.";
        if (mountedRef.current) setError(message);
        return { ok: false, error: message };
      } finally {
        if (inFlightSaveRef.current === promise) {
          inFlightSaveRef.current = null;
          if (mountedRef.current) setSaving(false);
        }
      }
    })();
    inFlightSaveRef.current = promise;
    return promise;
  }, [project.key, task.id, task.quickContext, onUpdated]);

  useEffect(() => {
    if (!onRegisterStartHandle) return;
    const readCurrentFields = (): OpenDraftStartResult => {
      const current = fieldsRef.current;
      const trimmedTitle = current.title.trim() || task.title || "New task";
      return {
        ok: true,
        fields: {
          ...(titleEdited.current ? { title: trimmedTitle } : {}),
          prompt: current.prompt,
          ...launchChoice(current.model, current.effort),
        },
      };
    };
    const handle: OpenDraftStartHandle = {
      prepareForStart: () => {
        if (saveTimerRef.current) {
          clearTimeout(saveTimerRef.current);
          saveTimerRef.current = null;
        }
        const pendingSave = inFlightSaveRef.current;
        if (!pendingSave) return readCurrentFields();
        return pendingSave.then((result) => (result.ok ? readCurrentFields() : result));
      },
    };
    onRegisterStartHandle(handle);
    return () => onRegisterStartHandle(null);
  }, [onRegisterStartHandle, task.title, launchChoice]);

  // Only a draft that can start by itself has anything to be kept from. Said at the first unsaved change and
  // again well before the last word on it lapses, for as long as something is unsaved (a save that fails).
  const startsByItself = Boolean(task.draftStart?.able) && task.draftStart?.state !== "ready";
  const editsReportedAt = useRef(0);
  const reportUnsaved = useCallback(() => {
    if (!startsByItself || Date.now() - editsReportedAt.current < DRAFT_EDIT_MS / 2) return;
    editsReportedAt.current = Date.now();
    void reportDraftEditing(project.key, task.id).catch(() => { editsReportedAt.current = 0; });
  }, [startsByItself, project.key, task.id]);
  useEffect(() => {
    if (!startsByItself) return;
    const timer = setInterval(() => {
      const [now, saved] = [fieldsRef.current, savedRef.current];
      if ((titleEdited.current && (now.title.trim() || "Draft task") !== saved.title) || now.prompt !== saved.prompt) reportUnsaved();
    }, DRAFT_EDIT_MS / 4);
    return () => clearInterval(timer);
  }, [startsByItself, reportUnsaved]);

  const scheduleSave = useCallback((nextTitle: string, nextPrompt: string, nextModel: string) => {
    reportUnsaved();
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      void flushSave(nextTitle, nextPrompt, nextModel, fieldsRef.current.effort);
    }, 450);
  }, [flushSave, reportUnsaved]);

  const [picking, setPicking] = useState(false);
  const words = draftWords(task);
  // Meridian leaves a draft with unsaved changes alone, so only one without them rests while it is started.
  const unsaved = (titleEdited.current && (title.trim() || "Draft task") !== savedRef.current.title) || prompt !== savedRef.current.prompt;
  const meridianStarts = startedByMeridian(task) && !unsaved;
  const busy = starting || deleting || startingElsewhere || picking || meridianStarts;
  const [holdChosen, setHoldChosen] = useState<boolean | null>(null);
  async function chooseHold(hold: boolean) {
    setHoldChosen(hold);
    setError(null);
    try {
      const updated = await updateDraftSession(project.key, task.id, { hold });
      if (mountedRef.current) onUpdated(updated);
    } catch (failure) {
      if (mountedRef.current) setError(failure instanceof Error ? failure.message : "Couldn’t save the draft.");
    } finally {
      if (mountedRef.current) setHoldChosen(null);
    }
  }
  const { confirm, dialog } = useConfirmDialog();

  async function handleStart() {
    if (busy) return;
    const question = draftStartConfirmation(task);
    if (question && !await confirm(question)) return;
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    setStarting(true);
    setError(null);
    try {
      const trimmedTitle = title.trim() || task.title || "New task";
      const fields = { ...(titleEdited.current ? { title: trimmedTitle } : {}), prompt, ...launchChoice(model, effort) };
      const started = await (startRequest ? startRequest(fields) : startDraftSession(project.key, task.id, fields));
      if (!mountedRef.current) return;
      if (!started) {
        setStarting(false);
        return;
      }
      onStarted(started, prompt.trim());
    } catch (failure) {
      if (mountedRef.current) {
        setError(failure instanceof Error ? failure.message : "Couldn’t start the task.");
        setStarting(false);
      }
    }
  }

  async function handleDelete() {
    if (busy) return;
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    setDeleting(true);
    setError(null);
    try {
      await closeChatSession(project.key, task.id);
      if (!mountedRef.current) return;
      onDeleted();
    } catch (failure) {
      if (mountedRef.current) {
        setError(failure instanceof Error ? failure.message : "Couldn’t delete the draft.");
        setDeleting(false);
      }
    }
  }

  return (
    <div className="project-chat-shell">
      <div className="project-chat-header">
        <div className="project-chat-header-title">
          <h2>{title.trim() || "Draft task"}</h2>
          <span className="project-chat-draft-pill">Draft</span>
          <span className="project-chat-draft-project-label">{project.name}</span>
        </div>
        <div className="project-chat-header-actions">
          {headerActions}
          {onClose && (
            <button type="button" className="project-chat-icon-btn" aria-label="Close chat" title="Close" onClick={onClose}>
              <IconClose />
            </button>
          )}
        </div>
      </div>

      <div className="project-chat-transcript" role="region" aria-label="Draft task editor">
        <div className="project-chat-draft-editor">
          <p className="project-chat-draft-intro">
            Saved in <strong>{project.name}</strong>. You can edit the title and prompt before <strong>Start task</strong> creates a branch and working copy.
          </p>
          {error && <div className="project-chat-status project-chat-status-error" role="alert"><span>{error}</span></div>}
          {task.plan && (
            <PlanProgressTrack
              projectKey={project.key}
              sessionId={task.id}
              plan={task.plan}
              runningTurn={false}
              isDraft
            />
          )}
          <label className="project-chat-draft-field">
            <span className="project-chat-draft-label">Title</span>
            <input
              type="text"
              className="project-chat-draft-title-input"
              aria-label="Task title"
              placeholder="Short task title"
              maxLength={120}
              value={title}
              disabled={busy}
              onChange={(event) => {
                const next = event.target.value;
                titleEdited.current = true;
                fieldsRef.current = { title: next, prompt, model, effort };
                setTitle(next);
                scheduleSave(next, prompt, model);
              }}
              onBlur={() => void flushSave(title, prompt, model, effort)}
            />
          </label>
          <label className="project-chat-draft-field project-chat-draft-field-grow">
            <span className="project-chat-draft-label">Prompt</span>
            <textarea
              className="project-chat-draft-prompt-input"
              aria-label="Task prompt"
              placeholder="Describe what this task should do when started…"
              rows={10}
              value={prompt}
              disabled={busy}
              onChange={(event) => {
                const next = event.target.value;
                fieldsRef.current = { title, prompt: next, model, effort };
                setPrompt(next);
                scheduleSave(title, next, model);
              }}
              onBlur={() => void flushSave(title, prompt, model, effort)}
              onKeyDown={(event) => {
                if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && !busy) {
                  event.preventDefault();
                  void handleStart();
                }
              }}
            />
          </label>
          {task.draftFiles?.length ? (
            <div className="project-chat-attachments" role="group" aria-label="Saved attachments">
              {task.draftFiles.map(({ slot, name }) => (
                <span className="project-chat-composer-file" key={slot} title={name}>
                  <IconFile />
                  <span className="project-chat-composer-file-name">{name}</span>
                  <button type="button" className="project-chat-composer-file-remove"
                    aria-label={`Remove ${name}`} disabled={busy || saving}
                    onClick={() => void flushSave(title, prompt, model, effort, slot)}>×</button>
                </span>
              ))}
            </div>
          ) : null}
          {words && (
            <div className="project-chat-draft-banner" data-state={words.state} role="status">
              {words.says === words.text ? words.text : <><strong>{words.text}</strong> {words.says}</>}
              {words.state === "failed" && (
                <span className="project-chat-draft-banner-more">
                  Put that right and press Start task.{" "}
                  <button type="button" className="automation-link" disabled={busy || holdChosen !== null} onClick={() => void chooseHold(true)}>Keep it as a draft</button>
                </span>
              )}
            </div>
          )}
          {draftHasChoice(task) && task.draftStart && (
            <DraftHoldChoice hold={holdChosen ?? task.draftStart.hold} off={draftStartsAreOff(task)} disabled={busy || holdChosen !== null}
              onChoose={(hold) => void chooseHold(hold)} onOpenSettings={() => openProjectAutomation(project.key)} />
          )}
          <div className="project-chat-draft-footer">
            <div className="project-chat-draft-footer-left">
              {model && (
                <ChatModelPicker
                  models={effectiveModels}
                  model={model}
                  effort={effort}
                  disabled={busy}
                  placement="up"
                  onSelect={async (nextModel, nextEffort) => {
                    setPicking(true);
                    const result = await flushSave(title, prompt, nextModel, nextEffort);
                    if (mountedRef.current) setPicking(false);
                    if (result.ok && mountedRef.current) {
                      modelEdited.current = true;
                      fieldsRef.current = { ...fieldsRef.current, model: nextModel, effort: nextEffort };
                      setModel(nextModel);
                      setEffort(nextEffort);
                    }
                  }}
                />
              )}
              <span className="project-chat-draft-save-state" aria-live="polite">
                {saving ? "Saving…" : error ? "Unsaved" : "Saved"}
              </span>
            </div>
            <div className="project-chat-draft-footer-actions">
              <button
                type="button"
                className="project-chat-pill-btn project-chat-draft-delete-btn"
                disabled={busy}
                onClick={() => void handleDelete()}
              >
                {deleting ? "Deleting…" : "Delete draft"}
              </button>
              <button
                type="button"
                className="project-chat-new-btn project-chat-draft-start-btn"
                disabled={busy}
                onClick={() => void handleStart()}
              >
                {starting || startingElsewhere || meridianStarts ? "Starting task…" : "Start task"}
              </button>
            </div>
          </div>
          {dialog}
        </div>
      </div>
    </div>
  );
}

export function ChatComposer({
  projectName,
  activeProvider,
  readOnly,
  draft,
  files,
  previews,
  reading,
  pendingSend,
  connected,
  interrupting,
  canSend,
  idle,
  hasDraft,
  turnId,
  models,
  model,
  effort,
  context,
  clearing,
  lightboxOpen,
  fileError,
  textareaRef,
  fileInputRef,
  onChangeDraft,
  onRemoveFile,
  onAddFiles,
  onOpenImage,
  onSelectModel,
  onSend,
  onCancelTurn,
}: {
  /** The open session's context reading (`ContextRing`). */
  context: ProjectChatContextUsage | null | undefined;
  /** What the ring's detail offers for a full chat: Clear chat in a Project Chat, one line in a task. */
  clearing?: ContextRingClearing | undefined;
  projectName: string;
  activeProvider: string;
  readOnly: boolean;
  draft: string;
  files: File[];
  previews: Map<File, string>;
  reading: boolean;
  pendingSend: boolean;
  connected: boolean;
  interrupting: boolean;
  canSend: boolean;
  idle: boolean;
  hasDraft: boolean;
  turnId: string | null;
  models: readonly ProjectChatModel[];
  model: string;
  effort?: string | undefined;
  lightboxOpen: boolean;
  fileError: string | null;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  fileInputRef: RefObject<HTMLInputElement | null>;
  onChangeDraft: (next: string) => void;
  onRemoveFile: (index: number) => void;
  onAddFiles: (incoming: File[]) => void;
  onOpenImage: (image: ShownImage) => void;
  onSelectModel: (model: string, effort?: string) => void;
  onSend: () => void;
  onCancelTurn: (turnId: string) => void;
}) {
  useComposerHeight(textareaRef, draft);
  return (
    <form className="project-chat-composer" hidden={readOnly} onSubmit={(event) => { event.preventDefault(); onSend(); }}>
      <div className="project-chat-composer-card">
        <ComposerAttachments
          files={files}
          previews={previews}
          disabled={reading}
          onRemove={onRemoveFile}
          onOpenImage={onOpenImage}
        />

        <textarea
          ref={textareaRef}
          rows={1}
          aria-label="Message"
          placeholder={turnId !== null ? "Send a follow-up while working…" : `Ask ${activeProvider} about ${projectName}…`}
          value={draft}
          disabled={reading}
          onChange={(event) => onChangeDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && turnId !== null && connected && !interrupting && !lightboxOpen) {
              event.preventDefault();
              onCancelTurn(turnId);
              return;
            }
            // Enter sends, Shift+Enter is a new line. An IME's confirming Enter is left alone.
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            onSend();
          }}
          onPaste={pasteImages(files.length, onAddFiles)}
        />

        <div className="project-chat-composer-bar">
          <div className="project-chat-composer-left">
            <AttachmentPicker input={fileInputRef} disabled={reading || pendingSend} onAdd={onAddFiles} />
            {model && !readOnly && (
              <ChatModelPicker
                models={models}
                model={model}
                effort={effort}
                disabled={!idle}
                placement="up"
                onSelect={onSelectModel}
              />
            )}
            {model && !readOnly && (
              <ContextRing context={context} model={model} models={models} running={turnId !== null} clearing={clearing} />
            )}
          </div>

          <div className="project-chat-actions">
            {(turnId === null || draft.trim().length > 0) && (
              <button
                className="project-chat-send-btn"
                type="submit"
                aria-label={turnId !== null ? "Send follow-up" : "Send"}
                title={turnId !== null ? "Send follow-up to active turn (Enter)" : "Send message (Enter)"}
                disabled={!canSend || !hasDraft}
              >
                <IconSend />
              </button>
            )}
            {turnId !== null && (
              <button
                type="button"
                className="project-chat-stop-btn"
                disabled={!connected || interrupting}
                aria-busy={interrupting}
                aria-label={interrupting ? "Stopping…" : "Stop"}
                title="Stop this turn (Esc)"
                onClick={() => onCancelTurn(turnId)}
              >
                <IconStop />
                <span>{interrupting ? "Stopping…" : "Stop"}</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {turnId !== null && files.length > 0 && !fileError && (
        <div className="project-chat-hint">Attachments will send once this turn ends.</div>
      )}
      {fileError && <div className="project-chat-field-error" role="alert">{fileError}</div>}
    </form>
  );
}
