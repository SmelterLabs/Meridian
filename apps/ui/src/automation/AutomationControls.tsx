import { useEffect, useId, useRef, useState } from "react";
import type { AutomationOverrides, AutomationSettings } from "../../../../shared/contracts/automation";
import { AUTOMATION_DEFAULTS, PROJECT_ONLY_AUTOMATION_KEYS } from "../../../../shared/automation-settings.js";
import {
  AUTOMATION_ACTIONS, AUTOMATION_HOLDS, AUTOMATION_SENTENCES, AUTOMATION_SETTING_NAMES, automationChoices, automationValueLabel,
} from "./automationText";
import { readyDraftsText } from "./readyDrafts";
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
  /** Counts the drafts that are ready now, asked when starting drafts is turned on here. */
  readonly countReady?: (() => Promise<number>) | undefined;
  /** A project's own settings: also offers what only a project can allow, a merge without checks. */
  readonly forProject?: boolean | undefined;
}

/** Said once the person has turned starting drafts on here, and gone when it is off again. */
function ReadyDraftsNote({ on, count }: { on: boolean; count: () => Promise<number> }) {
  const was = useRef(on);
  const counting = useRef(count);
  counting.current = count;
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    if (was.current === on) return;
    was.current = on;
    setText(null);
    if (!on) return;
    let current = true;
    counting.current().catch(() => null).then((ready) => { if (current) setText(readyDraftsText(ready)); });
    return () => { current = false; };
  }, [on]);
  return <div role="status">{text && <p className="automation-note automation-ready-drafts" data-testid="automation-ready-drafts">{text}</p>}</div>;
}

/**
 * The four automation settings, in the order they happen to a task, and the two holds under Merge
 * while Merge is on; then the one that starts the next draft, except in a task's own menu, where the task has
 * started already (a draft has a choice of its own). A project also has the one setting only a project can
 * change, whether a merge may go ahead without checks: there is no default to follow, so it is Off or On. It
 * shows with Merge off too, because it also decides for Ship & Merge. One component for Settings, a project's settings and a task's own menu, so the
 * three always offer the same choices in the same words. Native selects: they work from the keyboard,
 * with a screen reader and under a finger without anything of their own.
 */
export function AutomationControls({ values, overrides, defaults, onChange, disabled, compact, countReady, forProject }: AutomationControlsProps) {
  const id = useId();
  const inherits = overrides !== undefined;
  const mergeOn = values.autoMerge === "on";
  const reviewOff = values.autoReview !== "on";
  const startsDrafts = values.autoStartDrafts === "on";
  // The values can also turn on by themselves, when the install's arrive after the project's. Nobody turned
  // anything on then, so only a choice made here asks what stays.
  const [turnedOn, setTurnedOn] = useState(false);
  const change = (key: keyof AutomationSettings, value: string | null) => {
    if (key === "autoStartDrafts") setTurnedOn((was) => value !== "off" && (was || !startsDrafts));
    onChange(key, value);
  };

  const row = (key: keyof AutomationSettings, hold = false) => {
    const own = overrides?.[key];
    const usual = defaults?.[key];
    const projectOnly = PROJECT_ONLY_AUTOMATION_KEYS.includes(key);
    const offersDefault = inherits && !projectOnly;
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
          value={offersDefault ? own ?? "" : values[key]}
          onChange={(event) => change(key, projectOnly && event.currentTarget.value === AUTOMATION_DEFAULTS[key] ? null : event.currentTarget.value || null)}
        >
          {offersDefault && <option value="">{usual ? `Use default · ${automationValueLabel(usual)}` : "Use default"}</option>}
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
      {forProject && row("mergeWithoutChecks")}
      {!compact && row("autoStartDrafts")}
      {!compact && countReady && <ReadyDraftsNote on={turnedOn && startsDrafts} count={countReady} />}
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
