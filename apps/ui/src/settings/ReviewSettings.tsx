import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReviewSettings, TaskReviewBrowserMode } from "../../../../shared/contracts/review";
import { formatProviderModelLabel } from "../mc/modelDisplayName";
import { getModelFleet, MODEL_FLEET_HARNESSES, type ModelDefaultsHarness, type ModelFleetSnapshot } from "../transport/modelFleet";
import { getReviewSettings, putReviewSettings, resolveUiVerifyMode } from "../transport/review";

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

function sameSettings(a: NormalizedReviewSettings, b: NormalizedReviewSettings): boolean {
  if (a.excludeAuthorProvider !== b.excludeAuthorProvider) return false;
  if (a.verifyUiByDefault !== b.verifyUiByDefault) return false;
  if (a.uiVerifyMode !== b.uiVerifyMode) return false;
  if (a.instructions !== b.instructions) return false;
  if (a.rankedModels.length !== b.rankedModels.length) return false;
  return a.rankedModels.every((id, idx) => id === b.rankedModels[idx]);
}

export interface ReviewSectionProps {
  readonly loadSettings?: (signal?: AbortSignal) => Promise<ReviewSettings>;
  readonly saveSettings?: (settings: ReviewSettings) => Promise<ReviewSettings>;
  readonly loadFleet?: (signal?: AbortSignal) => Promise<ModelFleetSnapshot>;
}

const defaultLoadSettings = (signal?: AbortSignal) => getReviewSettings({ signal });
const defaultSaveSettings = (settings: ReviewSettings) => putReviewSettings(settings);
const defaultLoadFleet = (signal?: AbortSignal) => getModelFleet({ signal });

export function ReviewSection({
  loadSettings = defaultLoadSettings,
  saveSettings = defaultSaveSettings,
  loadFleet = defaultLoadFleet,
}: ReviewSectionProps = {}) {
  const [saved, setSaved] = useState<NormalizedReviewSettings | null>(null);
  const [draft, setDraft] = useState<NormalizedReviewSettings | null>(null);
  const [fleet, setFleet] = useState<ModelFleetSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [selectedToAdd, setSelectedToAdd] = useState("");
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const controllerRef = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const [settingsRes, fleetRes] = await Promise.all([
        loadSettings(controller.signal),
        loadFleet(controller.signal).catch(() => null),
      ]);
      if (controller.signal.aborted) return;
      const normalized = normalizeReviewSettings(settingsRes);
      setSaved(normalized);
      setDraft({ ...normalized, rankedModels: [...normalized.rankedModels] });
      setFleet(fleetRes);
    } catch (err) {
      if (controller.signal.aborted) return;
      setError(err instanceof Error && err.message ? err.message : "Could not load review settings.");
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [loadFleet, loadSettings]);

  useEffect(() => {
    void load();
    return () => controllerRef.current?.abort();
  }, [load]);

  const availableModels = useMemo(() => flattenFleetModels(fleet), [fleet]);
  const modelLabelById = useMemo(
    () => new Map(availableModels.map((m) => [m.id, m.label])),
    [availableModels],
  );
  const availableSet = useMemo(
    () => new Set(availableModels.map((m) => m.id)),
    [availableModels],
  );

  const unrankedModels = useMemo(() => {
    if (!draft) return availableModels;
    const ranked = new Set(draft.rankedModels);
    return availableModels.filter((m) => !ranked.has(m.id));
  }, [availableModels, draft]);

  const effectiveAddValue = selectedToAdd && unrankedModels.some((m) => m.id === selectedToAdd)
    ? selectedToAdd
    : (unrankedModels[0]?.id ?? "");

  const dirty = Boolean(saved && draft && !sameSettings(saved, draft));

  const moveModel = (from: number, to: number) => {
    if (!draft || from === to || from < 0 || to < 0 || from >= draft.rankedModels.length || to >= draft.rankedModels.length) {
      return;
    }
    const next = [...draft.rankedModels];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved!);
    setNotice(null);
    setDraft({ ...draft, rankedModels: next });
  };

  const removeModel = (index: number) => {
    if (!draft) return;
    setNotice(null);
    setDraft({
      ...draft,
      rankedModels: draft.rankedModels.filter((_, idx) => idx !== index),
    });
  };

  const addModel = () => {
    if (!draft || !effectiveAddValue) return;
    if (draft.rankedModels.includes(effectiveAddValue)) return;
    setNotice(null);
    setDraft({
      ...draft,
      rankedModels: [...draft.rankedModels, effectiveAddValue],
    });
    setSelectedToAdd("");
  };

  const handleSave = async () => {
    if (!draft || saving) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const next = await saveSettings(draft);
      const normalized = normalizeReviewSettings(next);
      setSaved(normalized);
      setDraft({ ...normalized, rankedModels: [...normalized.rankedModels] });
      setNotice("Saved review settings.");
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : "Could not save review settings.");
    } finally {
      setSaving(false);
    }
  };

  const handleDiscard = () => {
    if (!saved) return;
    setDraft({ ...saved, rankedModels: [...saved.rankedModels] });
    setError(null);
    setNotice(null);
  };

  if (loading && !draft) {
    return (
      <div className="settings-review" data-testid="settings-review">
        <p className="settings-note" role="status">Loading review settings…</p>
      </div>
    );
  }

  if (error && !draft) {
    return (
      <div className="settings-review" data-testid="settings-review">
        <p className="settings-project-error" role="alert">{error}</p>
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

  if (!draft) return null;

  return (
    <div className="settings-review" data-testid="settings-review">
      <p className="settings-note">
        Configure how Meridian picks an automated PR reviewer model for task branches. Models are tried from top to bottom.
      </p>

      <section className="settings-review-card" aria-labelledby="review-ladder-heading">
        <div className="settings-review-card-head">
          <h3 id="review-ladder-heading">Reviewer model ladder</h3>
          <span className="settings-review-count">
            {draft.rankedModels.length === 0 ? "Using fleet order" : `${draft.rankedModels.length} ranked`}
          </span>
        </div>

        {draft.rankedModels.length === 0 ? (
          <p className="settings-review-empty" data-testid="review-ladder-empty">
            No custom ladder set. Meridian will pick from your available fleet models in default order.
          </p>
        ) : (
          <ol className="settings-review-list" data-testid="review-ladder-list">
            {draft.rankedModels.map((modelId, index) => {
              const label = modelLabelById.get(modelId) ?? formatProviderModelLabel(modelId);
              const unavailable = availableModels.length > 0 && !availableSet.has(modelId);
              return (
                <li
                  key={modelId}
                  className={`settings-review-row${dropIndex === index ? " is-drop-target" : ""}`}
                  data-testid={`review-ladder-row-${index}`}
                  data-model-id={modelId}
                  draggable
                  onDragStart={() => setDragIndex(index)}
                  onDragOver={(event) => {
                    event.preventDefault();
                    if (dropIndex !== index) setDropIndex(index);
                  }}
                  onDragLeave={() => {
                    if (dropIndex === index) setDropIndex(null);
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    if (dragIndex !== null && dragIndex !== index) {
                      moveModel(dragIndex, index);
                    }
                    setDragIndex(null);
                    setDropIndex(null);
                  }}
                  onDragEnd={() => {
                    setDragIndex(null);
                    setDropIndex(null);
                  }}
                >
                  <span className="settings-review-rank" aria-hidden="true">{index + 1}</span>
                  <div className="settings-review-model">
                    <span className="settings-review-model-label">{label}</span>
                    {unavailable ? (
                      <span className="settings-review-unavailable">Unavailable</span>
                    ) : null}
                  </div>
                  <div className="settings-review-row-actions">
                    <button
                      type="button"
                      className="settings-project-button"
                      data-testid={`review-move-up-${index}`}
                      aria-label={`Move ${label} up`}
                      disabled={index === 0}
                      onClick={() => moveModel(index, index - 1)}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      className="settings-project-button"
                      data-testid={`review-move-down-${index}`}
                      aria-label={`Move ${label} down`}
                      disabled={index === draft.rankedModels.length - 1}
                      onClick={() => moveModel(index, index + 1)}
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      className="settings-project-button"
                      data-testid={`review-remove-${index}`}
                      aria-label={`Remove ${label}`}
                      onClick={() => removeModel(index)}
                    >
                      Remove
                    </button>
                  </div>
                </li>
              );
            })}
          </ol>
        )}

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
              unrankedModels.map((model) => (
                <option key={model.id} value={model.id}>{model.label}</option>
              ))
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
            Avoid reviewing with the same provider that authored the latest commit when another provider is available.
          </span>
        </span>
        <span className="settings-switch">
          <input
            type="checkbox"
            role="switch"
            data-testid="review-exclude-author-provider"
            aria-label="Prefer different provider than author"
            checked={draft.excludeAuthorProvider}
            onChange={(event) => {
              setNotice(null);
              setDraft({ ...draft, excludeAuthorProvider: event.currentTarget.checked });
            }}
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
            When a diff touches UI files, boot an isolated preview and run Playwright checks + screenshots.
          </span>
        </span>
        <span className="settings-switch">
          <input
            type="checkbox"
            role="switch"
            data-testid="review-verify-ui"
            aria-label="Verify live UI on frontend changes"
            checked={draft.verifyUiByDefault}
            onChange={(event) => {
              setNotice(null);
              setDraft({ ...draft, verifyUiByDefault: event.currentTarget.checked });
            }}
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
            Choose whether Playwright runs silently in the background (Headless) or opens a visible browser window on screen (Visible).
          </span>
        </span>
        <div
          className="settings-review-segmented"
          role="group"
          aria-labelledby="review-ui-mode-label"
          data-testid="review-ui-verify-mode"
        >
          <button
            type="button"
            className={`settings-review-segment${draft.uiVerifyMode === "headless" ? " is-selected" : ""}`}
            data-testid="review-ui-verify-mode-headless"
            aria-pressed={draft.uiVerifyMode === "headless"}
            onClick={() => {
              setNotice(null);
              setDraft({ ...draft, uiVerifyMode: "headless" });
            }}
          >
            Headless
          </button>
          <button
            type="button"
            className={`settings-review-segment${draft.uiVerifyMode === "visible" ? " is-selected" : ""}`}
            data-testid="review-ui-verify-mode-visible"
            aria-pressed={draft.uiVerifyMode === "visible"}
            onClick={() => {
              setNotice(null);
              setDraft({ ...draft, uiVerifyMode: "visible" });
            }}
          >
            Visible
          </button>
        </div>
      </div>

      <div className="settings-review-instructions">
        <label htmlFor="review-custom-instructions" className="settings-switch-label">
          Custom review instructions
          <span className="settings-review-switch-hint">
            Optional project-agnostic rules appended to every automated review prompt.
          </span>
        </label>
        <textarea
          id="review-custom-instructions"
          className="settings-review-textarea"
          data-testid="review-instructions"
          rows={4}
          placeholder="Example: Pay special attention to error handling, accessibility, and Windows path safety."
          value={draft.instructions}
          onChange={(event) => {
            setNotice(null);
            setDraft({ ...draft, instructions: event.currentTarget.value });
          }}
        />
      </div>

      <footer className="settings-review-footer">
        <div className="settings-review-status">
          {dirty ? (
            <span className="settings-review-unsaved" data-testid="review-unsaved-notice" role="status">
              Not saved yet. Press Save to apply your change.
            </span>
          ) : error ? (
            <span className="settings-project-error" role="alert">{error}</span>
          ) : notice ? (
            <span className="settings-review-saved" role="status">{notice}</span>
          ) : null}
        </div>
        <div className="settings-review-footer-actions">
          {dirty ? (
            <button
              type="button"
              className="settings-project-button"
              data-testid="review-discard"
              disabled={saving}
              onClick={handleDiscard}
            >
              Discard
            </button>
          ) : null}
          <button
            type="button"
            className="settings-project-button settings-review-save"
            data-testid="review-save"
            disabled={!dirty || saving}
            onClick={() => void handleSave()}
          >
            {saving ? "Saving…" : "Save"}
          </button>
        </div>
      </footer>
    </div>
  );
}
