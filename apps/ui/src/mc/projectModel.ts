import { HOME_BASE_FOLDER } from "./homeBase";
import type { ProjectSettings } from "../../../../shared/contracts/project-settings";
import shellLabels from "../../../../shared/terminal-shells.json";

export const SHELL_LABELS = shellLabels satisfies Record<NonNullable<ProjectSettings["terminalShell"]>, string>;

export interface Project {
  project_settings?: ProjectSettings;
  /** Stable Phone Bridge registry key. Missing on legacy rows. */
  key?: string;
  name: string;
  folder: string;
  createdAt: string;
  lastActiveAt: string;
  permanent?: boolean;
  hidden?: boolean;
  retired?: boolean;
  pinned?: boolean;
  order?: number;
  /** "sibling" (`folder-suffix`) or "nested" (`folder/suffix`). Missing → sibling. */
  layout?: string;
  /** The command a task's Preview runs, as the registry row holds it. Missing → detected from `package.json`. */
  preview_command?: string;
}

/**
 * The fail-closed answer to a projects_list read the Bridge could not serve.
 * Deliberately NOT a list: an empty registry answers 200 [] (a real answer),
 * a failed read answers this, and the rail renders the two differently.
 */
export interface ProjectsLoadError {
  /** The Bridge's own sentence about what failed. */
  message: string;
  /** The Bridge's failure discriminator (missing / unparseable / ...). */
  failure?: string;
  /** The registry file the Bridge consulted. Absent when there was none. */
  registryPath?: string;
}

/**
 * Turn a thrown projects_list error into the rail's load error. The Bridge's
 * fail-closed 503 carries { error, code, failure, registryPath } and the
 * transport keeps that body on the error it throws; a plain Error (network,
 * unavailable transport) carries only its message. Nothing here invents a
 * value the response did not carry — no names, folders or timestamps.
 */
export function describeProjectsLoadError(error: unknown): ProjectsLoadError {
  const body = (error as { body?: unknown } | null | undefined)?.body;
  const envelope =
    body !== null && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : undefined;
  const message =
    (typeof envelope?.error === "string" && envelope.error) ||
    (error instanceof Error && error.message) ||
    String(error ?? "Unknown error");
  return {
    message,
    ...(typeof envelope?.failure === "string" ? { failure: envelope.failure } : {}),
    ...(typeof envelope?.registryPath === "string"
      ? { registryPath: envelope.registryPath }
      : {}),
  };
}

/** Explicit registry protection applies equally to every product. */
export function isProtectedProject(project?: Project | null): boolean {
  return project?.permanent === true;
}

/** The old desk can move. Only legacy rows without a registry key need the folder fallback. */
export function isListedProject(project: Project): boolean {
  if (project.hidden === true || project.retired === true) return false;
  return project.key ? project.key !== "home-base" : normPath(project.folder) !== normPath(HOME_BASE_FOLDER);
}

const WORKTREE_SUFFIXES = ["codex", "grok", "antigravity", "claude"] as const;

type WorktreeKind = (typeof WORKTREE_SUFFIXES)[number];

export function normPath(path: string): string {
  return path.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
}

function cleanFolder(folder: string): string {
  return folder.replace(/[\\/]+$/, "");
}

export function orderProjects(list: Project[]): Project[] {
  // Wire reality note (latent oddity): Rust ProjectEntry uses snake_case for *At fields (no rename),
  // so runtime objects from projects_list carry created_at/last_active_at; TS interface declares camel.
  // We access defensively so pinned ordering + date sort work on the wire without changing contracts.
  // permanent and pinned (new) use same key name either side.
  return [...list].sort((a: any, b: any) => {
    const aPerm = Boolean(a.permanent);
    const bPerm = Boolean(b.permanent);
    if (aPerm !== bPerm) return aPerm ? -1 : 1;

    const aPin = Boolean(a.pinned);
    const bPin = Boolean(b.pinned);
    if (aPin !== bPin) return aPin ? -1 : 1;

    const aOrder = typeof a.order === "number" ? a.order : undefined;
    const bOrder = typeof b.order === "number" ? b.order : undefined;

    if (aOrder !== undefined && bOrder !== undefined) {
      if (aOrder !== bOrder) return aOrder - bOrder;
    } else if (aOrder !== undefined && bOrder === undefined) {
      return 1;
    } else if (aOrder === undefined && bOrder !== undefined) {
      return -1;
    }

    const aTime = Date.parse(a.lastActiveAt ?? a.last_active_at ?? "0");
    const bTime = Date.parse(b.lastActiveAt ?? b.last_active_at ?? "0");
    return bTime - aTime;
  });
}

export function projectForCwd(cwd: string, projects: Project[]): Project | null {
  const normalizedCwd = normPath(cwd);
  for (const project of projects) {
    const candidates = [
      normPath(project.folder),
      ...Object.values(worktreePaths(project.folder, project.layout)).map(normPath),
    ];
    if (candidates.includes(normalizedCwd)) return project;
  }
  return null;
}

export function worktreePaths(
  folder: string,
  layout?: string,
): {
  codex: string;
  grok: string;
  antigravity: string;
  claude: string;
} {
  const root = cleanFolder(folder);
  const nested = layout === "nested";
  return Object.fromEntries(
    WORKTREE_SUFFIXES.map((suffix) => [
      suffix,
      nested ? `${root}\\${suffix}` : `${root}-${suffix}`,
    ]),
  ) as Record<WorktreeKind, string>;
}
