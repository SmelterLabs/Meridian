import { useCallback, useEffect, useRef, useState } from "react";
import type { GitHubStatus } from "../../../../shared/contracts/github";
import { getGitHubStatus } from "../transport/github";

export interface GitHubSectionProps {
  readonly loadStatus?: (signal?: AbortSignal) => Promise<GitHubStatus>;
}

const defaultLoadStatus = (signal?: AbortSignal) => getGitHubStatus({ signal });

export function GitHubSection({ loadStatus = defaultLoadStatus }: GitHubSectionProps = {}) {
  const [status, setStatus] = useState<GitHubStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const requestSeq = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);

  const scan = useCallback(async () => {
    const seq = ++requestSeq.current;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const next = await loadStatus(controller.signal);
      if (controller.signal.aborted || seq !== requestSeq.current) return;
      setStatus(next);
    } catch (err) {
      if (controller.signal.aborted || seq !== requestSeq.current) return;
      setStatus(null);
      setError(err instanceof Error && err.message ? err.message : "Could not check GitHub CLI status.");
    } finally {
      if (!controller.signal.aborted && seq === requestSeq.current) {
        setLoading(false);
      }
    }
  }, [loadStatus]);

  useEffect(() => {
    void scan();
    return () => {
      controllerRef.current?.abort();
    };
  }, [scan]);

  const badgeClass = status?.authenticated
    ? "is-connected"
    : status && !status.installed
      ? "is-missing"
      : "is-disconnected";

  const badgeLabel = loading && !status
    ? "Checking…"
    : status?.authenticated
      ? "Connected"
      : status && !status.installed
        ? "CLI not found"
        : "Not connected";

  return (
    <div className="settings-github" data-testid="settings-github">
      <p className="settings-note">
        Meridian uses the local GitHub CLI (<code>gh</code>) for creating repositories, cloning, and opening pull requests. No separate token is stored in Meridian.
      </p>

      <div className="settings-github-card">
        <div className="settings-github-row">
          <div className="settings-github-summary">
            <div className="settings-github-headline">
              <span className={`settings-github-badge ${badgeClass}`} data-testid="github-status-badge">
                {badgeLabel}
              </span>
              {status?.authenticated ? (
                <strong className="settings-github-identity">
                  {status.username ? `Connected as @${status.username}` : "Connected"} via GitHub CLI
                </strong>
              ) : status && !status.installed ? (
                <strong className="settings-github-identity">GitHub CLI (<code>gh</code>) not found</strong>
              ) : !loading && !error ? (
                <strong className="settings-github-identity">Not connected to GitHub</strong>
              ) : null}
            </div>
            {status?.authenticated && status.host ? (
              <p className="settings-github-detail">Host: <code>{status.host}</code></p>
            ) : null}
            {status && !status.installed ? (
              <p className="settings-github-detail">
                Install the GitHub CLI from <code>cli.github.com</code> (or run <code>winget install GitHub.cli</code>), then run <code>gh auth login</code> in a terminal and click Rescan.
              </p>
            ) : null}
            {status && status.installed && !status.authenticated ? (
              <p className="settings-github-detail">
                Run <code>gh auth login</code> in a terminal to sign in, then click Rescan.
                {status.error ? <span className="settings-github-suberror"> ({status.error})</span> : null}
              </p>
            ) : null}
            {error ? (
              <p className="settings-project-error" role="alert">{error}</p>
            ) : null}
          </div>

          <button
            type="button"
            className="settings-project-button"
            data-testid="github-rescan"
            disabled={loading}
            onClick={() => void scan()}
          >
            {loading ? "Checking…" : "Rescan"}
          </button>
        </div>
      </div>
    </div>
  );
}
