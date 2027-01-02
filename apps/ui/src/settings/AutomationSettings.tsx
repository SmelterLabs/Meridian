import { useEffect, useRef, useState } from "react";
import { readGlobalAutomation } from "../../../../shared/automation-settings.js";
import type { AutomationSettings } from "../../../../shared/contracts/automation";
import type { ReviewSettings } from "../../../../shared/contracts/review";
import { AutomationCautions, AutomationControls } from "../automation/AutomationControls";
import { AUTOMATION_SETTING_NAMES, automationValueLabel } from "../automation/automationText";
import { countReadyDrafts } from "../automation/readyDrafts";
import { browserEndpoints, requestBridge } from "../transport/http";
import { getReviewSettings, putReviewSettings } from "../transport/review";

function sentence(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

async function testLimit(init: RequestInit): Promise<number> {
  const response = await requestBridge(`${browserEndpoints().httpBase}/test-capacity`, init);
  const { limit } = await response.json();
  if (!Number.isInteger(limit) || limit < 1 || limit > 64) throw new Error("The Bridge returned an invalid test limit.");
  return limit;
}

export function TestCapacityField() {
  const [saved, setSaved] = useState<number>();
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    testLimit({ method: "GET", signal: controller.signal }).then(limit => {
      setSaved(limit);
      setDraft(String(limit));
    }, reason => {
      if (!controller.signal.aborted) setError(sentence(reason, "Could not read test capacity."));
    });
    return () => controller.abort();
  }, []);

  return (
    <form className="settings-project-preview" onSubmit={event => {
      event.preventDefault();
      setSaving(true);
      setError("");
      testLimit({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ limit: Number(draft) }) })
        .then(limit => {
          setSaved(limit);
          setDraft(String(limit));
        }, reason => setError(sentence(reason, "Could not save test capacity.")))
        .finally(() => setSaving(false));
    }}>
      <label htmlFor="test-capacity">Test capacity</label>
      <p className="settings-note" id="test-capacity-note">Maximum simultaneous test runs across all projects (1–64, default 3). Extra runs wait for a free slot.</p>
      <div className="settings-project-preview-row">
        <input id="test-capacity" type="number" min={1} max={64} required aria-describedby="test-capacity-note"
          disabled={saving || saved === undefined} value={draft} onChange={event => setDraft(event.target.value)} />
        <button type="submit" className="settings-project-button" disabled={saving || saved === undefined || saved === Number(draft)}>
          {saving ? "Saving…" : "Save limit"}
        </button>
      </div>
      {error && <p role="alert" className="settings-project-error">{error}</p>}
    </form>
  );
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
        You decide every piece of work and its order. These settings let Meridian finish a task for you, a step at a time, in the order below, and then start the draft that waited for it.
        Everything is off until you turn it on. It only ever presses the button on the card at the top of a task’s <strong>Details</strong>,
        says so in the task’s conversation, and stops and asks whenever you would be asked to decide. A project
        can use different values (Settings → Projects), and so can a single task (its Details).
      </p>
      <AutomationControls values={values} onChange={change} countReady={() => countReadyDrafts()} />
      <AutomationCautions />
      <p className={status?.tone === "error" ? "settings-project-error" : "settings-note settings-permissions-status"}
        role={status?.tone === "error" ? "alert" : "status"} data-testid="settings-automation-status">
        {saving ? "Saving…" : status?.text ?? "Changes save as you make them."}
      </p>
    </div>
  );
}
