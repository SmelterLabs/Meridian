import { useState, type FormEvent } from "react";
import { signInWithCode } from "./transport/http";
import "./components/ConfirmDialog.css";
import "./signIn.css";

/** What a browser that has never been here sees: a box for the one-time code, and where to find it. */
export function SignIn({ onSignedIn }: { onSignedIn: () => void }) {
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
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
        <p className="meridian-confirm-detail">This browser is new here. Type the one-time code; you only do this once per browser.</p>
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
