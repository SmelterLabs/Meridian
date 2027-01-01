import { useId, useState, type FormEvent } from "react";
import { linkProjectRemote } from "../transport/github";

/** Why Ship & Merge and Open PR are off in a project with no remote. */
export const NO_REMOTE_DISABLED = "This project is not on GitHub yet, so there is nowhere to open a pull request.";

const folderName = (folder: string) => folder.split(/[\\/]+/).filter(Boolean).at(-1) ?? "";

/**
 * Gives a project its GitHub repository from a task's Details: a new one, private unless the person says
 * otherwise, or one they have. Either way the project's current branch is pushed there, which is what a pull
 * request needs to be opened against.
 */
export function ConnectGitHub({ folder, onClose, onConnected }: { folder: string; onClose: () => void; onConnected: () => void }) {
  const id = useId();
  const [mode, setMode] = useState<"create" | "link">("create");
  const [name, setName] = useState(() => folderName(folder));
  const [visibility, setVisibility] = useState<"private" | "public">("private");
  const [repository, setRepository] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = Boolean((mode === "create" ? name : repository).trim());

  async function connect(event?: FormEvent) {
    event?.preventDefault();
    if (busy || !ready) return;
    setBusy(true);
    setError(null);
    try {
      await linkProjectRemote(mode === "create"
        ? { folder, mode, name: name.trim(), visibility }
        : { folder, mode, remoteUrl: repository.trim(), push: true });
      onConnected();
    } catch (failure) {
      setError(failure instanceof Error && failure.message ? failure.message : "The project could not be connected to GitHub.");
      setBusy(false);
    }
  }

  const choice = (checked: boolean, label: string, group: string, choose: () => void) => (
    <label className="connect-github-choice">
      <input type="radio" name={`${id}-${group}`} checked={checked} disabled={busy} onChange={choose} />
      <span>{label}</span>
    </label>
  );

  return (
    <form className="connect-github" data-testid="connect-github" aria-label="Connect this project to GitHub" onSubmit={(event) => void connect(event)}>
      <div role="radiogroup" aria-label="Repository">
        {choice(mode === "create" && visibility === "private", "Create a private repository", "repository", () => { setMode("create"); setVisibility("private"); })}
        {choice(mode === "create" && visibility === "public", "Create a public repository, which anyone can read", "repository", () => { setMode("create"); setVisibility("public"); })}
        {choice(mode === "link", "Link an empty repository I already have", "repository", () => setMode("link"))}
      </div>
      <label className="connect-github-field">
        <span>{mode === "create" ? "Name" : "Repository"}</span>
        {mode === "create"
          ? <input value={name} disabled={busy} autoComplete="off" spellCheck={false} onChange={(event) => setName(event.currentTarget.value)} />
          : <input value={repository} disabled={busy} autoComplete="off" spellCheck={false} placeholder="owner/name or its address" onChange={(event) => setRepository(event.currentTarget.value)} />}
      </label>
      <p className="connect-github-note">The project's current branch and its history are pushed there.</p>
      {error && <p className="task-answer-error" role="alert">{error}</p>}
      <div className="connect-github-actions">
        <button type="button" className="project-chat-pill-btn project-chat-pr-primary task-answer-primary" disabled={busy || !ready} onClick={() => void connect()}>
          {busy ? (mode === "create" ? "Creating…" : "Linking…") : mode === "create" ? "Create repository" : "Link repository"}
        </button>
        <button type="button" className="project-chat-pill-btn" disabled={busy} onClick={onClose}>Cancel</button>
      </div>
    </form>
  );
}
