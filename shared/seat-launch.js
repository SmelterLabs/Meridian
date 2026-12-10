// @ts-check
/**
 * The one seat-launch rule, imported by the cockpit (apps/ui) and the Bridge
 * (apps/bridge) alike: which profile, model, effort, account and fast lane a
 * registered seat opens on. Plain JavaScript (ES module) with a hand-written
 * `seat-launch.d.ts` beside it, so the Bridge's tsc (rootDir `src`, emits
 * `dist/`) and Vite both import this one file with no build step. The
 * relative path `../../../shared/seat-launch.js` resolves the same from
 * `apps/bridge/src` and `apps/bridge/dist`.
 *
 * No imports: the data each side owns (which harnesses are openable, the
 * legacy model upgrade, the harness default effort) is passed in as `rules`,
 * and both sides build their rules from the same shared tables
 * (`shared/models.json`, `shared/coding-model-policy.json`).
 */

/** Harnesses whose CLI logs in to a Bridge-managed account. */
export const ACCOUNT_HARNESSES = Object.freeze(["claude", "codex"]);

/** Harnesses that own a paid fast lane. Everything else is always off. */
export const FAST_CAPABLE_HARNESSES = Object.freeze(["claude", "codex"]);

/** The cockpit's folder key: backslashes, no trailing separator, lower case. */
export function normSeatFolder(path) {
  return String(path ?? "").replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
}

function trimmed(value) {
  return typeof value === "string" ? value.trim() : "";
}

function isOpenable(rules, harness) {
  return typeof harness === "string" && rules.isOpenableHarness(harness.trim().toLowerCase());
}

// ── Project profile policy ──────────────────────────────────────────────────

/**
 * A project row is authoritative only when it carries a usable policy field.
 * `[]` is deliberate persisted default/global policy, so it still suppresses
 * legacy row-harness fallback; absent, null, and non-array values are the
 * legacy/no-policy shape. Rows can carry camelCase or Rust's snake_case.
 */
export function hasAuthoritativeProjectPolicy(policy) {
  return Boolean(
    policy &&
      (Array.isArray(policy.profileOrder) ||
        Array.isArray(policy.profile_order) ||
        Array.isArray(policy.profileStandby) ||
        Array.isArray(policy.profile_standby)),
  );
}

function policyList(policy, camel, snake) {
  const camelValue = policy?.[camel];
  const snakeValue = policy?.[snake];
  // Order has one canonical sequence: prefer the camelCase projection when
  // both aliases are present. Standby is monotonic (only adds exclusions), so
  // union both aliases and never let a stale projection remove a hold.
  const values =
    camel === "profileStandby"
      ? [
          ...(Array.isArray(camelValue) ? camelValue : []),
          ...(Array.isArray(snakeValue) ? snakeValue : []),
        ]
      : Array.isArray(camelValue)
        ? camelValue
        : Array.isArray(snakeValue)
          ? snakeValue
          : [];
  return values.filter((item) => typeof item === "string");
}

function profileRank(profile) {
  return typeof profile.rank === "number" && Number.isFinite(profile.rank)
    ? profile.rank
    : Number.POSITIVE_INFINITY;
}

/**
 * The effective project profile walk. A declared project order is a prefix;
 * profiles omitted from it are appended in their global rank order.
 */
export function orderedProfilesForLaunch(profiles, policy) {
  const declared = policyList(policy, "profileOrder", "profile_order");
  const byId = new Map(profiles.map((profile) => [profile.id, profile]));
  const seen = new Set();
  const prefix = [];
  for (const id of declared) {
    const profile = byId.get(id);
    if (!profile || seen.has(id)) continue;
    seen.add(id);
    prefix.push(profile);
  }
  const appended = profiles
    .filter((profile) => !seen.has(profile.id))
    .sort(
      (left, right) =>
        profileRank(left) - profileRank(right) || left.id.localeCompare(right.id),
    );
  return declared.length > 0 ? [...prefix, ...appended] : appended;
}

/** The first profile in the walk that is not on standby (global or project) and is openable. */
export function firstRankedNonStandbyProfile(profiles, policy, rules) {
  const standby = new Set(policyList(policy, "profileStandby", "profile_standby"));
  return orderedProfilesForLaunch(profiles, policy).find(
    (profile) =>
      profile.standby !== true && !standby.has(profile.id) && isOpenable(rules, profile.harness),
  );
}

// ── Seat row → harness / model / profile ────────────────────────────────────

function configuredIdentityMatches(worker, profile) {
  const harness = worker.harness?.trim().toLowerCase();
  const model = worker.model?.trim();
  return (
    (!harness || harness === profile.harness.trim().toLowerCase()) &&
    (!model || model === profile.model.trim())
  );
}

/**
 * The seat row's OWN launchable identity: a concrete openable harness AND a
 * concrete model on the registry row itself (a provider-catalog pick no
 * profile carries). Deliberately no profileId: attributing the row's model to
 * the seed profile is what let a Nemotron seat open as Qwen (86akm8tcg).
 */
function ownRowLaunch(worker, rules) {
  const harness = trimmed(worker.harness);
  const model = trimmed(worker.model);
  if (!isOpenable(rules, harness) || model.length === 0) return null;
  return { harness, model };
}

/** A seed profile on the same harness as the row: a model-only difference is agreement. */
function seedProfileAgreesOnHarness(worker, profile) {
  const harness = trimmed(worker.harness).toLowerCase();
  return harness.length > 0 && harness === profile.harness.trim().toLowerCase();
}

function launchForProfile(profile, rules) {
  const harness = profile.harness.trim();
  if (!isOpenable(rules, harness)) return null;
  const model = profile.model.trim();
  return model ? { harness, model, profileId: profile.id } : { harness, profileId: profile.id };
}

/**
 * A recorded profile wins when it matches the row outright; agreeing on the
 * harness with a different model, the ROW's model wins. Anything else (no such
 * profile, unopenable, another harness, no row model) opens nothing.
 * Standby never blocks Open: opening a tile is viewing, not dispatch.
 */
function launchForRecordedProfile(worker, profile, rules) {
  if (!profile || !isOpenable(rules, profile.harness)) return null;
  if (configuredIdentityMatches(worker, profile)) return launchForProfile(profile, rules);
  return seedProfileAgreesOnHarness(worker, profile) ? ownRowLaunch(worker, rules) : null;
}

/**
 * A legacy harness on an old non-generic seat under a project policy is only
 * a hint: a profile on that harness (the seat's exact model when recorded).
 */
function directEligibleProfile(worker, candidates, rules) {
  const direct = trimmed(worker.harness);
  if (!isOpenable(rules, direct)) return undefined;
  const matches = candidates.filter(
    (profile) => profile.harness.trim().toLowerCase() === direct.toLowerCase(),
  );
  if (matches.length === 0) return undefined;
  const wantedModel = trimmed(worker.model);
  return (wantedModel ? matches.find((profile) => profile.model.trim() === wantedModel) : undefined) ?? matches[0];
}

/**
 * What Open / Reopen / Default fleet launches for a seat: the seat's OWN
 * configured identity, or nothing. Without a usable project policy a recorded
 * openable profile wins, then the row's direct harness/model. With an
 * authoritative policy a recorded profile that matches the row wins; a direct
 * legacy harness is accepted only when a profile on that harness matches the
 * row. Nothing here ever substitutes a different profile.
 */
export function resolveWorkerLaunch(rawWorker, profiles, policy, rules) {
  // 86aknm385: the row resolves through the legacy alias before any matching,
  // so a persisted grok-4.6 row meets its grok-4.7 profile and launches 4.7.
  const normalizedModel =
    typeof rawWorker.model === "string"
      ? rules.normalizeModel(rawWorker.harness, rawWorker.model)
      : rawWorker.model;
  const worker = normalizedModel === rawWorker.model ? rawWorker : { ...rawWorker, model: normalizedModel };
  const lastId =
    typeof worker.lastProfileId === "string" && worker.lastProfileId.length > 0 ? worker.lastProfileId : null;

  if (!hasAuthoritativeProjectPolicy(policy)) {
    if (lastId && profiles.length > 0) {
      return launchForRecordedProfile(worker, profiles.find((item) => item.id === lastId), rules);
    }
    const direct = trimmed(worker.harness);
    if (isOpenable(rules, direct)) {
      const model = trimmed(worker.model);
      return model ? { harness: direct, model } : { harness: direct };
    }
    // An unassigned seat has no identity to open.
    return null;
  }

  const candidates = orderedProfilesForLaunch(profiles, policy).filter((profile) =>
    isOpenable(rules, profile.harness),
  );
  if (lastId) {
    const launch = launchForRecordedProfile(worker, profiles.find((profile) => profile.id === lastId), rules);
    if (launch) return launch;
  } else {
    const direct = directEligibleProfile(worker, candidates, rules);
    if (direct && configuredIdentityMatches(worker, direct)) {
      const launch = launchForProfile(direct, rules);
      if (launch) return launch;
    }
  }
  return null;
}

/** The harness's default profile: the one whose id IS the harness name, else the first. */
export function defaultWorkerProfile(profiles, harness) {
  if (!harness) return null;
  const group = profiles.filter((profile) => profile.harness === harness);
  if (group.length === 0) return null;
  return group.find((profile) => profile.id === harness) ?? group[0];
}

function defaultLaunchForRow(worker, profiles) {
  const profile = defaultWorkerProfile(profiles, trimmed(worker.harness));
  if (!profile) return null;
  return {
    harness: profile.harness,
    ...(profile.model?.trim() ? { model: profile.model } : {}),
    profileId: profile.id,
  };
}

function usableEffort(value) {
  const effort = trimmed(value);
  return effort.length > 0 && effort !== "n/a" ? effort : undefined;
}

/**
 * Harness, model, effort and profile for a registered seat: the row's own
 * identity (resolveWorkerLaunch), else the harness's default profile; effort
 * from the resolved profile unless it is empty or "n/a", else the harness
 * default; profileId from the resolution, else the row's lastProfileId.
 */
export function resolveSeatLaunch(worker, policy, profiles, rules) {
  const resolved = resolveWorkerLaunch(worker, profiles, policy, rules) ?? defaultLaunchForRow(worker, profiles);
  if (!resolved) return null;
  const profileId = resolved.profileId ?? (trimmed(worker.lastProfileId) || undefined);
  const resolvedProfile = profileId ? profiles.find((profile) => profile.id === profileId) : undefined;
  const effort = usableEffort(resolvedProfile?.effort) ?? rules.defaultEffort(resolved.harness);
  return {
    harness: resolved.harness,
    ...(resolved.model !== undefined ? { model: resolved.model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(profileId ? { profileId } : {}),
  };
}

// ── Account ─────────────────────────────────────────────────────────────────

export function harnessHasAccounts(harness) {
  return !!harness && ACCOUNT_HARNESSES.includes(harness);
}

/** Only the accounts whose provider IS the harness ("Claude Work" never for codex). */
export function accountsForHarness(accounts, harness) {
  if (!harnessHasAccounts(harness) || !accounts) return [];
  return accounts.filter((account) => account.provider === harness);
}

/** The house default: `claude_personal` for claude, `codex_personal` for codex. */
export function defaultAccountId(harness) {
  return `${harness}_personal`;
}

/** The provider's policy primary — null until loaded or while routing is switched off. */
export function policyPrimaryFor(accountPolicy, harness) {
  if (!accountPolicy?.enabled) return null;
  const provider = trimmed(harness).toLowerCase();
  if (!provider) return null;
  return accountPolicy.policies.find((row) => row.provider === provider)?.primary ?? null;
}

/**
 * The account a launch uses, in the maintainer's order (2026-09-24): the seat's
 * explicit pick (`storedId`), then the policy primary when the account exists,
 * then the harness default, then the first account. Null for a harness
 * without accounts. Before the account list has loaded, claude/codex still
 * get the remembered id, else the harness default.
 */
export function resolveAccountIdWithSource(accounts, harness, storedId, policyPrimary) {
  if (!harnessHasAccounts(harness)) return { id: null, source: null };
  const options = accountsForHarness(accounts, harness);
  if (options.length === 0) {
    const stored = storedId?.trim();
    if (stored && stored.startsWith(`${harness}_`)) return { id: stored, source: "remembered-unloaded" };
    return { id: defaultAccountId(harness), source: "default-unloaded" };
  }
  if (storedId && options.some((account) => account.id === storedId)) {
    return { id: storedId, source: "seat-choice" };
  }
  if (policyPrimary && options.some((account) => account.id === policyPrimary)) {
    return { id: policyPrimary, source: "account-policy" };
  }
  const fallback = defaultAccountId(harness);
  if (options.some((account) => account.id === fallback)) {
    return { id: fallback, source: "harness-default" };
  }
  return { id: options[0].id, source: "first-account" };
}

// ── Launch prefs (the Bridge's seat-launch-prefs.json) ──────────────────────

export function isFastCapableHarness(harness) {
  return FAST_CAPABLE_HARNESSES.includes(harness);
}

/** The seat's saved account pick, keyed by normSeatFolder. */
export function seatAccountChoice(prefs, folder) {
  const id = prefs?.seats?.[normSeatFolder(folder)]?.accountId;
  return typeof id === "string" && id.trim() ? id.trim() : null;
}

/** The harness's paid fast lane: on only when saved on and the harness has one. */
export function fastLaneFor(prefs, harness) {
  return isFastCapableHarness(harness) && prefs?.fast?.[harness] === true;
}

// ── The whole Open ──────────────────────────────────────────────────────────

/**
 * Everything a seat opens with: harness, model, effort and profile
 * (resolveSeatLaunch), then the account (resolveAccountIdWithSource over the
 * seat's saved pick and the policy primary) and the fast lane (the harness's
 * saved flag). `overrides` replace single fields after resolution, the way
 * Restart's override replaces them: `profileId` re-resolves harness, model and
 * effort from that profile; `model` / `effort` / `accountId` / `fast` are
 * taken as given (fast still only on a fast-capable harness). Null when the
 * seat has no identity to open.
 */
export function resolveSeatOpen(input, rules) {
  const { worker, policy = null, profiles, accounts, accountPolicy = null, prefs = null, overrides = {} } = input;
  let launch = resolveSeatLaunch(worker, policy, profiles, rules);
  const overrideProfileId = trimmed(overrides.profileId);
  if (overrideProfileId) {
    const profile = profiles.find((item) => item.id === overrideProfileId);
    if (!profile || !isOpenable(rules, profile.harness)) return null;
    const effort = usableEffort(profile.effort) ?? rules.defaultEffort(profile.harness.trim());
    launch = {
      harness: profile.harness.trim(),
      ...(profile.model.trim() ? { model: profile.model.trim() } : {}),
      ...(effort !== undefined ? { effort } : {}),
      profileId: profile.id,
    };
  }
  if (!launch) return null;
  const model = trimmed(overrides.model) || launch.model;
  const effort = trimmed(overrides.effort) || launch.effort;
  const folder = trimmed(worker.folder);
  const explicitAccount = trimmed(overrides.accountId);
  const account = explicitAccount
    ? { id: harnessHasAccounts(launch.harness) ? explicitAccount : null, source: harnessHasAccounts(launch.harness) ? "override" : null }
    : resolveAccountIdWithSource(
        accounts,
        launch.harness,
        folder ? seatAccountChoice(prefs, folder) : null,
        policyPrimaryFor(accountPolicy, launch.harness),
      );
  const fast =
    typeof overrides.fast === "boolean"
      ? overrides.fast && isFastCapableHarness(launch.harness)
      : fastLaneFor(prefs, launch.harness);
  return {
    harness: launch.harness,
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(launch.profileId ? { profileId: launch.profileId } : {}),
    accountId: account.id,
    accountSource: account.source,
    fast,
  };
}
