import { useCallback, useEffect, useRef, useState } from "react";
import { ProviderIcon } from "../chat/ChatModelPicker";
import { useModalFocus } from "../components/useModalFocus";
import { GitHubSection } from "./GitHubSettings";
import {
  AccountClientError, AccountInUseError, AccountRevisionConflictError, checkAccount, editAccount,
  loadAccountServiceTruth, saveAccountPolicy,
  type AccountEdit, type AccountServiceTruth, type IdentityAction, type SavedAccountPolicy,
} from "./accountClient";
import type {
  AccountId, AccountPolicyDocument, AccountProvider, AccountState, ProviderPolicy,
  PublicAccount, SingleLoginStatus, SingleProvider,
} from "./harnessTypes";
import "./account-settings.css";

export interface AccountSettingsServices {
  load(signal: AbortSignal): Promise<AccountServiceTruth>;
  save(input: {
    expectedRevision: number;
    policy: AccountPolicyDocument;
    signal: AbortSignal;
  }): Promise<SavedAccountPolicy>;
  edit: typeof editAccount;
  check: typeof checkAccount;
}

export interface AccountSettingsProps {
  open: boolean;
  onClose: () => void;
  harness?: AccountProvider;
  services?: AccountSettingsServices;
}

const DEFAULT_SERVICES: AccountSettingsServices = {
  load: (signal) => loadAccountServiceTruth({ signal }),
  save: saveAccountPolicy,
  edit: editAccount,
  check: checkAccount,
};

const STATE_LABELS: Record<AccountState, string> = {
  ready: "Ready", exhausted: "Limit reached", payment_required: "Payment refused", login_required: "Signed out",
  temporary_failure: "Check failed", unknown: "Not verified", disabled: "Unavailable",
};

function available(account: PublicAccount | undefined, now = Date.now()): boolean {
  if (!account?.identityVerified) return false;
  if (account.state === "ready") return true;
  if (account.state !== "exhausted" && account.state !== "payment_required") return false;
  const until = account.heldUntil ? Date.parse(account.heldUntil) : Number.NaN;
  return Number.isFinite(until) && now >= until;
}

function effectiveLaunchAccountId(
  policy: ProviderPolicy,
  accounts: readonly PublicAccount[],
  reported?: AccountId,
  now = Date.now(),
): AccountId {
  const order = policy.automaticFallback ? [policy.primary, ...policy.fallbackOrder] : [policy.primary];
  if (reported && order.includes(reported)) return reported;
  if (!policy.automaticFallback || !policy.fallbackOrder.length) return policy.primary;
  for (const id of order) {
    const account = accounts.find((row) => row.id === id && row.provider === policy.provider);
    if (available(account, now)) return id;
  }
  return policy.primary;
}

function accountStatusText(account: PublicAccount): string {
  if (ready(account)) return "Ready";
  if (account.state === "ready") return "Not verified";
  return STATE_LABELS[account.state];
}

function accountStatusClass(account: PublicAccount): string {
  if (ready(account)) return "login-ok";
  if (account.state === "payment_required") return "login-err";
  if (account.state === "exhausted" || account.state === "login_required") return "login-warn";
  return "";
}

function reasonShort(account: PublicAccount | undefined): string {
  if (!account) return "unavailable";
  if (account.state === "payment_required") return "payment refused";
  if (account.state === "exhausted") {
    return account.resetAt ? `limit reached (resets ${timestamp(account.resetAt)})` : "limit reached";
  }
  if (account.state === "login_required") return "signed out";
  if (account.state === "temporary_failure") return "check failed";
  if (account.state === "disabled") return "unavailable";
  if (!account.identityVerified || account.state === "unknown") return "not verified";
  return "unavailable";
}

const SINGLES = [
  ["opencode", "OpenCode", "opencode auth login"],
  ["grok", "Grok", "grok login"],
  ["antigravity", "Antigravity", "agy login"],
  ["muse", "Muse", "muse login"],
] as const;

function SingleLogins({ rows, loading, refresh }: {
  rows: readonly SingleLoginStatus[];
  loading: boolean;
  refresh: () => void;
}) {
  const [details, setDetails] = useState<SingleProvider | null>(null);
  return (
    <section className="login-section">
      <div className="login-heading">
        <h3>Single-login providers</h3>
        <button type="button" disabled={loading} onClick={refresh}>{loading ? "Checking…" : "Check again"}</button>
      </div>
      <p>Each CLI manages its own login. Meridian checks for saved credentials on this computer.</p>
      <div className="login-list">
        {SINGLES.map(([provider, name, command]) => {
          const row = rows.find((item) => item.provider === provider);
          const configured = row?.authentication === "configured";
          const open = details === provider;
          return (
            <div key={provider} className="login-single">
              <div className="login-single-row">
                <strong><ProviderIcon model={provider} size={18} />{name}</strong>
                <span>{!row ? "Unknown" : row.installed ? "Installed" : "Not installed"}</span>
                <span className={configured ? "login-ok" : ""}>
                  {configured ? "Sign-in saved" : row?.authentication === "missing" ? "Signed out" : "Sign-in unknown"}
                </span>
                <button type="button" aria-expanded={open} onClick={() => setDetails(open ? null : provider)}>
                  {open ? "Hide steps" : row && !row.installed ? "Set up" : configured ? "Sign-in help" : "Sign in"}
                </button>
              </div>
              {open && <p className="login-instructions">
                {row && !row.installed ? `Install ${name} on this computer first. ` : ""}
                Run <code>{command}</code> in a terminal on this computer, finish signing in, then choose <b>Check again</b>.
              </p>}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function ready(account: PublicAccount) {
  return account.identityVerified && account.state === "ready";
}

/** Whether the person may give the account a role. One that is signed in and was refused a request (its
 *  limit, its payment) can still be chosen: their choice is tried once, and the request itself finds out. */
function choosable(account: PublicAccount) {
  return account.identityVerified &&
    (account.state === "ready" || account.state === "exhausted" || account.state === "payment_required");
}

function timestamp(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "unknown" : date.toLocaleString(undefined, {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  });
}

const providerName = (provider: AccountProvider) => provider === "claude" ? "Claude" : "Codex";

/** What a saved change of roles did, in plain words, including whether accounts still switch by themselves. */
function savedMessage(before: ProviderPolicy, after: ProviderPolicy, accounts: readonly PublicAccount[]): string {
  const name = providerName(after.provider);
  const label = (id: AccountId) => accounts.find((row) => row.id === id)?.label ?? id;
  const used = before.automaticFallback ? before.fallbackOrder : [];
  const uses = after.automaticFallback ? after.fallbackOrder : [];
  if (before.primary !== after.primary) {
    const said = `${label(after.primary)} is now primary for ${name}. Every project uses it from the next message.`;
    if (!after.automaticFallback) return `${said} Automatic rollover is still off.`;
    if (uses.includes(before.primary)) return `${said} Automatic rollover is still on, with ${label(before.primary)} as the first fallback.`;
    return `${said} ${label(before.primary)} is not verified, so it was not added as a fallback. ` +
      (uses.length ? "Automatic rollover is still on." : "Automatic rollover is still on, but no fallback is chosen.");
  }
  const added = uses.find((id) => !used.includes(id));
  if (added) return `${label(added)} is now a fallback for ${name}.${before.automaticFallback ? "" : " Automatic rollover is now on."}`;
  const removed = used.find((id) => !uses.includes(id));
  if (removed) {
    return `${label(removed)} is now manual only for ${name}.${after.automaticFallback ? "" : " Automatic rollover is now off, because no fallback is left."}`;
  }
  return `Rollover order for ${name} is now ${[after.primary, ...uses].map(label).join(" → ")}.`;
}

type Editor = {
  action: "add" | "rename" | "remove";
  provider: AccountProvider;
  id?: AccountId;
  label: string;
  blockedBy?: string[];
};

function ProviderLogins({ policy, accounts, launchAccountId, busy, editor, setEditor, edit, save, check }: {
  policy: ProviderPolicy;
  accounts: PublicAccount[];
  launchAccountId?: AccountId;
  busy: boolean;
  editor: Editor | null;
  setEditor: (editor: Editor | null) => void;
  edit: (change: AccountEdit) => void;
  save: (next: ProviderPolicy) => void;
  check: (action: IdentityAction, id: AccountId) => void;
}) {
  const { provider, primary, fallbackOrder, automaticFallback } = policy;
  const name = providerName(provider);
  const fallbacks = automaticFallback ? fallbackOrder : [];
  const order = [primary, ...fallbacks];
  const rank = (id: AccountId) => order.includes(id) ? order.indexOf(id) : order.length;
  const sorted = accounts.filter((row) => row.provider === provider).sort((a, b) => rank(a.id) - rank(b.id));
  const byId = new Map(sorted.map((row) => [row.id, row]));
  const primaryAccount = byId.get(primary);
  const inUseId = effectiveLaunchAccountId(policy, sorted, launchAccountId);
  const inUseAccount = byId.get(inUseId);
  const availableFallbacks = fallbacks.filter((id) => available(byId.get(id)));
  const rolloverLabels = order.map((id) => byId.get(id)?.label ?? id);
  const blocked = busy || !!editor;
  const commitOrder = (next: AccountId[]) =>
    save({ provider, primary, fallbackOrder: next, automaticFallback: next.length > 0 });

  /** Changes which account comes first and nothing else: whether accounts switch by themselves stays as it was. */
  function makePrimary(id: AccountId) {
    const next = fallbackOrder.filter((candidate) => candidate !== id);
    const previous = byId.get(primary);
    if (automaticFallback && previous && choosable(previous)) next.unshift(primary);
    save({ provider, primary: id, fallbackOrder: next, automaticFallback });
  }

  function changeRole(id: AccountId, role: string) {
    if (role === "primary") return makePrimary(id);
    const next = fallbacks.filter((candidate) => candidate !== id);
    if (role === "fallback") next.push(id);
    commitOrder(next);
  }

  function move(index: number, step: number) {
    const next = [...fallbacks];
    const item = next.splice(index, 1)[0];
    if (item) next.splice(index + step, 0, item);
    commitOrder(next);
  }

  function form(id?: AccountId) {
    if (!editor || editor.provider !== provider || editor.id !== id) return null;
    const label = editor.label.trim();
    const remove = editor.action === "remove";
    if (editor.blockedBy) {
      const profiles = editor.blockedBy;
      return (
        <div className="login-editor">
          <span role="alert">
            Can’t remove <b>{label}</b>. First choose another account for {profiles.length === 1 ? "terminal profile" : "terminal profiles"}
            {profiles.length ? <b> {profiles.join(profiles.length === 2 ? " and " : ", ")}</b> : " using it"}.
          </span>
          <button type="button" autoFocus onClick={() => setEditor(null)}>Close</button>
        </div>
      );
    }
    const invalid = !label || /[\\/:=]|\b(?:sk-|bearer\s|basic\s|CODEX_HOME\b|CLAUDE_CONFIG_DIR\b)/i.test(label);
    return (
      <form className="login-editor" onSubmit={(event) => {
        event.preventDefault();
        if (busy || (!remove && invalid)) return;
        if (id) edit(remove ? { action: "remove", id } : { action: "rename", id, label });
        else edit({ action: "add", provider, label });
      }}>
        {remove ? <span>Remove <b>{label}</b> from Meridian? Its files will stay on this computer.</span> :
          <label>Account name
            <input autoFocus required maxLength={64} value={editor.label} disabled={busy}
              placeholder="e.g. Work" onChange={(e) => setEditor({ ...editor, label: e.currentTarget.value })} />
          </label>}
        <button type="submit" className={remove ? "login-danger" : "login-accent"} disabled={busy || (!remove && invalid)}>
          {remove ? "Remove account" : id ? "Save name" : "Add account"}
        </button>
        <button type="button" disabled={busy} onClick={() => setEditor(null)}>Cancel</button>
        {!remove && label && invalid && <span>Use a name without paths or secrets.</span>}
      </form>
    );
  }

  return (
    <section aria-label={name} className="login-list">
      <div className="login-heading login-provider">
        <h4><ProviderIcon model={provider} size={20} />{name}</h4>
        <button type="button" className="login-add" disabled={blocked} aria-label={`Add ${name} account`}
          onClick={() => setEditor({ action: "add", provider, label: "" })}>+ Add account</button>
      </div>
      <div className="login-summary">
        <div className="login-in-use" data-testid={`provider-in-use-${provider}`}>
          {inUseId !== primary && primaryAccount && inUseAccount ? (
            <span className="login-warn">
              <b>{primaryAccount.label}</b>: {reasonShort(primaryAccount)}. Using <b>{inUseAccount.label}</b>.
            </span>
          ) : available(primaryAccount) ? (
            <span className="login-ok">
              In use now: <b>{primaryAccount?.label ?? primary}</b>
            </span>
          ) : (
            <span className={primaryAccount?.state === "payment_required" ? "login-err" : "login-warn"}>
              <b>{primaryAccount?.label ?? primary}</b>: {reasonShort(primaryAccount)}. No available fallback.
            </span>
          )}
        </div>
        <div className="login-rollover" data-testid={`provider-rollover-${provider}`}>
          {fallbacks.length === 0 ? (
            <span className="login-rollover-warn">Automatic rollover: {automaticFallback ? "on, but no fallback is chosen" : "off (no fallback chosen)"}.</span>
          ) : (
            <>
              <span>Rollover order: {rolloverLabels.join(" → ")}</span>
              {availableFallbacks.length === 0 && (
                <span className="login-rollover-warn"> · No fallback currently available.</span>
              )}
            </>
          )}
        </div>
      </div>
      {form()}
      {sorted.map((account) => {
        const { id, label, checkedAt, resetAt } = account;
        const index = fallbacks.indexOf(id);
        const role = id === primary ? "primary" : index >= 0 ? "fallback" : "manual";
        const statusClass = accountStatusClass(account);
        const title = `${name} ${label}`;
        return (
          <div key={id} className="login-entry" data-testid={`account-row-${id}`}>
            <div className="login-row">
              <div className="login-name">
                <b>{label}</b>
                <span className={statusClass} title={checkedAt ? "Checked " + timestamp(checkedAt) : "Not checked"}>
                  {accountStatusText(account)}
                  {resetAt && ` · Resets ${timestamp(resetAt)}`}
                </span>
              </div>
              <div className="login-order">
                {role === "primary" ? <strong className="login-primary">Primary</strong> :
                  <select aria-label={title + " role"} value={role} disabled={blocked || (!choosable(account) && index < 0)}
                    onChange={(event) => changeRole(id, event.currentTarget.value)}>
                    <option value="primary" disabled={!choosable(account)}>Make primary</option>
                    <option value="fallback" disabled={!choosable(account)}>{index >= 0 ? `Fallback ${index + 1}` : "Use as fallback"}</option>
                    <option value="manual">Manual only</option>
                  </select>}
                {index >= 0 && fallbacks.length > 1 && <>
                  <button type="button" disabled={blocked || index === 0} aria-label={`Move ${title} up`}
                    onClick={() => move(index, -1)}>↑</button>
                  <button type="button" disabled={blocked || index === fallbacks.length - 1} aria-label={`Move ${title} down`}
                    onClick={() => move(index, 1)}>↓</button>
                </>}
              </div>
              <div className="login-actions">
                <button type="button" disabled={blocked} onClick={() => check("verify", id)}>Verify</button>
                {/* Signing in again does nothing for a limit or a payment: only an account that is not signed in is offered it. */}
                {!choosable(account) && <button type="button" className="login-accent" disabled={blocked}
                  onClick={() => check("sign-in", id)}>Sign in</button>}
                <button type="button" title="Rename" disabled={blocked} aria-label={`Rename ${title}`}
                  onClick={() => setEditor({ action: "rename", id, provider, label })}>
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l4 4M4 20l5-1L21 7a2 2 0 0 0 0-3l-1-1a2 2 0 0 0-3 0L5 15z"/></svg>
                </button>
                <button type="button" title={id === primary ? "Choose another primary first" : "Remove"}
                  disabled={blocked || id === primary} aria-label={`Remove ${title}`}
                  onClick={() => setEditor({ action: "remove", id, provider, label })}>
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7"/></svg>
                </button>
              </div>
            </div>
            {form(id)}
          </div>
        );
      })}
    </section>
  );
}

export function AccountSettingsBody({ services = DEFAULT_SERVICES }: { services?: AccountSettingsServices }) {
  const [truth, setTruth] = useState<AccountServiceTruth | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const current = useRef<AbortController | null>(null);
  const writing = useRef(false);
  const revision = useRef<number | undefined>(undefined);
  const pendingFocus = useRef(false);

  const refresh = useCallback(async (message = "") => {
    if (writing.current) {
      pendingFocus.current = true;
      return;
    }
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    setBusy("Checking accounts…");
    setError(message);
    setNotice("");
    try {
      const loaded = await services.load(controller.signal);
      if (!controller.signal.aborted) {
        if (revision.current !== loaded.policy.revision) setEditor(null);
        revision.current = loaded.policy.revision;
        setTruth(loaded);
      }
    } catch {
      if (!controller.signal.aborted) setError("Couldn’t load accounts. Check the connection and try again.");
    } finally {
      if (!controller.signal.aborted) setBusy("");
    }
  }, [services]);

  useEffect(() => {
    void refresh();
    const focus = () => void refresh();
    window.addEventListener("focus", focus);
    return () => {
      window.removeEventListener("focus", focus);
      current.current?.abort();
      writing.current = false;
    };
  }, [refresh]);

  async function run(message: string, operation: (signal: AbortSignal) => Promise<[AccountServiceTruth, string]>) {
    if (busy || writing.current) return;
    writing.current = true;
    const controller = new AbortController();
    current.current = controller;
    setBusy(message);
    setError("");
    setNotice("");
    let conflict = "";
    try {
      const [next, success] = await operation(controller.signal);
      if (controller.signal.aborted) return;
      revision.current = next.policy.revision;
      setTruth(next);
      setNotice(success);
      setEditor(null);
      window.dispatchEvent(new Event("meridian:accounts-changed"));
    } catch (err) {
      if (controller.signal.aborted) return;
      if (err instanceof AccountInUseError) {
        setEditor((active) => active && { ...active, blockedBy: err.profileIds });
      } else if (err instanceof AccountRevisionConflictError) {
        conflict = "Accounts changed elsewhere. Review the latest list and try again.";
        setEditor(null);
      } else {
        setError(err instanceof AccountClientError && err.status === 409
          ? "Verify the primary and fallback accounts before changing their order."
          : message.startsWith("Sign in") ? "Sign-in didn’t finish. Check the CLI on this computer and try again."
          : "Couldn’t update the account. Check the connection and try again.");
      }
    } finally {
      if (!controller.signal.aborted) {
        writing.current = false;
        setBusy("");
        if (conflict || pendingFocus.current) {
          pendingFocus.current = false;
          void refresh(conflict);
        }
      }
    }
  }

  function save(change: ProviderPolicy) {
    const previousPolicy = truth?.policy.policies.find((row) => row.provider === change.provider);
    if (!truth || !previousPolicy) return;
    const primaryChanged = previousPolicy.primary !== change.primary;
    const policy = { ...truth.policy, policies: truth.policy.policies.map((row) =>
      row.provider === change.provider ? change : row) };
    void run("Saving order…", async (signal) => {
      const saved = await services.save({ expectedRevision: policy.revision, policy, signal });
      const accounts = primaryChanged ? truth.accounts.map((row) =>
        row.id === change.primary && (row.state === "exhausted" || row.state === "payment_required")
          ? { ...row, state: "ready" as const, resetAt: null, heldUntil: null } : row)
        : truth.accounts;
      const savedRow = saved.policy.policies.find((row) => row.provider === change.provider) ?? change;
      const nextLaunch = {
        ...truth.launchAccounts,
        [change.provider]: effectiveLaunchAccountId(savedRow, accounts),
      };
      return [{ ...truth, policy: saved.policy, accounts, launchAccounts: nextLaunch },
        savedMessage(previousPolicy, savedRow, accounts)];
    });
  }

  function edit(change: AccountEdit) {
    if (!truth) return;
    void run("Saving account…", async (signal) => {
      const { id, policy } = await services.edit(change, truth.policy.revision, { signal });
      const accounts = [...truth.accounts];
      if (change.action === "add") {
        accounts.push({ id, label: change.label, provider: change.provider, state: "login_required",
          checkedAt: null, resetAt: null, identityVerified: false });
        return [{ ...truth, policy, accounts }, "Account added. Sign in to use it."];
      }
      const updated = change.action === "remove" ? accounts.filter((row) => row.id !== id)
        : accounts.map((row) => row.id === id ? { ...row, label: change.label } : row);
      return [{ ...truth, policy, accounts: updated }, change.action === "remove" ? "Account removed." : "Account renamed."];
    });
  }

  function check(action: IdentityAction, id: AccountId) {
    if (!truth) return;
    void run(action === "verify" ? "Verifying…" : "Sign in using the browser on this computer…", async (signal) => {
      const account = await services.check(action, id, { signal });
      const accounts = truth.accounts.map((row) => row.id === id ? account : row);
      const providerPolicy = truth.policy.policies.find((row) => row.provider === account.provider);
      const launchAccounts = providerPolicy
        ? { ...truth.launchAccounts, [account.provider]: effectiveLaunchAccountId(providerPolicy, accounts) }
        : truth.launchAccounts;
      return [{ ...truth, accounts, launchAccounts },
        ready(account) ? "Account verified." : "Couldn’t verify this account. Try signing in."];
    });
  }

  return (
    <div className="account-settings-body">
      <section className="login-section">
        <h3>Multiple logins per provider</h3>
        <p>One primary account per provider is used across every project. For automatic rollover, choose “Use as fallback”. When the account in use cannot serve a request (limit reached, payment refused, or signed out), the work moves to the next available fallback in order by itself and carries on. An account set to “Manual only” is never used automatically.</p>
        {(busy || notice || error) && <div className="login-feedback" role={error ? "alert" : "status"}>
          {busy || error || notice}
          {error && !busy && <button type="button" data-testid="account-settings-retry" onClick={() => void refresh()}>Retry</button>}
        </div>}
        {truth && (["claude", "codex"] as const).map((provider) => {
          const policy = truth.policy.policies.find((row) => row.provider === provider);
          return policy && <ProviderLogins key={provider} policy={policy} accounts={truth.accounts}
            launchAccountId={truth.launchAccounts?.[provider]} busy={!!busy}
            editor={editor} setEditor={setEditor} edit={edit} save={save} check={check} />;
        })}
      </section>
      {truth && <SingleLogins rows={truth.singleLoginProviders ?? []} loading={!!busy} refresh={() => void refresh()} />}
      <section className="login-section">
        <h3>Integrations</h3>
        <GitHubSection />
      </section>
    </div>
  );
}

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
            <h2 id="account-settings-title">Account settings</h2>
            <p id="account-settings-scope">
              Changes apply to new turns and terminal launches.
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
        <AccountSettingsBody services={services} />
      </section>
    </div>
  );
}
