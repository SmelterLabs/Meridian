import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { GitHubRepo, GitHubStatus } from "../../../../shared/contracts/github";
import { useModalFocus } from "../components/useModalFocus";
import { runBrowserBrowse, type FolderPick } from "../mc/folderBrowse";
import { notifyProjectsChanged } from "../mc/workspaceStorage";
import { getTransport } from "../transport";
import { cloneGitHubRepo, getGitHubRepos, getGitHubStatus } from "../transport/github";
import { childFolder, getProjectsFolder } from "../transport/projectsFolder";
import { getStarterDocs, saveStarterDocs, starterFileList, type StarterDocsSetting } from "../transport/starterDocs";
import { IconClose, IconFolder } from "./chatShared";

type AddProjectTab = "new" | "clone" | "local";
const ADD_PROJECT_TABS: readonly { id: AddProjectTab; label: string }[] = [
  { id: "new", label: "New Project" },
  { id: "clone", label: "Clone from GitHub" },
  { id: "local", label: "Open Local Folder" },
];

function deriveRepoFolderName(repoRef: string): string {
  const trimmed = repoRef.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  const last = trimmed.split(/[/:]/).filter(Boolean).at(-1) ?? "";
  return last.endsWith(".git") ? last.slice(0, -4) : last;
}

function formatRepoUpdatedDate(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" }).format(new Date(ts));
}

export function AddProjectDialog({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (warning?: string) => void;
}) {
  const [tab, setTab] = useState<AddProjectTab>("new");
  const [name, setName] = useState("");
  const [createGithubRepo, setCreateGithubRepo] = useState(false);
  const [githubVisibility, setGithubVisibility] = useState<"private" | "public">("private");
  const [ghStatus, setGhStatus] = useState<GitHubStatus | null>(null);
  const [ghStatusLoaded, setGhStatusLoaded] = useState(false);
  const [repos, setRepos] = useState<GitHubRepo[]>([]);
  const [reposLoading, setReposLoading] = useState(false);
  const [reposError, setReposError] = useState<string | null>(null);
  const [repoSearch, setRepoSearch] = useState("");
  const [cloneRepo, setCloneRepo] = useState("");
  // The folder new projects go in is the Bridge's setting, read each time the dialog opens.
  const [projectsFolder, setProjectsFolder] = useState<string | null>(null);
  const [projectsFolderError, setProjectsFolderError] = useState<string | null>(null);
  // Starter documents are the person's choice on every add: ticked for a new project, and for an
  // existing folder (opened or cloned) whatever they answered last time, which starts as "no".
  const [starterDocs, setStarterDocs] = useState<StarterDocsSetting | null>(null);
  const [docsForNew, setDocsForNew] = useState(true);
  const [docsForExisting, setDocsForExisting] = useState(false);
  const [cloneParent, setCloneParent] = useState("");
  const [cloneParentEdited, setCloneParentEdited] = useState(false);
  const [cloneName, setCloneName] = useState("");
  const [cloneNameEdited, setCloneNameEdited] = useState(false);
  const [busy, setBusy] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const tabRefs = useRef<Record<AddProjectTab, HTMLButtonElement | null>>({ new: null, clone: null, local: null });
  const browseInFlight = useRef(false);
  const titleId = useId();
  const nameId = useId();
  const cloneRepoId = useId();
  const cloneSearchId = useId();
  const cloneParentId = useId();
  const cloneNameId = useId();
  const tabBaseId = useId();

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const controller = new AbortController();
    setGhStatusLoaded(false);
    setReposError(null);
    getGitHubStatus({ signal: controller.signal })
      .then((status) => {
        if (cancelled) return;
        setGhStatus(status);
        setGhStatusLoaded(true);
        if (status.authenticated) {
          setReposLoading(true);
          return getGitHubRepos(undefined, { signal: controller.signal })
            .then((list) => {
              if (!cancelled) setRepos(list);
            })
            .catch((err) => {
              if (!cancelled) {
                setRepos([]);
                setReposError(err instanceof Error && err.message ? err.message : "Could not load GitHub repositories.");
              }
            })
            .finally(() => {
              if (!cancelled) setReposLoading(false);
            });
        }
        setRepos([]);
        return undefined;
      })
      .catch(() => {
        if (!cancelled) {
          setGhStatus(null);
          setGhStatusLoaded(true);
        }
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setProjectsFolderError(null);
    setCloneParentEdited(false);
    setDocsForNew(true);
    setDocsForExisting(false);
    getStarterDocs(controller.signal)
      .then((setting) => {
        setStarterDocs(setting);
        setDocsForExisting(setting.existingFolders);
      })
      .catch(() => {
        // Without the setting the choice is still offered; an existing folder simply starts unticked.
        if (!controller.signal.aborted) setStarterDocs(null);
      });
    getProjectsFolder(controller.signal)
      .then((setting) => setProjectsFolder(setting.folder))
      .catch((err) => {
        if (controller.signal.aborted) return;
        setProjectsFolder(null);
        setProjectsFolderError(err instanceof Error && err.message ? err.message : "Could not read the projects folder.");
      });
    return () => controller.abort();
  }, [open]);

  const handleClose = useCallback(() => {
    if (!busy) onClose();
  }, [busy, onClose]);

  const dialogRef = useModalFocus<HTMLDivElement>({
    active: open,
    onClose: handleClose,
    initialFocus: inputRef,
  });

  const trimmedName = name.trim();
  // A new project's folder is built from the Bridge's setting, so Create waits until it is known.
  const canCreate = !!trimmedName && !busy && !!projectsFolder;
  const ghDisconnected = ghStatusLoaded && ghStatus !== null && !ghStatus.authenticated;
  const matchingExistingRepo = useMemo(() => {
    if (!ghStatus?.authenticated || !createGithubRepo || !trimmedName) return undefined;
    const needle = trimmedName.toLowerCase();
    return repos.find((repo) => repo.name.toLowerCase() === needle);
  }, [ghStatus?.authenticated, createGithubRepo, trimmedName, repos]);

  const filteredRepos = useMemo(() => {
    const q = repoSearch.trim().toLowerCase();
    if (!q) return repos;
    return repos.filter((repo) =>
      repo.name.toLowerCase().includes(q) ||
      repo.nameWithOwner.toLowerCase().includes(q) ||
      (repo.description?.toLowerCase().includes(q) ?? false),
    );
  }, [repos, repoSearch]);

  if (!open) return null;

  const derivedCloneName = deriveRepoFolderName(cloneRepo);
  const effectiveCloneName = (cloneNameEdited ? cloneName : derivedCloneName).trim();
  // Until the person types a parent, the clone goes in the projects folder.
  const effectiveCloneParent = (cloneParentEdited ? cloneParent.trim() : "") || projectsFolder || "";
  const clonePreviewPath = effectiveCloneParent
    ? childFolder(effectiveCloneParent, effectiveCloneName || "<repo>")
    : "";

  function switchTab(next: AddProjectTab) {
    if (busy) return;
    setTab(next);
    setDialogError(null);
  }

  function handleTabKeyDown(event: React.KeyboardEvent<HTMLButtonElement>, current: AddProjectTab) {
    const idx = ADD_PROJECT_TABS.findIndex((item) => item.id === current);
    let nextIdx = idx;
    if (event.key === "ArrowRight") nextIdx = (idx + 1) % ADD_PROJECT_TABS.length;
    else if (event.key === "ArrowLeft") nextIdx = (idx - 1 + ADD_PROJECT_TABS.length) % ADD_PROJECT_TABS.length;
    else if (event.key === "Home") nextIdx = 0;
    else if (event.key === "End") nextIdx = ADD_PROJECT_TABS.length - 1;
    else return;
    event.preventDefault();
    const next = ADD_PROJECT_TABS[nextIdx].id;
    switchTab(next);
    tabRefs.current[next]?.focus();
  }

  function selectRepoForClone(repo: GitHubRepo) {
    setCloneRepo(repo.nameWithOwner);
    if (!cloneNameEdited) setCloneName(repo.name);
    setDialogError(null);
  }

  function switchToCloneWithRepo(repo: GitHubRepo) {
    setCloneRepo(repo.nameWithOwner);
    setCloneName(repo.name);
    setCloneNameEdited(false);
    setDialogError(null);
    setTab("clone");
  }

  async function handleCreate(event: React.FormEvent) {
    event.preventDefault();
    if (!canCreate) return;
    setBusy(true);
    setDialogError(null);
    const folder = childFolder(projectsFolder, trimmedName);
    try {
      const result = await getTransport().call<{ githubWarning?: string }>("project_scaffold", {
        name: trimmedName,
        folder,
        createFolder: true,
        starterDocs: docsForNew,
        ...(createGithubRepo && !ghDisconnected ? {
          createGithubRepo: true,
          ...(githubVisibility === "public" ? { githubVisibility: "public" } : {}),
        } : {}),
      });
      notifyProjectsChanged({ selectFolder: folder });
      onCreated(typeof result?.githubWarning === "string" && result.githubWarning.trim() ? result.githubWarning : undefined);
      onClose();
    } catch (err) {
      setDialogError(err instanceof Error && err.message ? err.message : "Could not create the project.");
    } finally {
      setBusy(false);
    }
  }

  async function handleClone(event: React.FormEvent) {
    event.preventDefault();
    const repoRef = cloneRepo.trim();
    if (!repoRef || busy) return;
    setBusy(true);
    setDialogError(null);
    try {
      const result = await cloneGitHubRepo({
        repo: repoRef,
        // With no parent typed, the Bridge uses (and creates) its projects folder.
        ...(cloneParentEdited && cloneParent.trim() ? { parentFolder: cloneParent.trim() } : {}),
        ...(effectiveCloneName ? { name: effectiveCloneName } : {}),
        starterDocs: docsForExisting,
      });
      rememberExistingAnswer();
      notifyProjectsChanged({ selectFolder: result.folder });
      onCreated();
      onClose();
    } catch (err) {
      setDialogError(err instanceof Error && err.message ? err.message : "Could not clone the repository.");
    } finally {
      setBusy(false);
    }
  }

  /** The answer just used for an existing folder starts the next one. A failure to save it costs nothing. */
  function rememberExistingAnswer() {
    if (starterDocs?.existingFolders === docsForExisting) return;
    void saveStarterDocs(docsForExisting).catch(() => undefined);
  }

  /** The one choice, worded for the kind of add: what would be written, and that nothing else is touched. */
  function starterDocsChoice(existing: boolean) {
    const checked = existing ? docsForExisting : docsForNew;
    const files = starterFileList(starterDocs?.files ?? []);
    return (
      <div className="project-chat-project-starter">
        <label className="project-chat-project-checkbox">
          <input
            type="checkbox"
            checked={checked}
            disabled={busy}
            aria-label="Add starter documents"
            onChange={(event) => (existing ? setDocsForExisting : setDocsForNew)(event.target.checked)}
          />
          <span>Add starter documents</span>
        </label>
        <p className="project-chat-project-starter-note">
          {checked
            ? existing
              ? `Writes ${files} where the folder has none, in one commit of their own. Files it already has are not changed.`
              : `Starts the project with ${files}.`
            : existing
              ? "Nothing is written into the folder: its files and its history stay exactly as they are."
              : "Starts the project as an empty repository."}
        </p>
      </div>
    );
  }

  async function handleOpenExisting() {
    if (busy) return;
    setDialogError(null);
    await runBrowserBrowse({
      pick: () => getTransport().call<FolderPick>("pick_folder"),
      onFolder: async (folder) => {
        setBusy(true);
        setDialogError(null);
        const projectName = folder.split(/[\\/]/).filter(Boolean).at(-1) || "Unnamed Project";
        try {
          await getTransport().call("project_scaffold", {
            name: projectName,
            folder,
            createFolder: false,
            starterDocs: docsForExisting,
          });
          rememberExistingAnswer();
          notifyProjectsChanged({ selectFolder: folder });
          onCreated();
          onClose();
        } catch (err) {
          setDialogError(err instanceof Error && err.message ? err.message : "Could not open that folder as a project.");
        } finally {
          setBusy(false);
        }
      },
      onError: (msg) => setDialogError(msg),
      inFlight: browseInFlight,
    });
  }

  const dialog = (
    <div
      className="project-chat-project-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) handleClose();
      }}
    >
      <div
        ref={dialogRef}
        className="project-chat-project-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <div className="project-chat-project-head">
          <h2 id={titleId} className="project-chat-project-title">Add project</h2>
          <button
            type="button"
            className="project-chat-icon-btn"
            aria-label="Close"
            disabled={busy}
            onClick={handleClose}
          >
            <IconClose />
          </button>
        </div>

        <div className="project-chat-project-tabs" role="tablist" aria-label="Add project method">
          {ADD_PROJECT_TABS.map((item) => {
            const selected = tab === item.id;
            return (
              <button
                key={item.id}
                ref={(node) => { tabRefs.current[item.id] = node; }}
                id={`${tabBaseId}-tab-${item.id}`}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls={`${tabBaseId}-panel-${item.id}`}
                tabIndex={selected ? 0 : -1}
                disabled={busy}
                className={`project-chat-project-tab${selected ? " is-selected" : ""}`}
                onClick={() => switchTab(item.id)}
                onKeyDown={(event) => handleTabKeyDown(event, item.id)}
              >
                {item.label}
              </button>
            );
          })}
        </div>

        {tab === "new" && (
          <form
            id={`${tabBaseId}-panel-new`}
            role="tabpanel"
            aria-labelledby={`${tabBaseId}-tab-new`}
            className="project-chat-project-form"
            onSubmit={(event) => void handleCreate(event)}
          >
            <label className="project-chat-project-label" htmlFor={nameId}>Project name</label>
            <input
              id={nameId}
              ref={inputRef}
              className="project-chat-project-input"
              aria-label="Project name"
              placeholder="Project name"
              value={name}
              disabled={busy}
              onChange={(event) => setName(event.target.value)}
            />
            <p className="project-chat-project-hint">
              {projectsFolderError
                ? `Could not find out where new projects go: ${projectsFolderError}`
                : !projectsFolder
                  ? "Finding the projects folder…"
                  : trimmedName
                    ? childFolder(projectsFolder, trimmedName)
                    : `Creates a new folder in ${projectsFolder}. Change that folder in Settings → Projects.`}
            </p>

            {starterDocsChoice(false)}

            <div className="project-chat-project-gh-row">
              <label className="project-chat-project-checkbox">
                <input
                  type="checkbox"
                  checked={createGithubRepo && !ghDisconnected}
                  disabled={busy || ghDisconnected}
                  aria-label="Create GitHub repo"
                  onChange={(event) => setCreateGithubRepo(event.target.checked)}
                />
                <span>Create GitHub repo</span>
              </label>
              <select
                className="project-chat-project-select"
                aria-label="Repository visibility"
                value={githubVisibility}
                disabled={busy || ghDisconnected || !createGithubRepo}
                onChange={(event) => setGithubVisibility(event.target.value === "public" ? "public" : "private")}
              >
                <option value="private">Private</option>
                <option value="public">Public</option>
              </select>
            </div>

            {ghDisconnected && (
              <p className="project-chat-project-note">
                {ghStatus && !ghStatus.installed
                  ? "GitHub CLI (gh) is not installed. Install gh and run gh auth login to create remote repositories."
                  : "GitHub CLI is not connected. Run gh auth login (or check Settings → Accounts → Integrations) to create remote repositories."}
              </p>
            )}

            {matchingExistingRepo && (
              <div className="project-chat-project-warning" role="status">
                <span>
                  A repository named <strong>{matchingExistingRepo.nameWithOwner}</strong> already exists on GitHub.
                </span>
                <button
                  type="button"
                  className="project-chat-project-warning-btn"
                  disabled={busy}
                  onClick={() => switchToCloneWithRepo(matchingExistingRepo)}
                >
                  Clone from GitHub instead
                </button>
              </div>
            )}

            {dialogError && (
              <p className="project-chat-project-error" role="alert">{dialogError}</p>
            )}

            <div className="project-chat-project-actions">
              <button
                type="button"
                className="project-chat-project-cancel"
                disabled={busy}
                onClick={handleClose}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="project-chat-project-submit"
                disabled={!canCreate}
              >
                {busy ? "Creating…" : "Create"}
              </button>
            </div>
          </form>
        )}

        {tab === "clone" && (
          <form
            id={`${tabBaseId}-panel-clone`}
            role="tabpanel"
            aria-labelledby={`${tabBaseId}-tab-clone`}
            className="project-chat-project-form"
            onSubmit={(event) => void handleClone(event)}
          >
            <div className="project-chat-project-gh-status">
              {ghStatus?.authenticated ? (
                <span className="project-chat-project-gh-badge is-connected">
                  Connected as {ghStatus.username ? `@${ghStatus.username}` : "GitHub CLI"}
                </span>
              ) : ghStatusLoaded ? (
                <span className="project-chat-project-gh-badge is-disconnected">
                  {ghStatus && !ghStatus.installed ? "GitHub CLI not found" : "GitHub CLI not connected"} — paste a git URL below
                </span>
              ) : (
                <span className="project-chat-project-gh-badge">Checking GitHub CLI…</span>
              )}
            </div>

            <label className="project-chat-project-label" htmlFor={cloneRepoId}>Repository URL or owner/repo</label>
            <input
              id={cloneRepoId}
              className="project-chat-project-input"
              aria-label="Repository URL or owner/repo"
              placeholder="owner/repo or https://github.com/owner/repo.git"
              value={cloneRepo}
              disabled={busy}
              onChange={(event) => {
                const value = event.target.value;
                setCloneRepo(value);
                if (!cloneNameEdited) setCloneName(deriveRepoFolderName(value));
              }}
            />

            {ghStatus?.authenticated && (
              <div className="project-chat-project-repos-box">
                <input
                  id={cloneSearchId}
                  type="search"
                  className="project-chat-project-input project-chat-project-search"
                  aria-label="Filter repositories"
                  placeholder="Filter your repositories…"
                  value={repoSearch}
                  disabled={busy}
                  onChange={(event) => setRepoSearch(event.target.value)}
                />
                <div className="project-chat-project-repo-list" role="listbox" aria-label="GitHub repositories">
                  {reposLoading ? (
                    <p className="project-chat-project-note">Loading repositories…</p>
                  ) : reposError ? (
                    <p className="project-chat-project-error" role="alert">{reposError}</p>
                  ) : filteredRepos.length === 0 ? (
                    <p className="project-chat-project-note">No matching repositories.</p>
                  ) : (
                    filteredRepos.map((repo) => {
                      const isPicked = cloneRepo.trim().toLowerCase() === repo.nameWithOwner.toLowerCase();
                      const updated = formatRepoUpdatedDate(repo.updatedAt);
                      return (
                        <button
                          key={repo.nameWithOwner}
                          type="button"
                          role="option"
                          aria-selected={isPicked}
                          className={`project-chat-project-repo-item${isPicked ? " is-selected" : ""}`}
                          disabled={busy}
                          onClick={() => selectRepoForClone(repo)}
                        >
                          <span className="project-chat-project-repo-name">{repo.nameWithOwner}</span>
                          <span className="project-chat-project-repo-meta">
                            <span className="project-chat-project-repo-vis">
                              {repo.isPrivate ? "Private" : "Public"}
                            </span>
                            {updated ? <span>{updated}</span> : null}
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            )}

            <div className="project-chat-project-dest-grid">
              <div className="project-chat-project-field">
                <label className="project-chat-project-label" htmlFor={cloneParentId}>Parent folder</label>
                <input
                  id={cloneParentId}
                  className="project-chat-project-input"
                  aria-label="Destination parent folder"
                  value={cloneParentEdited ? cloneParent : projectsFolder ?? ""}
                  disabled={busy}
                  onChange={(event) => { setCloneParent(event.target.value); setCloneParentEdited(true); }}
                />
              </div>
              <div className="project-chat-project-field">
                <label className="project-chat-project-label" htmlFor={cloneNameId}>Folder name</label>
                <input
                  id={cloneNameId}
                  className="project-chat-project-input"
                  aria-label="Destination folder name"
                  placeholder={derivedCloneName || "repo-name"}
                  value={cloneNameEdited ? cloneName : derivedCloneName}
                  disabled={busy}
                  onChange={(event) => {
                    setCloneNameEdited(true);
                    setCloneName(event.target.value);
                  }}
                />
              </div>
            </div>
            <p className="project-chat-project-hint">{clonePreviewPath}</p>

            {starterDocsChoice(true)}

            {dialogError && (
              <p className="project-chat-project-error" role="alert">{dialogError}</p>
            )}

            <div className="project-chat-project-actions">
              <button
                type="button"
                className="project-chat-project-cancel"
                disabled={busy}
                onClick={handleClose}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="project-chat-project-submit"
                disabled={busy || !cloneRepo.trim()}
              >
                {busy ? "Cloning…" : "Clone"}
              </button>
            </div>
          </form>
        )}

        {tab === "local" && (
          <div
            id={`${tabBaseId}-panel-local`}
            role="tabpanel"
            aria-labelledby={`${tabBaseId}-tab-local`}
            className="project-chat-project-form"
          >
            <p className="project-chat-project-note">
              Register an existing folder on this computer. If it already has a Git <code>origin</code> remote, GitHub features work automatically; otherwise you can connect a remote later. A folder that is not a Git repository yet is made one; its own files are left for you to commit.
            </p>

            {starterDocsChoice(true)}

            <button
              type="button"
              className="project-chat-project-open-btn"
              disabled={busy}
              onClick={() => void handleOpenExisting()}
            >
              <IconFolder />
              <span>{busy ? "Opening…" : "Choose local folder…"}</span>
            </button>

            {dialogError && (
              <p className="project-chat-project-error" role="alert">{dialogError}</p>
            )}

            <div className="project-chat-project-actions">
              <button
                type="button"
                className="project-chat-project-cancel"
                disabled={busy}
                onClick={handleClose}
              >
                Cancel
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );

  return typeof document === "undefined" ? dialog : createPortal(dialog, document.body);
}
