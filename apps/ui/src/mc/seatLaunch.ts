import { harnessLaunchSpec } from "./launchDefaults";
import { defaultWorkerProfile } from "./accountChoice";
import {
  getCachedSeatRoster,
  resolveWorkerLaunch,
  type WorkerLaunchSpec,
  type ProfileLaunchPolicy,
} from "./seatPresentation";
import type { RailProfile } from "./railLabel";

export type SeatLaunchSpec = {
  harness: string;
  model?: string;
  effort?: string;
  profileId?: string;
};

export type SeatLaunchTarget = {
  id?: string;
  harness?: string | null;
  model?: string | null;
  lastProfileId?: string | null;
  folder?: string | null;
  [extra: string]: unknown;
};

/**
 * Fallback launch identity when the seat row has a harness but no openable profile/row match.
 * Uses the harness's default worker profile.
 */
export function defaultLaunchForRow(
  worker: { harness?: string | null },
  profiles: readonly RailProfile[],
): WorkerLaunchSpec | null {
  const harness = typeof worker.harness === "string" ? worker.harness.trim() : "";
  const profile = defaultWorkerProfile(profiles, harness);
  if (!profile) return null;
  return {
    harness: profile.harness,
    ...(profile.model?.trim() ? { model: profile.model } : {}),
    profileId: profile.id,
  };
}

/**
 * Resolve the launch identity for a registered seat:
 * - harness and model from the registry row (via resolveWorkerLaunch in seatPresentation.ts)
 * - effort from the resolved profile's `effort` when resolved and not "n/a", else harness default effort
 * - profileId from resolved profile or seat's lastProfileId
 */
export function resolveSeatLaunch(
  worker: SeatLaunchTarget,
  policy?: ProfileLaunchPolicy | null,
  profiles: readonly RailProfile[] = getCachedSeatRoster().profiles,
): SeatLaunchSpec | null {
  const resolved =
    resolveWorkerLaunch(worker, profiles, policy) ??
    defaultLaunchForRow(worker, profiles);
  if (!resolved) return null;

  const defaults = harnessLaunchSpec(resolved.harness);
  const profileId =
    resolved.profileId ??
    (typeof worker.lastProfileId === "string" && worker.lastProfileId.trim()
      ? worker.lastProfileId.trim()
      : undefined);

  const resolvedProfile = profileId
    ? profiles.find((p) => p.id === profileId)
    : undefined;

  const profileEffort = (resolvedProfile as { effort?: string | null } | undefined)?.effort;
  const effort =
    typeof profileEffort === "string" &&
    profileEffort.trim().length > 0 &&
    profileEffort.trim() !== "n/a"
      ? profileEffort.trim()
      : defaults.opts.effort;

  return {
    harness: resolved.harness,
    ...(resolved.model !== undefined ? { model: resolved.model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(profileId ? { profileId } : {}),
  };
}
