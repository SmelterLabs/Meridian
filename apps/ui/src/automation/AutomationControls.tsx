import { useId } from "react";
import type { AutomationOverrides, AutomationSettings } from "../../../../shared/contracts/automation";
import {
  AUTOMATION_ACTIONS, AUTOMATION_HOLDS, AUTOMATION_SENTENCES, AUTOMATION_SETTING_NAMES, automationChoices, automationValueLabel,
} from "./automationText";
import "./automation.css";

export interface AutomationControlsProps {
  /** Each setting as it is in force at this level: the saved values for the install, the resolved ones
   *  for a project or a task. */
  readonly values: AutomationSettings;
  /** This level's own choices, for a project or a task. Absent for the install, which has no level
   *  above it and therefore no "Use default". */
  readonly overrides?: AutomationOverrides | undefined;
  /** What "Use default" comes to, where that is known, so the choice can say it. */
  readonly defaults?: Partial<AutomationSettings> | undefined;
  /** `null` goes back to the default. Never called with null at the install's level. */
  readonly onChange: (key: keyof AutomationSettings, value: string | null) => void;
  readonly disabled?: boolean | undefined;
  /** The narrow form for a task's Details pane: the sentences are tooltips. */
  readonly compact?: boolean | undefined;
}

/**
 * The four automation settings, in the order they happen to a task, and the two holds under Merge
 * while Merge is on. One component for Settings, a project's settings and a task's own menu, so the
 * three always offer the same choices in the same words. Native selects: they work from the keyboard,
 * with a screen reader and under a finger without anything of their own.
 */
export function AutomationControls({ values, overrides, defaults, onChange, disabled, compact }: AutomationControlsProps) {
  const id = useId();
  const inherits = overrides !== undefined;
  const mergeOn = values.autoMerge === "on";
  const reviewOff = values.autoReview !== "on";

  const row = (key: keyof AutomationSettings, hold = false) => {
    const own = overrides?.[key];
    const usual = defaults?.[key];
    return (
      <div key={key} className="automation-row" data-setting={key} data-hold={hold ? "true" : undefined}>
        <label className="automation-row-text" htmlFor={`${id}-${key}`} title={compact ? AUTOMATION_SENTENCES[key] : undefined}>
          <span className="automation-row-name">{AUTOMATION_SETTING_NAMES[key]}</span>
          {!compact && <span className="automation-row-sentence">{AUTOMATION_SENTENCES[key]}</span>}
        </label>
        <select
          id={`${id}-${key}`}
          className="automation-select"
          data-testid={`automation-${key}`}
          disabled={disabled}
          value={inherits ? own ?? "" : values[key]}
          onChange={(event) => onChange(key, event.currentTarget.value || null)}
        >
          {inherits && <option value="">{usual ? `Use default · ${automationValueLabel(usual)}` : "Use default"}</option>}
          {automationChoices(key).map((choice) => <option key={choice} value={choice}>{automationValueLabel(choice)}</option>)}
        </select>
      </div>
    );
  };

  return (
    <div className="automation-controls" data-compact={compact ? "true" : undefined}>
      {AUTOMATION_ACTIONS.map((key) => row(key))}
      {mergeOn && reviewOff && (
        <p className="automation-note" role="note" data-testid="automation-merge-needs-review">
          Nothing merges without a review that approved the commit, and <strong>{AUTOMATION_SETTING_NAMES.autoReview}</strong> is
          off. A task will wait until you run a review yourself.{" "}
          <button type="button" className="automation-link" disabled={disabled} data-testid="automation-turn-review-on"
            onClick={() => onChange("autoReview", "on")}>
            Turn {AUTOMATION_SETTING_NAMES.autoReview} on
          </button>
        </p>
      )}
      {mergeOn && (
        <div className="automation-holds" role="group" aria-label="What is kept for you to merge">
          {AUTOMATION_HOLDS.map((key) => row(key, true))}
        </div>
      )}
    </div>
  );
}

/** What everyone turning automation on should know, said once per screen. */
export function AutomationCautions() {
  return (
    <p className="automation-note" data-testid="automation-cautions">
      Automation runs reviews and task replies on your own accounts, and they count against those accounts’ limits.
      Merging to a public repository publishes the change.
    </p>
  );
}
