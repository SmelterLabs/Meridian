import { useId, useMemo, useState, useSyncExternalStore } from "react";
import { canonicalTimeZone, clockTime, knownTimeZones, localTimeZone } from "../clockZones";
import { MAX_CLOCK_ZONES, getClockZones, saveClockZones, subscribeClockZones } from "../transport/clockSettings";

/**
 * Settings → Appearance: the extra time zones in the title bar. The computer's own time is always
 * there; each zone added here is shown beside it. A change is saved as it is made, and the title
 * bar reads the same store, so it follows at once.
 */
export function ClockZonesField() {
  const zones = useSyncExternalStore(subscribeClockZones, getClockZones, getClockZones);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputId = useId();
  const listId = useId();
  const noteId = useId();
  const suggestions = useMemo(knownTimeZones, []);
  const local = localTimeZone();
  const now = new Date();
  const full = zones.length >= MAX_CLOCK_ZONES;

  async function save(next: readonly string[]) {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      await saveClockZones(next);
      setDraft("");
    } catch (failure) {
      setError(failure instanceof Error && failure.message ? failure.message : "Could not save the time zones.");
    } finally {
      setSaving(false);
    }
  }

  function add() {
    const zone = canonicalTimeZone(draft);
    if (!zone) {
      setError(`"${draft.trim()}" is not a time zone. Use a name such as UTC or Europe/Paris.`);
      return;
    }
    if (zones.includes(zone)) {
      setError(`${zone} is already shown.`);
      return;
    }
    void save([...zones, zone]);
  }

  return (
    <form className="settings-clock" onSubmit={(event) => {
      event.preventDefault();
      if (draft.trim() && !full) add();
    }}>
      <h3 className="settings-sound-heading">Title bar clock</h3>
      <p className="settings-note" id={noteId}>
        The title bar shows this computer's time ({local}, {clockTime(now)} now). Add up to {MAX_CLOCK_ZONES} other
        time zones to show beside it.
      </p>
      {zones.length > 0 && (
        <ul className="settings-clock-zones" aria-label="Extra time zones">
          {zones.map((zone) => (
            <li key={zone}>
              <span className="settings-clock-zone">{zone}</span>
              <span className="settings-clock-time">{zone === local ? "this computer's zone, not shown twice" : clockTime(now, zone) ?? "not known to this browser"}</span>
              <button type="button" className="settings-project-button" disabled={saving}
                aria-label={`Remove ${zone}`} onClick={() => void save(zones.filter((entry) => entry !== zone))}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="settings-clock-add">
        <label htmlFor={inputId}>Add a time zone</label>
        <input id={inputId} list={listId} value={draft} disabled={saving || full} spellCheck={false} autoComplete="off"
          placeholder={full ? "Remove one to add another" : "UTC or Europe/Paris"} aria-describedby={noteId}
          onChange={(event) => { setDraft(event.currentTarget.value); setError(null); }} />
        <datalist id={listId}>
          {suggestions.map((zone) => <option key={zone} value={zone} />)}
        </datalist>
        <button type="submit" className="settings-project-button" disabled={saving || full || !draft.trim()}>
          {saving ? "Saving…" : "Add"}
        </button>
      </div>
      {error && <p className="settings-project-error" role="alert">{error}</p>}
    </form>
  );
}
