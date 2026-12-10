import { type Project, normPath, orderProjects } from "./projectModel";
import { type WorkspaceState, isActive } from "./workspaces";
import { HOME_BASE_FOLDER } from "./homeBase";

/** One live session under a project row. Identity is painted at render from
 *  harness/model + workers + the live roster — `label` is a last-resort
 *  fallback for rows that still have none of those. */
export type ProjectSessionRow = {
  id: string;
  label: string;
  status: string;
  folder: string;
  harness?: string;
  model?: string;
  /** Canonical account/profile identity; absent only for legacy rows. */
  profileId?: string | null;
};

export interface ProjectRow {
  name: string;
  folder: string;
  permanent: boolean;
  pinned?: boolean;
  isActive: boolean;
  isOpen: boolean;
  sessionCount: number; // live sessions attributed to this project
  dot: "working" | "attention" | "idle" | "none"; // none = no live sessions
  sessions: ProjectSessionRow[]; // for the ▸ expansion
}

export function buildProjectRows(
  projects: Project[],
  sessionsByWorkspace: Map<string, ProjectSessionRow[]>,
  state: WorkspaceState,
): ProjectRow[] {
  const ordered = orderProjects(projects);

  return ordered.map((project) => {
    const normProjFolder = normPath(project.folder);

    // Find the sessions for this project's workspace folder.
    // If workspace not found or has no sessions, default to empty array.
    let workspaceSessions: ProjectSessionRow[] = [];
    for (const [key, value] of sessionsByWorkspace.entries()) {
      if (normPath(key) === normProjFolder) {
        workspaceSessions = value;
        break;
      }
    }

    // Is the project open?
    const isOpen = state.openFolders.some((f) => normPath(f) === normProjFolder);

    // Is the project active?
    const isProjActive = isActive(state, project.folder);

    // Live sessions are those whose status is NOT "dead"
    const liveSessions = workspaceSessions.filter((s) => s.status !== "dead");
    const sessionCount = liveSessions.length;

    // Dot rule: any session status "working"/"running" → working;
    // else any "attention"/"bell" → attention;
    // else count > 0 → idle;
    // else none.
    let dot: "working" | "attention" | "idle" | "none" = "none";
    if (workspaceSessions.some((s) => s.status === "working" || s.status === "running")) {
      dot = "working";
    } else if (workspaceSessions.some((s) => s.status === "attention" || s.status === "bell")) {
      dot = "attention";
    } else if (sessionCount > 0) {
      dot = "idle";
    }

    return {
      name: project.name,
      folder: project.folder,
      permanent: !!project.permanent,
      pinned: !!(project as any).pinned,
      isActive: isProjActive,
      isOpen,
      sessionCount,
      dot,
      sessions: workspaceSessions.map((s) => ({
        id: s.id,
        label: s.label,
        status: s.status,
        folder: s.folder,
        harness: s.harness,
        model: s.model,
        profileId: s.profileId,
      })),
    };
  });
}

export function projectRowsOnly(rows: ProjectRow[]): ProjectRow[] {
  const homeNorm = normPath(HOME_BASE_FOLDER);
  return rows.filter((row) => normPath(row.folder) !== homeNorm);
}
