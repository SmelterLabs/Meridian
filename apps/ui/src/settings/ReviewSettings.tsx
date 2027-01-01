import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useConfirmDialog } from "../components/ConfirmDialog";
import { useReorderList } from "../components/useReorderList";
import type { ReviewSettings, TaskReviewBrowserMode } from "../../../../shared/contracts/review";
import { formatProviderModelLabel } from "../mc/modelDisplayName";
import { getModelFleet, MODEL_FLEET_HARNESSES, type ModelDefaultsHarness, type ModelFleetSnapshot } from "../transport/modelFleet";
import { getReviewSettings, putReviewSettings, resolveUiVerifyMode } from "../transport/review";
import { ModelOptions } from "../models/ModelOptions";
import { setSettingsLeaveGuard } from "./settingsStore";

export interface AvailableReviewModel {
  readonly id: string;
  readonly label: string;
  readonly harness: ModelDefaultsHarness;
}

export function flattenFleetModels(snapshot: ModelFleetSnapshot | null): AvailableReviewModel[] {
  if (!snapshot) return [];
  const out: AvailableReviewModel[] = [];
  const seen = new Set<string>();
  for (const harness of MODEL_FLEET_HARNESSES) {
    const entries = snapshot.harnesses[harness]?.models ?? [];
    for (const model of entries) {
      const id = `${harness}:${model.id}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({
        id,
        label: formatProviderModelLabel(id, { preferredLabel: model.label }),
        harness,
      });
    }
  }
  return out;
}

type NormalizedReviewSettings = ReviewSettings & { uiVerifyMode: TaskReviewBrowserMode };

function normalizeReviewSettings(raw: ReviewSettings): NormalizedReviewSettings {
  return {
    ...raw,
    rankedModels: [...raw.rankedModels],
    uiVerifyMode: resolveUiVerifyMode(raw.uiVerifyMode),
  };
}

/** True when everything that saves on change is the same in both. */
function sameChoices(a: NormalizedReviewSettings, b: NormalizedReviewSettings): boolean {
  return a.excludeAuthorProvider === b.excludeAuthorProvider
    && a.verifyUiByDefault === b.verifyUiByDefault
    && a.uiVerifyMode === b.uiVerifyMode
    && a.rankedModels.length === b.rankedModels.length
    && a.rankedModels.every((id, index) => id === b.rankedModels[index]);
}

export interface ReviewSectionProps {
  readonly loadSettings?: (signal?: AbortSignal) => Promise<ReviewSettings>;
  readonly saveSettings?: (settings: ReviewSettings) => Promise<ReviewSettings>;
  readonly loadFleet?: (signal?: AbortSignal) => Promise<ModelFleetSnapshot>;
}

const defaultLoadSettings = (signal?: AbortSignal) => getReviewSettings({ signal });
const defaultSaveSettings = (settings: ReviewSettings) => putReviewSettings(settings);
const defaultLoadFleet = (signal?: AbortSignal) => getModelFleet({ signal });

/** How long the quiet "Saved" stays up. */
const SAVED_NOTICE_MS = 2500;

type SaveStatus =
  | { kind: "idle" }
  | { kind: "saving" }
  | { kind: "saved" }
  | { kind: "error"; text: string };

function GripIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false" fill="currentColor">
      <circle cx="5.5" cy="3.5" r="1.3" /><circle cx="10.5" cy="3.5" r="1.3" />
      <circle cx="5.5" cy="8" r="1.3" /><circle cx="10.5" cy="8" r="1.3" />
      <circle cx="5.5" cy="12.5" r="1.3" /><circle cx="10.5" cy="12.5" r="1.3" />
    </svg>
  );
}

/**
 * Settings → Review. Everything except the instructions saves the moment it changes: the change
 * shows at once, is sent to the Bridge, and is put back with a plain error if the Bridge refuses.
 * The instructions are free text, so they wait for Save in the bar pinned to the bottom of the
 * section, which is also where "Saved" and any error appear. Nothing here needs scrolling to find.
 */
export function ReviewSection({
  loadSettings = defaultLoadSettings,
  saveSettings = defaultSaveSettings,
  loadFleet = defaultLoadFleet,
}: ReviewSectionProps = {}) {
  /** What the Bridge last confirmed. */
  const [confirmed, setConfirmed] = useState<NormalizedReviewSettings | null>(null);
  /** What is on screen: `confirmed` plus changes still on their way to the Bridge. */
  const [view, setView] = useState<NormalizedReviewSettings | null>(null);
  /** The instructions as typed; they reach `view` only on Save. */
  const [instructions, setInstructions] = useState("");
  const [fleet, setFleet] = useState<ModelFleetSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [status, setStatus] = useState<SaveStatus>({ kind: "idle" });
  const [selectedToAdd, setSelectedToAdd] = useState("");
  const controllerRef = useRef<AbortController | null>(null);
  const confirmedRef = useRef<NormalizedReviewSettings | null>(null);
  const wantedRef = useRef<NormalizedReviewSettings | null>(null);
  const instructionsRef = useRef("");
  const savingRef = useRef(false);
  const mountedRef = useRef(true);
  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { confirm, dialog } = useConfirmDialog();

  const editInstructions = (value: string) => {
    instructionsRef.current = value;
    setInstructions(value);
  };

  const load = useCallback(async () => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setLoading(true);
    setLoadError(null);
    try {
      const [settingsRes, fleetRes] = await Promise.all([
        loadSettings(controller.signal),
        loadFleet(controller.signal).catch(() => null),
      ]);
      if (controller.signal.aborted) return;
      const normalized = normalizeReviewSettings(settingsRes);
      confirmedRef.current = normalized;
      wantedRef.current = normalized;
      instructionsRef.current = normalized.instructions;
      setConfirmed(normalized);
      setView(normalized);
      setInstructions(normalized.instructions);
      setFleet(fleetRes);
    } catch (err) {
      if (controller.signal.aborted) return;
      setLoadError(err instanceof Error && err.message ? err.message : "Could not load review settings.");
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [loadFleet, loadSettings]);

  useEffect(() => {
    mountedRef.current = true;
    void load();
    return () => {
      mountedRef.current = false;
      controllerRef.current?.abort();
      if (savedTimer.current !== null) clearTimeout(savedTimer.current);
    };
  }, [load]);

  /**
   * Sends the newest wanted settings, one request at a time. A change made while a save is in
   * flight goes out as soon as that save returns, so quick changes cannot land out of order.
   * A refusal puts the screen back to what the Bridge last confirmed.
   */
  const pump = useCallback(async () => {
    if (savingRef.current) return;
    savingRef.current = true;
    if (savedTimer.current !== null) clearTimeout(savedTimer.current);
    setStatus({ kind: "saving" });
    let failure: string | null = null;
    while (wantedRef.current && wantedRef.current !== confirmedRef.current) {
      const sending = wantedRef.current;
      try {
        const answer = normalizeReviewSettings(await saveSettings(sending));
        confirmedRef.current = answer;
        // The Bridge may tidy the text it stores; anything still holding the text as sent takes the stored text.
        if (instructionsRef.current === sending.instructions) instructionsRef.current = answer.instructions;
        const newer = wantedRef.current;
        if (newer === sending) wantedRef.current = answer;
        else if (newer.instructions === sending.instructions) wantedRef.current = { ...newer, instructions: answer.instructions };
      } catch (err) {
        const reason = err instanceof Error && err.message ? err.message : "The Bridge did not answer.";
        const last = confirmedRef.current;
        const textKept = sending.instructions !== last?.instructions;
        const undone = !last || !sameChoices(sending, last);
        failure = `Could not save: ${reason}${undone ? " Your change was undone." : ""}${textKept ? " Your instructions are still here, unsaved." : ""}`;
        wantedRef.current = last;
        break;
      }
    }
    savingRef.current = false;
    if (!mountedRef.current) return;
    setConfirmed(confirmedRef.current);
    setView(wantedRef.current);
    setInstructions(instructionsRef.current);
    if (failure !== null) {
      setStatus({ kind: "error", text: failure });
      return;
    }
    setStatus({ kind: "saved" });
    savedTimer.current = setTimeout(() => {
      savedTimer.current = null;
      setStatus((current) => (current.kind === "saved" ? { kind: "idle" } : current));
    }, SAVED_NOTICE_MS);
  }, [saveSettings]);

  /** Show a change and send it. The instructions sent are the saved ones unless `next` changes them. */
  const commit = (next: NormalizedReviewSettings) => {
    wantedRef.current = next;
    setView(next);
    void pump();
  };

  const availableModels = useMemo(() => flattenFleetModels(fleet), [fleet]);
  const modelLabelById = useMemo(
    () => new Map(availableModels.map((m) => [m.id, m.label])),
    [availableModels],
  );
  const availableSet = useMemo(
    () => new Set(availableModels.map((m) => m.id)),
    [availableModels],
  );
  const labelOf = useCallback(
    (modelId: string) => modelLabelById.get(modelId) ?? formatProviderModelLabel(modelId),
    [modelLabelById],
  );

  const rankedModels = view?.rankedModels ?? [];
  const unrankedModels = useMemo(() => {
    const ranked = new Set(view?.rankedModels ?? []);
    return availableModels.filter((m) => !ranked.has(m.id));
  }, [availableModels, view]);

  const effectiveAddValue = selectedToAdd && unrankedModels.some((m) => m.id === selectedToAdd)
    ? selectedToAdd
    : (unrankedModels[0]?.id ?? "");

  const reorder = useReorderList({
    keys: rankedModels,
    labelOf,
    onReorder: (nextKeys) => {
      if (view) commit({ ...view, rankedModels: nextKeys });
    },
  });

  const unsaved = Boolean(confirmed && instructions !== confirmed.instructions);
  const saving = status.kind === "saving";

  const discardInstructions = useCallback(() => {
    const savedText = confirmedRef.current?.instructions ?? "";
    instructionsRef.current = savedText;
    setInstructions(savedText);
    setStatus((current) => (current.kind === "error" ? { kind: "idle" } : current));
  }, []);

  // Unsaved instructions: ask before Settings closes or shows another section, and before the page goes.
  useEffect(() => {
    if (!unsaved) return;
    setSettingsLeaveGuard((proceed) => {
      void confirm({
        title: "Leave without saving the review instructions?",
        detail: "Your changes to the custom review instructions have not been saved.",
        confirmLabel: "Discard changes",
        cancelLabel: "Keep editing",
        tone: "danger",
      }).then((leave) => {
        if (!leave) return;
        discardInstructions();
        setSettingsLeaveGuard(null);
        proceed();
      });
      return false;
    });
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      setSettingsLeaveGuard(null);
      window.removeEventListener("beforeunload", onBeforeUnload);
    };
  }, [confirm, discardInstructions, unsaved]);

  if (loading && !view) {
    return (
      <div className="settings-review" data-testid="settings-review">
        <p className="settings-note" role="status">Loading review settings…</p>
      </div>
    );
  }

  if (loadError && !view) {
    return (
      <div className="settings-review" data-testid="settings-review">
        <p className="settings-project-error" role="alert">{loadError}</p>
        <div>
          <button
            type="button"
            className="settings-project-button"
            data-testid="review-settings-retry"
            onClick={() => void load()}
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  if (!view) return null;

  const removeModel = (modelId: string) => {
    commit({ ...view, rankedModels: view.rankedModels.filter((id) => id !== modelId) });
  };

  const addModel = () => {
    if (!effectiveAddValue || view.rankedModels.includes(effectiveAddValue)) return;
    commit({ ...view, rankedModels: [...view.rankedModels, effectiveAddValue] });
    setSelectedToAdd("");
  };

  const saveInstructions = () => {
    if (!unsaved) return;
    commit({ ...view, instructions });
  };

  return (
    <div className="settings-review" data-testid="settings-review">
      <p className="settings-note">Which model reviews a task, and how.</p>

      <section className="settings-review-card" aria-labelledby="review-ladder-heading">
        <div className="settings-review-card-head">
          <h3 id="review-ladder-heading">Reviewer model ladder</h3>
          <span className="settings-review-count">
            {rankedModels.length === 0 ? "Using fleet order" : `${rankedModels.length} ranked`}
          </span>
        </div>
        <p
          className="settings-review-hint"
          id="review-ladder-hint"
          data-testid={rankedModels.length === 0 ? "review-ladder-empty" : "review-ladder-hint"}
        >
          {rankedModels.length === 0
            ? "No ladder set: Meridian picks from your available models in their default order."
            : "Drag to rank. The first available model reviews."}
        </p>

        {rankedModels.length === 0 ? null : (
          <ol
            className={`settings-review-list${reorder.heldKey ? " is-reordering" : ""}`}
            data-testid="review-ladder-list"
            aria-describedby="review-ladder-hint"
          >
            {rankedModels.map((modelId, index) => {
              const label = labelOf(modelId);
              const unavailable = availableModels.length > 0 && !availableSet.has(modelId);
              return (
                <li
                  key={modelId}
                  className="settings-review-row"
                  data-testid={`review-ladder-row-${index}`}
                  data-model-id={modelId}
                  {...reorder.itemProps(modelId)}
                >
                  <button
                    type="button"
                    className="settings-review-handle"
                    data-testid={`review-drag-handle-${index}`}
                    aria-label={`Reorder ${label}, position ${index + 1} of ${rankedModels.length}`}
                    aria-describedby="review-ladder-keys"
                    title="Drag to reorder"
                    {...reorder.handleProps(modelId)}
                  >
                    <GripIcon />
                  </button>
                  {/* While a tile is held, every tile shows the rank a drop would give it. */}
                  <span className="settings-review-rank" aria-hidden="true">
                    {reorder.previewKeys.indexOf(modelId) + 1}
                  </span>
                  <div className="settings-review-model">
                    <span className="settings-review-model-label">{label}</span>
                    {unavailable ? (
                      <span className="settings-review-unavailable">Unavailable</span>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    className="settings-project-button settings-review-remove"
                    data-testid={`review-remove-${index}`}
                    aria-label={`Remove ${label}`}
                    onClick={() => removeModel(modelId)}
                  >
                    Remove
                  </button>
                </li>
              );
            })}
          </ol>
        )}
        <span className="settings-review-sr" id="review-ladder-keys">
          Press Space to pick up, the arrow keys to move, Space to drop, Escape to cancel.
        </span>
        <span className="settings-review-sr" aria-live="assertive" aria-atomic="true" data-testid="review-ladder-announcer">
          {reorder.announcement}
        </span>

        <div className="settings-review-add">
          <select
            className="settings-project-select settings-review-select"
            aria-label="Add reviewer model"
            data-testid="review-add-select"
            value={effectiveAddValue}
            disabled={unrankedModels.length === 0}
            onChange={(event) => setSelectedToAdd(event.currentTarget.value)}
          >
            {unrankedModels.length === 0 ? (
              <option value="">All fleet models added</option>
            ) : (
              <ModelOptions options={unrankedModels} />
            )}
          </select>
          <button
            type="button"
            className="settings-project-button"
            data-testid="review-add-button"
            disabled={!effectiveAddValue}
            onClick={addModel}
          >
            Add model
          </button>
        </div>
      </section>

      <label className="settings-switch-row">
        <span className="settings-switch-label">
          Prefer different provider than author
          <span className="settings-review-switch-hint">
            Skips the provider that wrote the latest commit when another is available.
          </span>
        </span>
        <span className="settings-switch">
          <input
            type="checkbox"
            role="switch"
            data-testid="review-exclude-author-provider"
            aria-label="Prefer different provider than author"
            checked={view.excludeAuthorProvider}
            onChange={(event) => commit({ ...view, excludeAuthorProvider: event.currentTarget.checked })}
          />
          <span className="settings-switch-track" aria-hidden="true">
            <span className="settings-switch-thumb" />
          </span>
        </span>
      </label>

      <label className="settings-switch-row">
        <span className="settings-switch-label">
          Verify live UI on frontend changes
          <span className="settings-review-switch-hint">
            Boots a preview and takes Playwright screenshots when a diff touches UI files.
          </span>
        </span>
        <span className="settings-switch">
          <input
            type="checkbox"
            role="switch"
            data-testid="review-verify-ui"
            aria-label="Verify live UI on frontend changes"
            checked={view.verifyUiByDefault}
            onChange={(event) => commit({ ...view, verifyUiByDefault: event.currentTarget.checked })}
          />
          <span className="settings-switch-track" aria-hidden="true">
            <span className="settings-switch-thumb" />
          </span>
        </span>
      </label>

      <div className="settings-switch-row settings-review-mode-row">
        <span className="settings-switch-label" id="review-ui-mode-label">
          Live UI browser mode
          <span className="settings-review-switch-hint">
            Headless runs in the background; Visible opens a browser window.
          </span>
        </span>
        <div
          className="settings-review-segmented"
          role="group"
          aria-labelledby="review-ui-mode-label"
          data-testid="review-ui-verify-mode"
        >
          {(["headless", "visible"] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              className={`settings-review-segment${view.uiVerifyMode === mode ? " is-selected" : ""}`}
              data-testid={`review-ui-verify-mode-${mode}`}
              aria-pressed={view.uiVerifyMode === mode}
              onClick={() => {
                if (view.uiVerifyMode !== mode) commit({ ...view, uiVerifyMode: mode });
              }}
            >
              {mode === "headless" ? "Headless" : "Visible"}
            </button>
          ))}
        </div>
      </div>

      <div className="settings-review-instructions">
        <label htmlFor="review-custom-instructions" className="settings-switch-label">
          Custom review instructions
          <span className="settings-review-switch-hint">
            These apply globally. Repository rules come from REVIEW.md and .meridian/review-rules.md, as they are on the branch the task goes into. Project instructions can append to or override these defaults.
          </span>
        </label>
        <textarea
          id="review-custom-instructions"
          className="settings-review-textarea"
          data-testid="review-instructions"
          rows={4}
          placeholder="Example: Pay special attention to error handling, accessibility, and Windows path safety."
          value={instructions}
          onChange={(event) => editInstructions(event.currentTarget.value)}
        />
      </div>

      <footer
        className={`settings-review-savebar${unsaved ? " has-unsaved" : ""}`}
        data-testid="review-save-bar"
        data-state={unsaved ? "unsaved" : status.kind}
      >
        <div className="settings-review-status">
          {status.kind === "error" ? (
            <span className="settings-project-error" data-testid="review-save-error" role="alert">
              {status.text}
            </span>
          ) : null}
          <span role="status" data-testid="review-save-status">
            {status.kind === "error" ? null : unsaved ? (
              <span className="settings-review-unsaved" data-testid="review-unsaved-notice">
                {saving ? "Saving…" : "Unsaved changes to the review instructions."}
              </span>
            ) : saving ? (
              <span className="settings-review-quiet">Saving…</span>
            ) : status.kind === "saved" ? (
              <span className="settings-review-saved" data-testid="review-saved-notice">Saved</span>
            ) : (
              <span className="settings-review-quiet">Changes save as you make them.</span>
            )}
          </span>
        </div>
        {unsaved ? (
          <div className="settings-review-savebar-actions">
            <button
              type="button"
              className="settings-project-button"
              data-testid="review-discard"
              disabled={saving}
              onClick={discardInstructions}
            >
              Discard
            </button>
            <button
              type="button"
              className="settings-project-button settings-review-save"
              data-testid="review-save"
              disabled={saving}
              onClick={saveInstructions}
            >
              {saving ? "Saving…" : "Save"}
            </button>
          </div>
        ) : null}
      </footer>
      {dialog}
    </div>
  );
}
