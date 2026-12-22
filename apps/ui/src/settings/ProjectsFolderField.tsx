import { useEffect, useId, useState } from "react";
import { getProjectsFolder, saveProjectsFolder, type ProjectsFolderSetting } from "../transport/projectsFolder";

function sentence(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/**
 * Settings → Projects: the folder new projects are created in. Free text, so it waits for Save;
 * the Bridge checks the path and its answer is what the field then shows. Nothing else on the
 * page keeps a copy: the Add project dialog and Create new ask the Bridge each time they open.
 * When the folder cannot be read (no folder is saved and the computer has no home folder to
 * default to, or the Bridge did not answer), the field opens empty so one can still be entered.
 */
export function ProjectsFolderField() {
  const [setting, setSetting] = useState<ProjectsFolderSetting | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const inputId = useId();
  const noteId = useId();

  useEffect(() => {
    const controller = new AbortController();
    getProjectsFolder(controller.signal)
      .then(setSetting)
      .catch((error) => {
        if (controller.signal.aborted) return;
        setLoadFailed(true);
        setStatus({ tone: "error", text: sentence(error, "Could not read the projects folder.") });
      });
    return () => controller.abort();
  }, []);

  const value = draft ?? setting?.folder ?? "";
  const dirty = draft !== null && draft.trim() !== (setting?.folder ?? "");

  async function save(folder: string | null) {
    if (saving) return;
    setSaving(true);
    setStatus(null);
    try {
      const next = await saveProjectsFolder(folder);
      setSetting(next);
      setLoadFailed(false);
      setDraft(null);
      setStatus({
        tone: "ok",
        text: folder === null ? "Back to the default folder." : "Saved. New projects are created here; existing projects stay where they are.",
      });
    } catch (error) {
      setStatus({ tone: "error", text: sentence(error, "Could not save the projects folder.") });
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="settings-project-preview settings-projects-folder" onSubmit={(event) => {
      event.preventDefault();
      if (dirty && draft?.trim()) void save(draft.trim());
    }}>
      <label htmlFor={inputId}>New projects folder</label>
      <div className="settings-project-preview-row">
        <input id={inputId} value={value} title={value} disabled={saving || (!setting && !loadFailed && draft === null)} spellCheck={false}
          aria-describedby={noteId} placeholder={setting ? undefined : loadFailed ? "Full path of a folder" : "Loading…"}
          onChange={(event) => { setDraft(event.target.value); setStatus(null); }} />
        <button type="submit" className="settings-project-button" disabled={saving || !dirty || !draft?.trim()}>
          {saving ? "Saving…" : "Save"}
        </button>
      </div>
      <p className="settings-note" id={noteId}>
        New Project creates each project as a folder in here, and Clone from GitHub starts here. The folder is made when it does not exist.
      </p>
      {dirty && <button type="button" className="settings-project-button" disabled={saving} onClick={() => { setDraft(null); setStatus(null); }}>Discard</button>}
      {setting?.saved && setting.defaultFolder && !dirty && (
        <button type="button" className="settings-project-button" disabled={saving} onClick={() => void save(null)}>
          Use the default ({setting.defaultFolder})
        </button>
      )}
      {status && <p className={status.tone === "error" ? "settings-project-error" : "settings-note"} role={status.tone === "error" ? "alert" : "status"}>{status.text}</p>}
    </form>
  );
}
