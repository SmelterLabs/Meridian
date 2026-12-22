import { useEffect, useState } from "react";
import { getTransport } from "../transport";

export interface DesktopApp {
  id: string;
  name: string;
}

/** Every app the Runtime knows how to open. Shown whole only to a Runtime too old to say which are installed. */
export const KNOWN_DESKTOP_APPS: readonly DesktopApp[] = [
  { id: "antigravity", name: "Antigravity" },
  { id: "claude", name: "Claude" },
  { id: "codex", name: "Codex" },
  { id: "cursor", name: "Cursor" },
  { id: "grok", name: "Grok" },
];

function isApp(value: unknown): value is DesktopApp {
  const row = value as Partial<DesktopApp> | null;
  return !!row && typeof row.id === "string" && !!row.id && typeof row.name === "string" && !!row.name;
}

/**
 * The desktop apps installed on the computer Meridian runs on, as the Runtime reports them.
 * A Runtime from before it could report them answers 404, and gets the whole row it always had.
 * Any other failure shows no buttons: a button for an app that may not be there is worse than none.
 */
export async function loadInstalledApps(): Promise<DesktopApp[]> {
  try {
    const apps = await getTransport().call<unknown>("list_external_apps");
    return Array.isArray(apps) ? apps.filter(isApp) : [];
  } catch (error) {
    return (error as { status?: number } | null)?.status === 404 ? [...KNOWN_DESKTOP_APPS] : [];
  }
}

function sentence(error: unknown): string {
  const message = error instanceof Error ? error.message.trim() : "";
  return message || "the Runtime did not answer.";
}

/**
 * The row of buttons at the foot of the terminal rail that open a desktop app on the host.
 * One button per installed app and none for the rest; with none installed the row is not drawn.
 * A click that fails says so in the row, in the Runtime's own words.
 */
export function AppButtons() {
  const [apps, setApps] = useState<DesktopApp[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void loadInstalledApps().then((list) => { if (!cancelled) setApps(list); });
    return () => { cancelled = true; };
  }, []);

  if (apps.length === 0) return null;

  const open = (app: DesktopApp) => {
    setError(null);
    getTransport().call("open_external_app", { app: app.id }).catch((failure) => {
      setError(`Could not open ${app.name}: ${sentence(failure)}`);
    });
  };

  return (
    <div className="mc-apps-group" role="group" aria-label="Apps">
      <div className="mc-apps-buttons">
        {apps.map((app) => (
          <button key={app.id} type="button" className="mc-app-button" title={`Open ${app.name}`} onClick={() => open(app)}>
            {app.name}
          </button>
        ))}
      </div>
      {error ? <p className="mc-apps-error" role="alert">{error}</p> : null}
    </div>
  );
}
