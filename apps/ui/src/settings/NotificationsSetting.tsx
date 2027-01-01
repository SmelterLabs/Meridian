import { useEffect, useState, useSyncExternalStore } from "react";
import type { NotificationDevice } from "../../../../shared/contracts/notifications";
import {
  getDeviceNotifications, removeNotificationDevice, sendTestNotification, settleNotifications, subscribeDeviceNotifications,
  turnOffNotifications, turnOnNotifications,
} from "../notifications/deviceNotifications";
import { notificationHost, whyNoNotifications } from "../notifications/support";
import { onPageResume } from "../visibility";

const day = (at: string) => { const date = new Date(at); return Number.isNaN(date.getTime()) ? "" : date.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }); };

/** What the list says beside a device: what went wrong last, or since when it is told. */
function deviceStatus(device: NotificationDevice): string {
  if (device.problem) return `Last one not delivered. ${device.problem}`;
  if (device.lastSentAt) return `Last notification ${day(device.lastSentAt)}`;
  return `Added ${day(device.addedAt)}`;
}

/**
 * Settings, Appearance: notifications for tasks that need the person, on this device and on the others. Where
 * this page cannot receive any it says why, and the other devices can still be removed from here.
 */
export function NotificationsSetting() {
  const { id, devices } = useSyncExternalStore(subscribeDeviceNotifications, getDeviceNotifications, getDeviceNotifications);
  const [busy, setBusy] = useState<"switch" | "test" | string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const [host, setHost] = useState(notificationHost);
  const unavailable = whyNoNotifications(host);
  const on = id !== null;

  useEffect(() => {
    const read = () => {
      setHost(notificationHost());
      settleNotifications().catch((failure: unknown) => setError(failure instanceof Error && failure.message ? failure.message : "The notification settings could not be read."));
    };
    read();
    // The person comes back from the browser's own settings, where the permission is changed.
    return onPageResume(read);
  }, []);

  async function run(what: string, action: () => Promise<void>, done?: string) {
    if (busy) return;
    setBusy(what);
    setError(null);
    setSaid(null);
    try {
      await action();
      if (done) setSaid(done);
    } catch (failure) {
      setError(failure instanceof Error && failure.message ? failure.message : "That did not work. Try again.");
    } finally {
      setHost(notificationHost());
      setBusy(null);
    }
  }

  return (
    <div className="settings-clock" data-testid="settings-notifications">
      <h3 className="settings-sound-heading">Notifications</h3>
      <div className="settings-sound-row">
        <label className="settings-switch-row settings-sound-toggle">
          <span className="settings-switch-label">Notify this device when a task needs you</span>
          <span className="settings-switch">
            <input
              type="checkbox"
              role="switch"
              checked={on}
              disabled={busy !== null || (!on && unavailable !== null)}
              data-testid="settings-notifications-switch"
              onChange={(event) => void (event.currentTarget.checked ? run("switch", turnOnNotifications) : run("switch", turnOffNotifications))}
            />
            <span className="settings-switch-track" aria-hidden="true">
              <span className="settings-switch-thumb" />
            </span>
          </span>
        </label>
        {on && (
          <button type="button" className="settings-theme-choice settings-sound-test" disabled={busy !== null}
            onClick={() => void run("test", sendTestNotification, "Sent. If nothing appears within a minute, look at this device's own notification settings and at its Do Not Disturb or Focus.")}>
            {busy === "test" ? "Sending…" : "Send a test"}
          </button>
        )}
      </div>
      {unavailable
        ? <p className="settings-note" role="note">{unavailable}</p>
        : <p className="settings-note">
            They arrive with Meridian closed too (on a computer, while the browser is running), and not while it is on this
            device's screen. The text is encrypted for the device and carried by the browser maker's push service.
          </p>}
      {devices !== null && devices.length > 0 && (
        <ul className="settings-clock-zones settings-notification-devices" aria-label="Devices that are notified">
          {devices.map((device) => (
            <li key={device.id}>
              <span className="settings-clock-zone">{device.name}{device.id === id ? " (this device)" : ""}</span>
              <span className="settings-clock-time">{deviceStatus(device)}</span>
              <button type="button" className="settings-project-button" disabled={busy !== null}
                aria-label={`Remove ${device.name}`} onClick={() => void run(device.id, () => removeNotificationDevice(device.id))}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      {said && <p className="settings-note" role="status">{said}</p>}
      {error && <p className="settings-project-error" role="alert">{error}</p>}
    </div>
  );
}
