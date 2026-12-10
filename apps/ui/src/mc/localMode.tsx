// Visible LOCAL-mode indicator.
//
// When the cockpit cannot reach or spawn the meridian-runtime daemon it silently
// falls back to LOCAL mode: terminals run inside the cockpit process and die
// with it. The UI is otherwise identical to the healthy app, so degraded mode
// is invisible unless we say so. The mode is decided once at boot and never
// changes mid-run, so ONE read at mount is authoritative — no timers, no events.

import { getTransport } from "../transport";

export const LOCAL_MODE_WARNING =
  "⚠ Terminals are NOT persistent — daemon unreachable (local mode). Restart the terminal daemon to recover.";

type TermhostMode = { active: boolean };

/// Fail-VISIBLE: an unreachable/erroring command is itself a sign something is
/// wrong, so anything other than an explicit `active: true` counts as LOCAL.
export async function resolveLocalMode(
  invokeFn: (cmd: string) => Promise<unknown> = (cmd) => getTransport().call(cmd),
): Promise<boolean> {
  try {
    const mode = (await invokeFn("termhost_mode")) as TermhostMode | null;
    return mode?.active !== true;
  } catch {
    return true;
  }
}

export function LocalModeBanner({ local }: { local: boolean }) {
  if (!local) return null;
  return (
    <div
      className="mc-local-mode-banner"
      data-testid="mc-local-mode-banner"
      role="alert"
    >
      {LOCAL_MODE_WARNING}
    </div>
  );
}
