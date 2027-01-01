import { useCallback, useEffect, useState, useSyncExternalStore, type FormEvent } from "react";
import { checkSession, isSignedOut, signInWithCode, subscribeSignedOut } from "./transport/http";
import { onPageResume } from "./visibility";
import "./components/ConfirmDialog.css";
import "./signIn.css";

/** What a browser that is not signed in sees: a box for the one-time code, and where to find it. */
export function SignIn({ onSignedIn }: { onSignedIn: () => void }) {
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Every tab of a browser shares its sign-in, so the code may have been typed in another one.
  useEffect(() => onPageResume(() => {
    void checkSession().then(() => { if (!isSignedOut()) onSignedIn(); });
  }), [onSignedIn]);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !code.trim()) return;
    setBusy(true);
    const failed = await signInWithCode(code);
    setBusy(false);
    if (failed) setError(failed);
    else onSignedIn();
  };
  return (
    <main className="sign-in">
      <form className="meridian-confirm-dialog sign-in-card" onSubmit={(event) => void submit(event)} aria-labelledby="sign-in-title">
        <h1 id="sign-in-title" className="meridian-confirm-title">Sign in to Meridian</h1>
        <p className="meridian-confirm-detail">This browser is not signed in. Type the one-time code; it then stays signed in until you sign it out.</p>
        <label className="sign-in-field">
          <span>Code</span>
          <input
            value={code}
            onChange={(event) => { setCode(event.currentTarget.value); setError(null); }}
            placeholder="ABCD-EFGH"
            autoFocus
            autoComplete="one-time-code"
            autoCapitalize="characters"
            spellCheck={false}
            maxLength={16}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? "sign-in-error" : undefined}
          />
        </label>
        {error && <p id="sign-in-error" className="settings-project-error" role="alert">{error}</p>}
        <div className="meridian-confirm-actions">
          <button type="submit" className="meridian-confirm-ok" disabled={busy || !code.trim()}>{busy ? "Signing in…" : "Sign in"}</button>
        </div>
        <div className="sign-in-help">
          <h2>Where is the code?</h2>
          <ul>
            <li><strong>In a browser that is signed in already:</strong> Settings → Permissions → Browsers and phones → Show code.</li>
            <li>
              <strong>On the computer Meridian runs on (Windows):</strong> press the Windows key and R, paste
              {" "}<code>%APPDATA%\com.smelterlabs.meridian\sign-in-code.txt</code> and press Enter.
            </li>
            <li><strong>In a terminal in Meridian's folder:</strong> <code>pnpm sign-in</code> opens a browser that is signed in.</li>
          </ul>
        </div>
      </form>
    </main>
  );
}

const nothing = () => {};

/**
 * Asks for the code over the page when the Bridge signs this browser out while it is open. The page stays as it
 * is underneath, so unsent text is still there afterwards; a modal dialog keeps it covered and out of reach.
 */
export function SignedOutPrompt() {
  const signedOut = useSyncExternalStore(subscribeSignedOut, isSignedOut, () => false);
  const show = useCallback((dialog: HTMLDialogElement | null) => {
    if (dialog && !dialog.open) dialog.showModal();
  }, []);
  if (!signedOut) return null;
  return (
    <dialog
      ref={show}
      className="sign-in-prompt"
      aria-labelledby="sign-in-title"
      onCancel={(event) => event.preventDefault()}
      // A browser lets a second Escape close any dialog.
      onClose={(event) => show(event.currentTarget)}
    >
      <SignIn onSignedIn={nothing} />
    </dialog>
  );
}
