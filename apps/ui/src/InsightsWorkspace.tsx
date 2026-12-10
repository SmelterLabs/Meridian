import { useEffect, useRef, useState, useMemo } from "react";
import { normPath } from "./mc/projectModel";
import { readStoredActiveWorkspace } from "./mc/workspaceStorage";
import { useModalFocus } from "./components/useModalFocus";
import { InsightsView, type InsightsLoader, type InsightsProjectOption } from "./insights/InsightsView";
import { getInsights, type InsightsQueryParams, type InsightsResponse, type InsightsRouteName } from "./transport/insights";
import { resolveBridgeUrl } from "./settings/bridgeClient";
import { resolveDaemonToken } from "./transport/http";
import "./InsightsWorkspace.css";

export interface InsightsWorkspaceProps {
  readonly onClose: () => void;
  readonly loader?: InsightsLoader;
  readonly projects?: readonly InsightsProjectOption[];
  readonly currentProjectKey?: string;
  readonly onExport?: (kind: "csv" | "json", filename: string, body: string) => void;
  readonly fetchImpl?: typeof fetch;
  readonly token?: string | null;
}

const COLLECT_HARNESSES = new Set(["claude", "codex", "antigravity", "grok", "opencode", "muse"]);
const COLLECT_STATES = new Set(["ok", "partial", "unsupported", "failed"]);

type CollectView =
  | { phase: "idle" }
  | { phase: "running" }
  | { phase: "result"; text: string; partial: boolean }
  | { phase: "failure" };

function formatCollectResult(partial: boolean, rows: unknown): { text: string; partial: boolean } {
  const parts: string[] = [];
  if (Array.isArray(rows)) {
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const harness = (row as { harness?: unknown }).harness;
      const state = (row as { state?: unknown }).state;
      if (typeof harness !== "string" || !COLLECT_HARNESSES.has(harness)) continue;
      if (typeof state !== "string" || !COLLECT_STATES.has(state)) continue;
      parts.push(`${harness} ${state}`);
    }
  }
  const failed = parts.some((part) => part.endsWith(" failed"));
  const head = partial ? "Usage collect partial" : failed ? "Usage collect finished with failures" : "Usage collected";
  return { partial, text: parts.length > 0 ? `${head}. ${parts.join(", ")}` : head };
}

const defaultInsightsLoader: InsightsLoader = {
  load: (route: InsightsRouteName, query: InsightsQueryParams, signal: AbortSignal): Promise<InsightsResponse> =>
    getInsights(route, query, { signal }),
};

function defaultExport(kind: "csv" | "json", filename: string, body: string): void {
  try {
    if (typeof document === "undefined") return;
    const blob = new Blob([body], {
      type: kind === "csv" ? "text/csv;charset=utf-8" : "application/json;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  } catch {
    // fallback if blob/URL unsupported
  }
}

export function InsightsWorkspace({
  onClose,
  loader = defaultInsightsLoader,
  projects: propProjects,
  currentProjectKey: propCurrentProjectKey,
  onExport = defaultExport,
  fetchImpl: propFetchImpl,
  token: propToken,
}: InsightsWorkspaceProps) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useModalFocus({ onClose, initialFocus: closeRef });
  const mountedRef = useRef(true);
  const [fetchedProjects, setFetchedProjects] = useState<readonly InsightsProjectOption[]>([]);
  const [projectsUnavailable, setProjectsUnavailable] = useState(false);
  /** The registered project whose folder the cockpit has selected, when there is one. */
  const [activeProjectKey, setActiveProjectKey] = useState<string | null>(null);
  const [collectView, setCollectView] = useState<CollectView>({ phase: "idle" });
  const [reloadToken, setReloadToken] = useState(0);

  const viewLoader = useMemo<InsightsLoader>(
    () => ({
      load: (route, query, signal) => loader.load(route, query, signal),
    }),
    [loader, reloadToken],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  async function collectUsage(): Promise<void> {
    if (collectView.phase === "running") return;
    setCollectView({ phase: "running" });
    const fetchFn =
      propFetchImpl ??
      (typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : undefined);
    if (!fetchFn) {
      if (mountedRef.current) setCollectView({ phase: "failure" });
      return;
    }
    try {
      const headers: Record<string, string> = {};
      const token = resolveDaemonToken(propToken);
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetchFn(`${resolveBridgeUrl()}/insights/collect`, { method: "POST", headers });
      if (!res.ok) {
        if (mountedRef.current) setCollectView({ phase: "failure" });
        return;
      }
      const data = (await res.json()) as { partial?: unknown; harnesses?: unknown };
      if (!data || typeof data !== "object" || !Array.isArray(data.harnesses)) {
        if (mountedRef.current) setCollectView({ phase: "failure" });
        return;
      }
      const result = formatCollectResult(data.partial === true, data.harnesses);
      if (!mountedRef.current) return;
      setCollectView({ phase: "result", text: result.text, partial: result.partial });
      setReloadToken((value) => value + 1);
    } catch {
      if (mountedRef.current) setCollectView({ phase: "failure" });
    }
  }

  useEffect(() => {
    if (propProjects !== undefined) return;
    let cancelled = false;
    async function fetchProjects() {
      setProjectsUnavailable(false);
      const fetchFn =
        propFetchImpl ??
        (typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : undefined);
      if (!fetchFn) {
        if (!cancelled) setProjectsUnavailable(true);
        return;
      }
      try {
        const headers: Record<string, string> = {};
        const token = resolveDaemonToken(propToken);
        if (token) headers.Authorization = `Bearer ${token}`;

        const res = await fetchFn(`${resolveBridgeUrl()}/projects`, { headers });
        if (!res.ok) {
          if (!cancelled) {
            setProjectsUnavailable(true);
            setFetchedProjects([]);
          }
          return;
        }
        const data = (await res.json()) as Array<{ key?: string; name?: string; folder?: string }>;
        if (cancelled || !Array.isArray(data)) return;
        const opts: InsightsProjectOption[] = data
          .filter((p) => typeof p.key === "string" && p.key.length > 0)
          .map((p) => ({ key: p.key!, label: p.name || p.key! }));
        const activeFolder = readStoredActiveWorkspace();
        const active = activeFolder
          ? data.find((p) => typeof p.folder === "string" && normPath(p.folder) === normPath(activeFolder))
          : undefined;
        setActiveProjectKey(typeof active?.key === "string" && active.key.length > 0 ? active.key : null);
        setFetchedProjects(opts);
        setProjectsUnavailable(false);
      } catch {
        if (!cancelled) {
          setProjectsUnavailable(true);
          setFetchedProjects([]);
        }
      }
    }
    void fetchProjects();
    return () => {
      cancelled = true;
    };
  }, [propProjects, propFetchImpl, propToken]);

  const effectiveProjects = useMemo(() => {
    if (propProjects !== undefined) return propProjects;
    if (projectsUnavailable) {
      return [{ key: "unavailable", label: "Projects unavailable" }];
    }
    return fetchedProjects;
  }, [propProjects, projectsUnavailable, fetchedProjects]);

  const effectiveCurrentProjectKey = useMemo(() => {
    if (propCurrentProjectKey !== undefined && propCurrentProjectKey.length > 0) {
      return propCurrentProjectKey;
    }
    if (activeProjectKey && effectiveProjects.some((p) => p.key === activeProjectKey)) return activeProjectKey;
    return effectiveProjects.length > 0 ? (effectiveProjects[0]?.key ?? "meridian") : "meridian";
  }, [propCurrentProjectKey, effectiveProjects, activeProjectKey]);

  return (
    <div
      className="insights-workspace-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="insights-workspace"
        role="dialog"
        aria-modal="true"
        aria-label="Insights"
      >
        <header className="insights-workspace-header">
          <div className="insights-workspace-title-group">
            <h2 className="insights-workspace-title">Insights</h2>
            <span className="insights-workspace-subtitle">
              Cockpit performance, models, work chronology, and telemetry
            </span>
            {projectsUnavailable && (
              <span
                className="insights-workspace-projects-unavailable"
                data-testid="insights-projects-unavailable"
                role="status"
              >
                Projects unavailable
              </span>
            )}
          </div>
          <div className="insights-workspace-actions">
            {collectView.phase !== "idle" ? (
              <span
                className="insights-workspace-collect-status"
                role="status"
                data-state={collectView.phase === "result" && collectView.partial ? "partial" : collectView.phase}
              >
                {collectView.phase === "running"
                  ? "Collecting usage"
                  : collectView.phase === "failure"
                    ? "Usage collect failed"
                    : collectView.text}
              </span>
            ) : null}
            <button
              type="button"
              className="insights-workspace-collect-button"
              onClick={() => {
                void collectUsage();
              }}
              disabled={collectView.phase === "running"}
              aria-busy={collectView.phase === "running"}
            >
              Collect usage
            </button>
            <button
              ref={closeRef}
              type="button"
              className="insights-workspace-close-button"
              onClick={onClose}
              aria-label="Close Insights"
            >
              Close
            </button>
          </div>
        </header>
        <div className="insights-workspace-body">
          <InsightsView
            loader={viewLoader}
            projects={effectiveProjects}
            currentProjectKey={effectiveCurrentProjectKey}
            onExport={onExport}
          />
        </div>
      </div>
    </div>
  );
}
