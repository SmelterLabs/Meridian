import { useCallback, useEffect, useRef, useState } from "react";
import { useModalFocus } from "../components/useModalFocus";

import {
  AccountClientError,
  AccountRevisionConflictError,
  loadAccountServiceTruth,
  saveAccountPolicy,
  type AccountServiceTruth,
  type SavedAccountPolicy,
} from "./accountClient";
import type {
  AccountId,
  AccountPolicyDocument,
  AccountProvider,
  AccountState,
  ProviderPolicy,
  PublicAccount,
} from "./harnessTypes";
import "./account-settings.css";

export interface AccountSettingsServices {
  load(signal: AbortSignal): Promise<AccountServiceTruth>;
  save(input: {
    expectedRevision: number;
    policy: AccountPolicyDocument;
    signal: AbortSignal;
  }): Promise<SavedAccountPolicy>;
}

export interface AccountSettingsProps {
  open: boolean;
  onClose: () => void;
  harness?: AccountProvider;
  services?: AccountSettingsServices;
}

const DEFAULT_SERVICES: AccountSettingsServices = {
  load: (signal) => loadAccountServiceTruth({ signal }),
  save: ({ expectedRevision, policy, signal }) =>
    saveAccountPolicy({ expectedRevision, policy, signal }),
};

const ACCOUNT_ROWS: readonly {
  id: AccountId;
  provider: AccountProvider;
  fallbackLabel: string;
}[] = [
  { id: "codex_personal", provider: "codex", fallbackLabel: "Personal" },
  { id: "codex_work_1", provider: "codex", fallbackLabel: "Work1" },
  { id: "claude_personal", provider: "claude", fallbackLabel: "Personal" },
  { id: "claude_personal_2", provider: "claude", fallbackLabel: "Personal 2" },
  { id: "claude_work", provider: "claude", fallbackLabel: "Work" },
  { id: "claude_work_2", provider: "claude", fallbackLabel: "Work 2" },
];

const STATE_LABELS: Record<AccountState, string> = {
  ready: "Ready",
  exhausted: "Exhausted",
  login_required: "Login required",
  temporary_failure: "Temporarily unavailable",
  unknown: "Unknown",
  disabled: "Unavailable",
};

const LOAD_FAILURE = "Couldn't load Meridian chat accounts. Try again.";
const SAVE_FAILURE = "Couldn't save Meridian chat accounts. Try again.";
const READINESS_FAILURE =
  "Selected accounts are not ready. Sign in and verify each selected account before enabling routing.";
const CONFLICT_FAILURE =
  "Account settings changed on another device. Current service policy loaded; review it and save again.";

/** True when the on-screen choices differ from what the service has saved. */
function hasUnsavedChanges(draft: AccountPolicyDocument, saved: AccountPolicyDocument): boolean {
  return JSON.stringify(draft) !== JSON.stringify(saved);
}

function clonePolicy(policy: AccountPolicyDocument): AccountPolicyDocument {
  return {
    schemaVersion: 1,
    revision: policy.revision,
    enabled: policy.enabled,
    policies: policy.policies.map((entry) => ({
      provider: entry.provider,
      primary: entry.primary,
      fallbackOrder: [...entry.fallbackOrder],
      automaticFallback: entry.automaticFallback,
    })),
  };
}

function updateProviderPolicy(
  document: AccountPolicyDocument,
  provider: AccountProvider,
  update: (policy: ProviderPolicy) => ProviderPolicy,
): AccountPolicyDocument {
  return {
    ...document,
    policies: document.policies.map((policy) =>
      policy.provider === provider ? update(policy) : policy,
    ),
  };
}

function selectedAccountIds(policy: AccountPolicyDocument): Set<AccountId> {
  const selected = new Set<AccountId>();
  for (const provider of policy.policies) {
    selected.add(provider.primary);
    if (provider.automaticFallback) {
      for (const fallback of provider.fallbackOrder) selected.add(fallback);
    }
  }
  return selected;
}

function canSelect(account: PublicAccount | undefined): boolean {
  return !!account && account.identityVerified &&
    (account.state === "ready" || account.state === "unknown");
}

function identityLabel(account: PublicAccount | undefined, selected: boolean): string {
  if (account?.identityVerified) return "Identity verified";
  if (selected) return "Selected · identity unverified";
  return "Identity unknown";
}

function formatTimestamp(value: string): string {
  const timestamp = new Date(value);
  if (Number.isNaN(timestamp.getTime())) return "Unknown time";
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(timestamp);
}

function safeLoadMessage(error: unknown): string {
  return error instanceof AccountClientError ? error.message : LOAD_FAILURE;
}

function safeSaveMessage(error: unknown): string {
  if (error instanceof AccountRevisionConflictError) return CONFLICT_FAILURE;
  if (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    error.status === 409
  ) {
    return READINESS_FAILURE;
  }
  return error instanceof AccountClientError ? error.message : SAVE_FAILURE;
}

function AccountRow({
  descriptor,
  account,
  selected,
  control,
}: {
  descriptor: (typeof ACCOUNT_ROWS)[number];
  account: PublicAccount | undefined;
  selected: boolean;
  control?: React.ReactNode;
}) {
  const available = canSelect(account);
  const state = account?.state ?? "disabled";
  return (
    <div
      className={`account-settings-account-row${available ? "" : " is-unavailable"}`}
      data-testid={`account-row-${descriptor.id}`}
    >
      <div className="account-settings-account-main">
        {control}
        <div>
          <div className="account-settings-account-label">
            {account?.label ?? descriptor.fallbackLabel}
          </div>
          <div className="account-settings-account-identity">
            {identityLabel(account, selected)}
          </div>
        </div>
      </div>
      <div className={`account-settings-state state-${state}`}>
        {STATE_LABELS[state]}
      </div>
      <div className="account-settings-times">
        {account?.checkedAt ? `Checked ${formatTimestamp(account.checkedAt)}` : "Not checked"}
        {account?.resetAt ? <span>{`Resets ${formatTimestamp(account.resetAt)}`}</span> : null}
      </div>
    </div>
  );
}

/**
 * The accounts body, without the dialog shell: the standalone dialog below
 * renders it inside its panel, and the settings window renders it inline in
 * its Accounts section. It loads on mount (never before it is shown).
 */
export function AccountSettingsBody({
  services = DEFAULT_SERVICES,
  onClose,
}: {
  services?: AccountSettingsServices;
  onClose?: () => void;
}) {
  const [truth, setTruth] = useState<AccountServiceTruth | null>(null);
  const [draft, setDraft] = useState<AccountPolicyDocument | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const requestSequence = useRef(0);
  const loadController = useRef<AbortController | null>(null);
  const saveController = useRef<AbortController | null>(null);
  const focusRefreshPending = useRef(false);
  // What the last load showed and what the maintainer has picked since, read by
  // refresh so a background reload cannot wipe an unsaved pick.
  const truthRef = useRef<AccountServiceTruth | null>(null);
  const draftRef = useRef<AccountPolicyDocument | null>(null);
  truthRef.current = truth;
  draftRef.current = draft;

  const refresh = useCallback(async ({
    preserveNotice = false,
    preserveError = false,
  }: {
    preserveNotice?: boolean;
    preserveError?: boolean;
  } = {}) => {
    const sequence = ++requestSequence.current;
    loadController.current?.abort();
    const controller = new AbortController();
    loadController.current = controller;
    setLoading(true);
    if (!preserveError) setError(null);
    if (!preserveNotice) setNotice(null);
    try {
      const nextTruth = await services.load(controller.signal);
      if (controller.signal.aborted || sequence !== requestSequence.current) return;
      // Coming back to the window reloads the service's policy. An unsaved pick
      // survives that reload unless the saved policy itself moved underneath
      // it; the old behaviour silently reset the radio button (the maintainer,
      // 2026-11-20: "it didn't really do anything").
      const previousTruth = truthRef.current;
      const pending = draftRef.current;
      const keepPending =
        !!previousTruth && !!pending &&
        hasUnsavedChanges(pending, previousTruth.policy) &&
        previousTruth.policy.revision === nextTruth.policy.revision;
      setTruth(nextTruth);
      if (!keepPending) setDraft(clonePolicy(nextTruth.policy));
    } catch (caught) {
      if (controller.signal.aborted || sequence !== requestSequence.current) return;
      setError(safeLoadMessage(caught));
    } finally {
      if (!controller.signal.aborted && sequence === requestSequence.current) {
        setLoading(false);
      }
    }
  }, [services]);

  useEffect(() => {
    void refresh();
    return () => {
      requestSequence.current += 1;
      loadController.current?.abort();
      saveController.current?.abort();
      focusRefreshPending.current = false;
    };
  }, [refresh]);

  useEffect(() => {
    const handleFocus = () => {
      if (saveController.current) {
        focusRefreshPending.current = true;
        return;
      }
      void refresh();
    };
    window.addEventListener("focus", handleFocus);
    return () => window.removeEventListener("focus", handleFocus);
  }, [refresh]);

  const handleSave = async () => {
    if (!draft || saving) return;
    saveController.current?.abort();
    const controller = new AbortController();
    saveController.current = controller;
    setSaving(true);
    setError(null);
    setNotice(null);
    let refreshAfterSave = false;
    let preserveSaveError = false;
    try {
      const saved = await services.save({
        expectedRevision: truth?.policy.revision ?? draft.revision,
        policy: clonePolicy(draft),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      setTruth((current) => current ? { ...current, policy: saved.policy } : current);
      setDraft(clonePolicy(saved.policy));
      setNotice("Saved — applies to the next Restart or Open of a tile");
      refreshAfterSave = true;
      // The rail keeps a cached copy of this policy for launches (Restart,
      // Open, Reopen). Its poll is slow; a save must reach that cache now,
      // or the next Restart still runs under the previous primary (the maintainer,
      // 2026-09-24: "I select the other account ... it's staying on the
      // previous login").
      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event("meridian:accounts-changed"));
      }
    } catch (caught) {
      if (controller.signal.aborted) return;
      if (caught instanceof AccountRevisionConflictError) {
        setTruth((current) => current
          ? { ...current, policy: caught.currentPolicy }
          : current);
        setDraft(clonePolicy(caught.currentPolicy));
      }
      setError(safeSaveMessage(caught));
      preserveSaveError = true;
    } finally {
      if (saveController.current === controller) saveController.current = null;
      if (!controller.signal.aborted) {
        setSaving(false);
        if (refreshAfterSave || focusRefreshPending.current) {
          const preserveNotice = refreshAfterSave;
          focusRefreshPending.current = false;
          void refresh({
            preserveNotice,
            preserveError: preserveSaveError,
          });
        }
      }
    }
  };

  const accountById = new Map(truth?.accounts.map((account) => [account.id, account]));
  const selected = draft ? selectedAccountIds(draft) : new Set<AccountId>();
  const codexPolicy = draft?.policies.find((entry) => entry.provider === "codex");
  const claudePolicy = draft?.policies.find((entry) => entry.provider === "claude");
  const codexFallbackId = codexPolicy?.primary === "codex_work_1"
    ? "codex_personal"
    : "codex_work_1";
  const codexFallbackLabel = codexFallbackId === "codex_personal" ? "Personal" : "Work1";
  const unsaved = !!draft && !!truth && hasUnsavedChanges(draft, truth.policy);

  return (
    <>
        {loading && !truth ? (
          <div className="account-settings-loading" role="status">
            Loading Meridian chat accounts…
          </div>
        ) : null}

        {error && !truth ? (
          <div className="account-settings-load-error" role="alert">
            <span>{error}</span>
            <button
              type="button"
              data-testid="account-settings-retry"
              onClick={() => void refresh()}
            >
              Retry
            </button>
          </div>
        ) : null}

        {draft && truth ? (
          <>
            <div className="account-settings-global-warning" role="note">
              <label>
                <input
                  type="checkbox"
                  data-testid="account-settings-enabled"
                  checked={draft.enabled}
                  onChange={(event) => setDraft({
                    ...draft,
                    enabled: event.currentTarget.checked,
                  })}
                />
                Enable Meridian chat account routing
              </label>
              <strong>
                {draft.enabled
                  ? "Routing is on"
                  : "Routing is off. Existing chat account behavior stays unchanged."}
              </strong>
              <span>Global setting · Revision {truth.policy.revision}</span>
            </div>

            <div className="account-settings-provider-grid">
              <fieldset className="account-settings-provider">
                <legend>Codex</legend>
                <p>Choose the primary account. Launches use only the primary — automatic fallback is unavailable.</p>
                <div className="account-settings-account-list">
                  {ACCOUNT_ROWS.filter((entry) => entry.provider === "codex").map((descriptor) => {
                    const account = accountById.get(descriptor.id);
                    const control = (
                      <input
                        type="radio"
                        name="codex-primary"
                        value={descriptor.id}
                        data-testid={descriptor.id === "codex_personal" ? "codex-primary" : "codex-primary-work1"}
                        aria-label={`Codex ${account?.label ?? descriptor.fallbackLabel} primary`}
                        checked={codexPolicy?.primary === descriptor.id}
                        disabled={!canSelect(account)}
                        onChange={() => setDraft(updateProviderPolicy(
                          draft,
                          "codex",
                          (policy) => ({
                            ...policy,
                            primary: descriptor.id,
                            fallbackOrder: [descriptor.id === "codex_personal" ? "codex_work_1" : "codex_personal"],
                          }),
                        ))}
                      />
                    );
                    return (
                      <AccountRow
                        key={descriptor.id}
                        descriptor={descriptor}
                        account={account}
                        selected={selected.has(descriptor.id)}
                        control={control}
                      />
                    );
                  })}
                </div>
                <label className="account-settings-fallback-toggle">
                  <input
                    type="checkbox"
                    data-testid="account-settings-codex-auto"
                    checked={!!codexPolicy?.automaticFallback}
                    disabled
                  />
                  Automatic fallback to {codexFallbackLabel} is unavailable — launches use the
                  primary account.
                </label>
              </fieldset>

              <fieldset className="account-settings-provider">
                <legend>Claude</legend>
                <p>Choose one account manually. Automatic Claude fallback is not offered.</p>
                <div className="account-settings-account-list">
                  {ACCOUNT_ROWS.filter((entry) => entry.provider === "claude").map((descriptor) => {
                    const account = accountById.get(descriptor.id);
                    return (
                      <AccountRow
                        key={descriptor.id}
                        descriptor={descriptor}
                        account={account}
                        selected={selected.has(descriptor.id)}
                        control={(
                          <input
                            type="radio"
                            name="account-settings-claude-primary"
                            value={descriptor.id}
                            aria-label={`Select Claude ${account?.label ?? descriptor.fallbackLabel}`}
                            checked={claudePolicy?.primary === descriptor.id}
                            disabled={!canSelect(account)}
                            onChange={() => setDraft(updateProviderPolicy(
                              draft,
                              "claude",
                              (policy) => ({
                                ...policy,
                                primary: descriptor.id,
                                fallbackOrder: policy.fallbackOrder.filter((id) => id !== descriptor.id),
                              }),
                            ))}
                          />
                        )}
                      />
                    );
                  })}
                </div>
              </fieldset>
            </div>

            <div className="account-settings-feedback" aria-live="polite">
              {saving ? <span role="status">Saving…</span> : null}
              {notice ? <span className="is-success" role="status">{notice}</span> : null}
              {error ? <span className="is-error" role="alert">{error}</span> : null}
              {loading ? <span className="is-refreshing">Refreshing service truth…</span> : null}
            </div>

            <footer className={`account-settings-actions${unsaved ? " has-unsaved" : ""}`}>
              {unsaved ? (
                <span className="account-settings-unsaved" data-testid="account-settings-unsaved" role="status">
                  Not saved yet. Press Save to apply your change.
                </span>
              ) : null}
              {onClose ? <button type="button" onClick={onClose}>{unsaved ? "Close without saving" : "Close"}</button> : null}
              <button
                type="button"
                className="account-settings-save"
                data-testid="account-settings-save"
                disabled={saving || loading}
                onClick={() => void handleSave()}
              >
                {saving ? "Saving…" : "Save for next Restart/Open"}
              </button>
            </footer>
          </>
        ) : null}
    </>
  );
}

/** The standalone dialog the rail opens today: the body above in its own panel. */
export function AccountSettings({
  open,
  onClose,
  harness,
  services = DEFAULT_SERVICES,
}: AccountSettingsProps) {
  const closeButton = useRef<HTMLButtonElement>(null);
  const dialogRef = useModalFocus<HTMLElement>({ active: open, onClose, initialFocus: closeButton });
  if (!open) return null;
  return (
    <div className="account-settings-overlay">
      <section
        ref={dialogRef}
        className="account-settings-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="account-settings-title"
        aria-describedby="account-settings-scope"
        {...(harness ? { "data-initiating-harness": harness } : {})}
      >
        <header className="account-settings-header">
          <div>
            <div className="account-settings-eyebrow">Meridian chat accounts</div>
            <h2 id="account-settings-title">Account settings</h2>
            <p id="account-settings-scope">
              Applies to all Meridian Codex/Claude chat tiles. Changes never relabel or interrupt a current turn.
            </p>
            {harness ? (
              <p className="account-settings-origin">
                Opened from a {harness === "codex" ? "Codex" : "Claude"} tile
              </p>
            ) : null}
          </div>
          <button
            ref={closeButton}
            type="button"
            className="account-settings-close"
            data-testid="account-settings-close"
            aria-label="Close account settings"
            onClick={onClose}
          >
            ×
          </button>
        </header>
        <AccountSettingsBody services={services} onClose={onClose} />
      </section>
    </div>
  );
}
