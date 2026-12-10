import type { SeatDisplay } from "./railLabel";

/**
 * Wording for the rail's "Worker eligibility" panel.
 *
 * Single source for these strings so the row title and the checkbox's
 * accessible name can never drift apart again. Rows are registered worker
 * seats (see `McRail.tsx` / `spawnAll.ts`); the per-harness fleet list these
 * strings were first written for is no longer rendered.
 *
 * The panel renders no visible hint paragraph or state caption any more (the maintainer
 * wanted the rail real estate back), so these strings are the ONLY place that
 * meaning survives — they are load-bearing for screen-reader users.
 *
 * Identity (primary / secondary / details) comes from `seatDisplay` — the same
 * rule the rail row and the Dockview tab use — so a roster row cannot disagree
 * with the tab about who the seat is.
 */

/** Visible name on an eligibility row: the shared primary. */
export function fleetEligibilityPrimary(display: SeatDisplay): string {
  return display.primary;
}

/** Harness + run state under the name; duplicate harness word already suppressed. */
export function fleetEligibilitySecondary(display: SeatDisplay): string {
  return display.secondary;
}

/** Accessible details (exact model id, never an invented friendly name). */
export function fleetEligibilityDetails(display: SeatDisplay): string {
  return display.detailsTitle;
}

/** Tooltip on a worker row / its toggle. */
export function fleetEligibilityTitle(enabled: boolean): string {
  return enabled
    ? "Spawns with ⚡ Fleet and receives dispatched work (slices)"
    : "Not spawned by ⚡ Fleet, and receives no dispatched work";
}

/** Accessible name for a worker's eligibility checkbox. */
export function fleetEligibilityToggleLabel(
  name: string,
  enabled: boolean,
): string {
  return enabled
    ? `${name}: eligible for dispatch`
    : `${name}: standby; not spawned by Fleet`;
}
