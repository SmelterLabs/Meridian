import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The checks each project has shown to be unreliable: ones that failed and then passed on the same commit.
 *
 * Kept per project, by the check's name, in a small file of its own beside the chat store, so it outlives the
 * task that found it. A name is all that is kept: no log, no output, no link. It is used for one thing only:
 * a check on this list is run one more time before its failure is sent to a task as the task's fault.
 *
 * A name is forgotten when it has not been seen to fail and pass again for `UNRELIABLE_KEPT_MS`, so a test
 * that was repaired stops being treated as unreliable without anyone clearing it.
 */

export const UNRELIABLE_CHECKS_FILE = "unreliable-checks.json";
/** How long after it was last seen failing and then passing a check counts as unreliable. */
export const UNRELIABLE_KEPT_MS = 14 * 24 * 60 * 60 * 1000;
/** Most names kept for one project; the ones seen longest ago go first. */
export const MAX_UNRELIABLE_CHECKS = 50;
const MAX_NAME = 200;

interface Seen { last: string; count: number }
type Projects = Record<string, Record<string, Seen>>;

export class UnreliableChecks {
  private projects: Projects | null = null;
  private readonly path: string;

  constructor(private readonly dataDir: string, private readonly log?: ((message: string) => void) | undefined) {
    this.path = join(dataDir, UNRELIABLE_CHECKS_FILE);
  }

  /** A file that is missing or cannot be read is an empty record: nothing is known to be unreliable. */
  private load(): Projects {
    if (this.projects) return this.projects;
    const projects: Projects = {};
    try {
      if (existsSync(this.path)) {
        const raw = JSON.parse(readFileSync(this.path, "utf8")) as { projects?: unknown };
        if (raw.projects && typeof raw.projects === "object" && !Array.isArray(raw.projects)) {
          for (const [project, names] of Object.entries(raw.projects as Record<string, unknown>)) {
            if (!names || typeof names !== "object" || Array.isArray(names)) continue;
            const kept: Record<string, Seen> = {};
            for (const [name, seen] of Object.entries(names as Record<string, { last?: unknown; count?: unknown } | null>)) {
              if (!name || name.length > MAX_NAME || typeof seen?.last !== "string" || Number.isNaN(Date.parse(seen.last))) continue;
              kept[name] = { last: seen.last, count: typeof seen.count === "number" && Number.isInteger(seen.count) && seen.count > 0 ? seen.count : 1 };
            }
            if (Object.keys(kept).length) projects[project] = kept;
          }
        }
      }
    } catch (error) {
      this.log?.(`[project-chat] the record of unreliable checks could not be read: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.projects = projects;
    return projects;
  }

  /** The checks of a project that count as unreliable now. */
  known(projectKey: string, now = Date.now()): string[] {
    return Object.entries(this.load()[projectKey] ?? {})
      .filter(([, seen]) => now - Date.parse(seen.last) <= UNRELIABLE_KEPT_MS)
      .map(([name]) => name);
  }

  /** Records that these checks failed and then passed on one commit. False when it could not be saved. */
  record(projectKey: string, names: readonly string[], now = new Date()): boolean {
    const kept = names.filter((name) => typeof name === "string" && name && name.length <= MAX_NAME);
    if (!projectKey || !kept.length) return false;
    const projects = this.load();
    const project = { ...(projects[projectKey] ?? {}) };
    for (const name of kept) project[name] = { last: now.toISOString(), count: (project[name]?.count ?? 0) + 1 };
    const fresh = Object.entries(project)
      .filter(([, seen]) => now.getTime() - Date.parse(seen.last) <= UNRELIABLE_KEPT_MS)
      .sort((a, b) => Date.parse(b[1].last) - Date.parse(a[1].last))
      .slice(0, MAX_UNRELIABLE_CHECKS);
    projects[projectKey] = Object.fromEntries(fresh);
    try {
      mkdirSync(this.dataDir, { recursive: true });
      const temp = `${this.path}.${process.pid}.tmp`;
      writeFileSync(temp, `${JSON.stringify({ version: 1, projects }, null, 2)}\n`, "utf8");
      renameSync(temp, this.path);
      return true;
    } catch (error) {
      this.log?.(`[project-chat] the record of unreliable checks could not be saved: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }
}
