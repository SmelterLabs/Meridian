import { useEffect, useRef, useState } from "react";
import { readGlobalAutomation } from "../../../../shared/automation-settings.js";
import type { AutomationSettings } from "../../../../shared/contracts/automation";
import type { ReviewSettings } from "../../../../shared/contracts/review";
import { AutomationCautions, AutomationControls } from "../automation/AutomationControls";
import { AUTOMATION_SETTING_NAMES, automationValueLabel } from "../automation/automationText";
import { getReviewSettings, putReviewSettings } from "../transport/review";

function sentence(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/**
 * Settings → Automation: what Meridian may do, unasked, to finish a task a person started. These are the
 * install's values; a project and a task can each say otherwise. Each control saves the moment it changes
 * and the screen then shows what the Bridge saved, so it never claims a setting that is not in force.
 * The values live with the review settings, and a save sends only the automation keys that changed
 * beside the rest of that object as it was last read.
 */
export function AutomationSection() {
  const [settings, setSettings] = useState<ReviewSettings | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [status, setStatus] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const queue = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    const controller = new AbortController();
    getReviewSettings({ signal: controller.signal })
      .then(setSettings)
      .catch((error) => { if (!controller.signal.aborted) setLoadError(sentence(error, "Could not read the settings.")); });
    return () => controller.abort();
  }, []);

  if (loadError) return <p className="settings-project-error" role="alert">The automation settings could not be read. {loadError}</p>;
  if (!settings) return <p className="settings-note" role="status">Loading…</p>;
  const values = readGlobalAutomation(settings.automation) as AutomationSettings;

  function change(key: keyof AutomationSettings, value: string | null) {
    if (!value) return;
    const before = values;
    setSettings((current) => current && { ...current, automation: { ...readGlobalAutomation(current.automation), [key]: value } as AutomationSettings });
    setStatus(null);
    setSaving(true);
    queue.current = queue.current.then(async () => {
      try {
        // The whole object, as the route takes it, read fresh so another section's change is not undone.
        const latest = await getReviewSettings();
        setSettings(await putReviewSettings({ ...latest, automation: { [key]: value } as unknown as AutomationSettings }));
        setStatus({ tone: "ok", text: `Saved. ${AUTOMATION_SETTING_NAMES[key]}: ${automationValueLabel(value).toLowerCase()}.` });
      } catch (error) {
        setSettings(await getReviewSettings().catch(() => null) ?? ((current) => current && { ...current, automation: before }));
        setStatus({ tone: "error", text: `Not saved: ${sentence(error, "the Bridge could not be reached.")}` });
      } finally {
        setSaving(false);
      }
    });
  }

  return (
    <div className="settings-automation" data-testid="settings-automation">
      <p className="settings-note">
        You start every task. These settings let Meridian finish one for you, a step at a time, in the order below.
        Everything is off until you turn it on. It only ever presses the button a task’s <strong>Recommended</strong> line
        names, says so in the task’s conversation, and stops and asks whenever you would be asked to decide. A project
        can use different values (Settings → Projects), and so can a single task (its Details).
      </p>
      <AutomationControls values={values} onChange={change} />
      <AutomationCautions />
      <p className={status?.tone === "error" ? "settings-project-error" : "settings-note settings-permissions-status"}
        role={status?.tone === "error" ? "alert" : "status"} data-testid="settings-automation-status">
        {saving ? "Saving…" : status?.text ?? "Changes save as you make them."}
      </p>
    </div>
  );
}
