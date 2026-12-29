import { useEffect, useId, useState } from "react";
import { AUTOMATION_KEYS } from "../../../../shared/automation-settings.js";
import type {
  AutomationOverrides, AutomationSettings, ResolvedAutomation, TaskAutomationPause, TaskAutomationResponse, TaskAutomationStatus,
} from "../../../../shared/contracts/automation";
import { AutomationControls } from "../automation/AutomationControls";
import { automationLine, automationRecoveryText, readResolvedAutomation, type AutomationNextStep } from "../automation/automationText";
import { setTaskAutomation, setTaskAutomationPaused } from "./chatClient";

export interface TaskAutomationProps {
  readonly project: string;
  readonly session: string;
  /** As the task's row carries them. */
  readonly automation?: unknown;
  readonly automationPaused?: TaskAutomationPause | null | undefined;
  /** What has changed since automation stopped, when its reason no longer describes the task as it is. */
  readonly openPr?: number | undefined;
  readonly checksRerunning?: boolean;
  readonly since?: string | null | undefined;
  readonly automationStatus?: TaskAutomationStatus | undefined;
  /** A merge the person asked for is waiting for the pull request's checks. */
  readonly mergeWhenChecksPass?: { since: string; head?: string | undefined } | null | undefined;
  /** The task's recommended next step, so the line can say when that step is left to the person. */
  readonly next?: AutomationNextStep | null | undefined;
  /** Told after a change the Bridge accepted, so whoever holds the task list can read it again. */
  readonly onChanged?: (() => void) | undefined;
}

/** The task's own choices: every setting whose value came from the task. */
function ownChoices(resolved: ResolvedAutomation): AutomationOverrides {
  const own: Record<string, string> = {};
  for (const key of AUTOMATION_KEYS) {
    if (resolved.sources[key] === "task") own[key] = resolved.values[key];
  }
  return own as AutomationOverrides;
}

/** What "Use default" comes to, for the settings the task does not override: their value is the default. */
function knownDefaults(resolved: ResolvedAutomation): Partial<AutomationSettings> {
  const usual: Record<string, string> = {};
  for (const key of AUTOMATION_KEYS) {
    if (resolved.sources[key] !== "task") usual[key] = resolved.values[key];
  }
  return usual as Partial<AutomationSettings>;
}

/**
 * One line at the top of a task's Details: what is automatic for this task, what automation is doing
 * or waiting for, why it is not going on, or which step it leaves to the person (with what is automatic
 * under it). Beside it, Pause or Resume, and a small menu that changes
 * the settings for this task only. A change is sent when it is made and the line then shows what the
 * Bridge answered; a refused change leaves the line as it was and says why.
 */
export function TaskAutomation({ project, session, automation, automationPaused, automationStatus, mergeWhenChecksPass, next, openPr, checksRerunning, since, onChanged }: TaskAutomationProps) {
  const [answer, setAnswer] = useState<TaskAutomationResponse | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const menuId = useId();

  // What the list says replaces what the last change answered, once the list has caught up with it.
  const incoming = JSON.stringify([automation, automationPaused ?? null]);
  useEffect(() => { setAnswer(null); }, [incoming, project, session]);
  useEffect(() => { setOpen(false); setError(""); }, [project, session]);

  const resolved = readResolvedAutomation(answer ? answer.automation : automation);
  if (!resolved) return null;
  const paused = answer ? answer.automationPaused : automationPaused ?? null;
  const line = automationLine({ automation: resolved, automationPaused: paused, automationStatus, mergeWhenChecksPass, next });
  const anyOn = line.tone !== "off";
  const recovery = automationRecoveryText({ automation: resolved, automationPaused: paused, mergeWhenChecksPass }, openPr);
  const detail = paused?.cause ? recovery : since;

  async function send(call: () => Promise<TaskAutomationResponse>, fallback: string) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      setAnswer(await call());
      onChanged?.();
    } catch (failure) {
      setError(failure instanceof Error && failure.message ? failure.message : fallback);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="task-automation project-chat-details-card" data-testid="task-automation" data-tone={line.tone}>
      <div className="task-automation-head">
        <span className="task-automation-line" data-testid="task-automation-line" role="status" title={line.reason ?? (line.also ? `${line.text}. ${line.also}.` : line.text)}>
          <span className="task-automation-mark" aria-hidden="true" />
          {line.text}
        </span>
        {paused ? (
          <button type="button" className="task-automation-btn" data-primary="true" data-testid="task-automation-resume" disabled={busy}
            onClick={() => void send(() => setTaskAutomationPaused(project, session, false), "Couldn’t resume automation.")}>
            Resume automation
          </button>
        ) : anyOn ? (
          <button type="button" className="task-automation-btn" data-testid="task-automation-pause" disabled={busy}
            onClick={() => void send(() => setTaskAutomationPaused(project, session, true), "Couldn’t pause automation.")}>
            Pause
          </button>
        ) : null}
        <button type="button" className="task-automation-btn" data-testid="task-automation-menu" aria-expanded={open} aria-controls={menuId}
          onClick={() => setOpen(!open)}>
          {open ? "Done" : "Change"}
        </button>
      </div>
      {line.also && <p className="task-automation-detail" data-testid="task-automation-also">{line.also}</p>}
      {line.tone === "waiting" && line.detail && <p className="task-automation-detail">{line.detail}</p>}
      {line.tone === "waiting" && !line.detail && line.reason && <p className="task-automation-detail">Merges once {line.reason === "its checks are still running" ? "its checks have passed" : `${line.reason} is settled`}.</p>}
      {line.tone === "stopped" && detail && (
        <p className="task-automation-detail" data-testid="task-automation-since" role="status">
          {checksRerunning && paused?.cause?.kind === "checks_failed" && "Checks are running again. "}{detail}
        </p>
      )}
      {open && (
        <div className="task-automation-menu" id={menuId} role="group" aria-label="Automation for this task only">
          <AutomationControls compact values={resolved.values} overrides={ownChoices(resolved)} defaults={knownDefaults(resolved)} disabled={busy}
            onChange={(key, value) => void send(() => setTaskAutomation(project, session, { [key]: value }), "Couldn’t change automation for this task.")} />
        </div>
      )}
      {error && <p className="task-automation-error" role="alert">{error}</p>}
    </div>
  );
}
