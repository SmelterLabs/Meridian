import { execFile } from "node:child_process";
import { lstat, mkdir, realpath, rm } from "node:fs/promises";
import { basename, isAbsolute, join, parse, resolve } from "node:path";
import type {
  GitHubLinkRemoteResponse,
  GitHubRemoteInfo,
  GitHubRepo,
  GitHubStatus,
} from "../../../shared/contracts/github.js";
import { programPath } from "./program-path.js";
import type { ProjectCommand } from "./projects.js";
import type { StarterDocument } from "./starter-docs.js";
import { normalizeFolder, type ProjectEntry, type RegistryWriter } from "./registry-writer.js";
import {
  buildRegisteredProjectEntry,
  checkScaffoldIdentity,
  emptyProjectList,
  seedCheckout,
} from "./projects.js";

const STATUS_TIMEOUT_MS = 12_000;
const REPOS_TIMEOUT_MS = 20_000;
const CLONE_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

export interface GitHubCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly enoent?: boolean;
  readonly timedOut?: boolean;
}

export type GitHubCommandRunner = (
  file: string,
  args: readonly string[],
  options?: { readonly cwd?: string; readonly timeoutMs?: number },
) => Promise<GitHubCommandResult>;

export class GitHubError extends Error {
  constructor(
    message: string,
    readonly status: number = 400,
    readonly code: string = "github_error",
  ) {
    super(message);
    this.name = "GitHubError";
  }
}

export const defaultGitHubRunner: GitHubCommandRunner = (file, args, options = {}) =>
  new Promise((resolveCommand) => {
    execFile(
      programPath(file),
      [...args],
      {
        cwd: options.cwd,
        timeout: options.timeoutMs ?? STATUS_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: MAX_OUTPUT_BYTES,
      },
      (error, stdout, stderr) => {
        const failure = error as (NodeJS.ErrnoException & { killed?: boolean; signal?: string }) | null;
        const enoent = failure?.code === "ENOENT";
        const timedOut = Boolean(failure?.killed && !enoent);
        const exitCode = failure ? (typeof failure.code === "number" ? Number(failure.code) : 1) : 0;
        resolveCommand({
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
          exitCode,
          ...(enoent ? { enoent: true } : {}),
          ...(timedOut ? { timedOut: true } : {}),
        });
      },
    );
  });

function firstLine(text: string): string {
  return text.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
}

function parseJsonHostsStatus(stdout: string): { host?: string; username?: string; authenticated: boolean } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const hosts = (parsed as Record<string, unknown>).hosts;
  if (!hosts || typeof hosts !== "object" || Array.isArray(hosts)) return null;
  const entries: Array<{ host: string; login?: string | undefined; active?: boolean; state?: string | undefined }> = [];
  for (const [hostKey, value] of Object.entries(hosts as Record<string, unknown>)) {
    if (!Array.isArray(value)) continue;
    for (const item of value) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const row = item as Record<string, unknown>;
      entries.push({
        host: typeof row.host === "string" && row.host.trim() ? row.host.trim() : hostKey,
        login: typeof row.login === "string" && row.login.trim() ? row.login.trim() : undefined,
        active: row.active === true,
        state: typeof row.state === "string" ? row.state : undefined,
      });
    }
  }
  const active = entries.find((entry) => entry.active && entry.state === "success")
    ?? entries.find((entry) => entry.state === "success")
    ?? entries.find((entry) => entry.active && entry.login);
  if (!active) return { authenticated: false };
  return {
    authenticated: true,
    host: active.host,
    ...(active.login ? { username: active.login } : {}),
  };
}

function parseTextAuthStatus(output: string): { host?: string; username?: string } {
  const match = output.match(/Logged in to\s+([^\s]+)\s+(?:account|as)\s+([^\s(]+)/i);
  if (match && match[1] && match[2]) {
    return { host: match[1], username: match[2] };
  }
  const hostMatch = output.match(/Logged in to\s+([^\s]+)/i);
  return hostMatch?.[1] ? { host: hostMatch[1] } : {};
}

export async function getGitHubStatus(runner: GitHubCommandRunner = defaultGitHubRunner): Promise<GitHubStatus> {
  const jsonResult = await runner("gh", ["auth", "status", "--json", "hosts"], {
    timeoutMs: STATUS_TIMEOUT_MS,
  });
  if (jsonResult.enoent) {
    return {
      installed: false,
      authenticated: false,
      error: "GitHub CLI (gh) was not found on this computer.",
    };
  }
  if (jsonResult.timedOut) {
    return {
      installed: true,
      authenticated: false,
      error: "GitHub CLI did not answer in time.",
    };
  }
  if (jsonResult.exitCode === 0) {
    const fromJson = parseJsonHostsStatus(jsonResult.stdout);
    if (fromJson?.authenticated) {
      let username = fromJson.username;
      if (!username) {
        const userResult = await runner("gh", ["api", "user", "--jq", ".login"], {
          timeoutMs: STATUS_TIMEOUT_MS,
        });
        if (userResult.exitCode === 0 && userResult.stdout.trim()) {
          username = firstLine(userResult.stdout);
        }
      }
      return {
        installed: true,
        authenticated: true,
        ...(username ? { username } : {}),
        host: fromJson.host ?? "github.com",
      };
    }
  }

  // Older gh CLI versions do not support `--json hosts`, or exit non-zero when unauthenticated.
  const combinedJsonErr = `${jsonResult.stderr}\n${jsonResult.stdout}`;
  const jsonUnsupported = /unknown flag|flag needs an argument|unsupported|--json/i.test(combinedJsonErr);
  const textResult = jsonUnsupported
    ? await runner("gh", ["auth", "status"], { timeoutMs: STATUS_TIMEOUT_MS })
    : jsonResult;

  if (textResult.enoent) {
    return {
      installed: false,
      authenticated: false,
      error: "GitHub CLI (gh) was not found on this computer.",
    };
  }
  if (textResult.timedOut) {
    return {
      installed: true,
      authenticated: false,
      error: "GitHub CLI did not answer in time.",
    };
  }

  const combinedText = `${textResult.stdout}\n${textResult.stderr}`;
  if (textResult.exitCode === 0) {
    const parsed = parseTextAuthStatus(combinedText);
    let username = parsed.username;
    if (!username) {
      const userResult = await runner("gh", ["api", "user", "--jq", ".login"], {
        timeoutMs: STATUS_TIMEOUT_MS,
      });
      if (userResult.exitCode === 0 && userResult.stdout.trim()) {
        username = firstLine(userResult.stdout);
      }
    }
    return {
      installed: true,
      authenticated: true,
      ...(username ? { username } : {}),
      host: parsed.host ?? "github.com",
    };
  }

  return {
    installed: true,
    authenticated: false,
    error: firstLine(textResult.stderr) || firstLine(textResult.stdout) || "Not logged in to GitHub CLI. Run `gh auth login`.",
  };
}

export async function listGitHubRepos(
  runner: GitHubCommandRunner = defaultGitHubRunner,
  query?: string,
): Promise<GitHubRepo[]> {
  const result = await runner(
    "gh",
    ["repo", "list", "--limit", "100", "--json", "name,nameWithOwner,url,isPrivate,updatedAt,description"],
    { timeoutMs: REPOS_TIMEOUT_MS },
  );
  if (result.enoent) {
    throw new GitHubError("GitHub CLI (gh) was not found on this computer.", 503, "gh_not_installed");
  }
  if (result.timedOut) {
    throw new GitHubError("GitHub CLI did not answer in time.", 504, "gh_timeout");
  }
  if (result.exitCode !== 0) {
    const detail = firstLine(result.stderr) || firstLine(result.stdout) || "Could not list GitHub repositories.";
    const unauth = /not logged into|gh auth login|authentication|401|token/i.test(detail);
    throw new GitHubError(detail, unauth ? 401 : 502, unauth ? "gh_unauthenticated" : "gh_failed");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new GitHubError("GitHub CLI returned invalid repository data.", 502, "invalid_gh_output");
  }
  if (!Array.isArray(parsed)) {
    throw new GitHubError("GitHub CLI returned unexpected repository data.", 502, "invalid_gh_output");
  }

  const repos: GitHubRepo[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    if (
      typeof row.name !== "string" ||
      typeof row.nameWithOwner !== "string" ||
      typeof row.url !== "string"
    ) {
      continue;
    }
    const description = typeof row.description === "string" && row.description.trim()
      ? row.description.trim()
      : undefined;
    repos.push({
      name: row.name,
      nameWithOwner: row.nameWithOwner,
      url: row.url,
      isPrivate: row.isPrivate === true,
      updatedAt: typeof row.updatedAt === "string" ? row.updatedAt : "",
      ...(description ? { description } : {}),
    });
  }

  const trimmedQuery = query?.trim().toLowerCase() ?? "";
  const filtered = trimmedQuery
    ? repos.filter((repo) =>
        repo.name.toLowerCase().includes(trimmedQuery) ||
        repo.nameWithOwner.toLowerCase().includes(trimmedQuery) ||
        (repo.description?.toLowerCase().includes(trimmedQuery) ?? false),
      )
    : repos;

  filtered.sort((a, b) => {
    const timeA = Date.parse(a.updatedAt);
    const timeB = Date.parse(b.updatedAt);
    const safeA = Number.isFinite(timeA) ? timeA : 0;
    const safeB = Number.isFinite(timeB) ? timeB : 0;
    return safeB - safeA || a.nameWithOwner.localeCompare(b.nameWithOwner);
  });

  return filtered;
}

export interface ParsedGitHubRepoRef {
  readonly cloneTarget: string;
  readonly cloneUrl: string;
  readonly defaultName: string;
  readonly nameWithOwner?: string;
  readonly preferGh: boolean;
}

const OWNER_SEGMENT = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,98}[A-Za-z0-9])?$/;
const REPO_SEGMENT = /^[A-Za-z0-9._-]+$/;
const SAFE_FOLDER_NAME = /^[^<>:"/\\|?*\x00-\x1f]+$/;

function isSafeRepoSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment.length <= 128 &&
    segment !== "." &&
    segment !== ".." &&
    !segment.startsWith("-") &&
    !segment.includes("..") &&
    REPO_SEGMENT.test(segment)
  );
}

function stripGitSuffix(name: string): string {
  return name.endsWith(".git") ? name.slice(0, -4) : name;
}

export function parseGitHubRepoRef(raw: string): ParsedGitHubRepoRef {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("-") || /[\s\x00-\x1f]/.test(trimmed)) {
    throw new GitHubError("Enter a valid repository (owner/repo or https/ssh git URL).", 400, "invalid_repo");
  }

  // Case 1: owner/repo shorthand
  if (!trimmed.includes("://") && !trimmed.startsWith("git@")) {
    const parts = trimmed.split("/");
    if (parts.length !== 2) {
      throw new GitHubError("Enter a valid repository (owner/repo or https/ssh git URL).", 400, "invalid_repo");
    }
    const [owner = "", rawRepo = ""] = parts;
    const repo = stripGitSuffix(rawRepo);
    if (!OWNER_SEGMENT.test(owner) || !isSafeRepoSegment(repo)) {
      throw new GitHubError("Enter a valid repository (owner/repo or https/ssh git URL).", 400, "invalid_repo");
    }
    const nameWithOwner = `${owner}/${repo}`;
    return {
      cloneTarget: nameWithOwner,
      cloneUrl: `https://github.com/${nameWithOwner}.git`,
      defaultName: repo,
      nameWithOwner,
      preferGh: true,
    };
  }

  // Case 2: SSH git@host:owner/repo(.git)
  const sshMatch = trimmed.match(/^git@([A-Za-z0-9.-]+):([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/);
  if (sshMatch) {
    const [, host = "", owner = "", rawRepo = ""] = sshMatch;
    const repo = stripGitSuffix(rawRepo);
    if (!host || host.startsWith("-") || !OWNER_SEGMENT.test(owner) || !isSafeRepoSegment(repo)) {
      throw new GitHubError("Enter a valid SSH repository URL.", 400, "invalid_repo");
    }
    const nameWithOwner = `${owner}/${repo}`;
    return {
      cloneTarget: trimmed,
      cloneUrl: trimmed,
      defaultName: repo,
      nameWithOwner,
      preferGh: false,
    };
  }

  // Case 3: HTTPS/HTTP URL
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new GitHubError("Enter a valid repository (owner/repo or https/ssh git URL).", 400, "invalid_repo");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new GitHubError("Only https, http, ssh, or owner/repo repository references are supported.", 400, "invalid_repo");
  }
  const segments = url.pathname.split("/").filter(Boolean);
  if (segments.length < 2) {
    throw new GitHubError("Repository URL must include owner and repository name.", 400, "invalid_repo");
  }
  const owner = segments[0] ?? "";
  const repo = stripGitSuffix(segments[segments.length - 1] ?? "");
  if (!OWNER_SEGMENT.test(owner) || !isSafeRepoSegment(repo)) {
    throw new GitHubError("Repository URL contains an invalid owner or repository name.", 400, "invalid_repo");
  }
  const isGithubHost = url.hostname.toLowerCase() === "github.com";
  const nameWithOwner = segments.length === 2 ? `${owner}/${repo}` : undefined;
  return {
    cloneTarget: isGithubHost && nameWithOwner ? nameWithOwner : trimmed,
    cloneUrl: trimmed,
    defaultName: repo,
    ...(nameWithOwner ? { nameWithOwner } : {}),
    preferGh: isGithubHost && Boolean(nameWithOwner),
  };
}

function validateFolderName(raw: string): string {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.endsWith(".") ||
    trimmed.endsWith(" ") ||
    !SAFE_FOLDER_NAME.test(trimmed)
  ) {
    throw new GitHubError("Project folder name contains unsupported characters.", 400, "invalid_name");
  }
  return trimmed;
}

async function pathStat(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function verifyParentDirectory(folder: string): Promise<string> {
  if (!isAbsolute(folder) || resolve(folder) === parse(resolve(folder)).root) {
    throw new GitHubError("Destination parent folder must be an absolute non-root directory.", 400, "invalid_parent");
  }
  const stat = await pathStat(folder);
  if (!stat?.isDirectory() || stat.isSymbolicLink()) {
    throw new GitHubError(`Destination parent folder does not exist: ${folder}`, 400, "invalid_parent");
  }
  return await realpath(folder);
}

export interface CloneGitHubRepoOptions {
  readonly writer: RegistryWriter;
  readonly git: ProjectCommand;
  readonly runner?: GitHubCommandRunner | undefined;
  readonly now: () => number;
  readonly devRoot?: string | undefined;
  readonly repo: string;
  readonly parentFolder?: string | undefined;
  readonly name?: string | undefined;
  /** The starter documents to write into the clone where they are missing. Absent or empty: the clone is left as cloned. */
  readonly starterDocuments?: readonly StarterDocument[] | undefined;
}

export async function cloneGitHubRepo(options: CloneGitHubRepoOptions): Promise<ProjectEntry> {
  const runner = options.runner ?? defaultGitHubRunner;
  const parsed = parseGitHubRepoRef(options.repo);
  const chosenParent = options.parentFolder?.trim();
  const parentInput = chosenParent || options.devRoot;
  if (!parentInput) {
    throw new GitHubError("No projects folder is set. Choose one in Settings → Projects, or give a parent folder.", 400, "invalid_parent");
  }
  // The projects folder is a setting, so it may not exist yet; a parent a person typed must.
  if (!chosenParent && isAbsolute(parentInput)) await mkdir(parentInput, { recursive: true });
  await verifyParentDirectory(parentInput);
  const projectName = validateFolderName(options.name?.trim() || parsed.defaultName);
  const destination = join(parentInput, projectName);
  const initialize = emptyProjectList;

  // Check registry identity conflicts before touching disk.
  await options.writer.rmw((list) => {
    checkScaffoldIdentity(list, projectName, destination);
    return { list, result: undefined, skipWrite: true };
  }, { operation: "clone-check", initialize });

  if (await pathStat(destination)) {
    throw new GitHubError(`Destination folder already exists: ${destination}`, 409, "destination_exists");
  }

  let createdByClone = false;
  try {
    let cloneResult: GitHubCommandResult;
    if (parsed.preferGh) {
      cloneResult = await runner("gh", ["repo", "clone", parsed.cloneTarget, destination], {
        cwd: parentInput,
        timeoutMs: CLONE_TIMEOUT_MS,
      });
      if (cloneResult.enoent) {
        cloneResult = await runner("git", ["clone", "--", parsed.cloneUrl, destination], {
          cwd: parentInput,
          timeoutMs: CLONE_TIMEOUT_MS,
        });
      }
    } else {
      cloneResult = await runner("git", ["clone", "--", parsed.cloneUrl, destination], {
        cwd: parentInput,
        timeoutMs: CLONE_TIMEOUT_MS,
      });
    }
    createdByClone = Boolean(await pathStat(destination));

    if (cloneResult.enoent) {
      throw new GitHubError("Neither GitHub CLI (gh) nor git was found on this computer.", 503, "git_not_installed");
    }
    if (cloneResult.timedOut) {
      throw new GitHubError("Cloning the repository timed out.", 504, "clone_timeout");
    }
    if (cloneResult.exitCode !== 0) {
      const detail = firstLine(cloneResult.stderr) || firstLine(cloneResult.stdout) || "Repository clone failed.";
      throw new GitHubError(detail, 400, "clone_failed");
    }
    if (!createdByClone) {
      throw new GitHubError("Clone completed without creating the destination folder.", 500, "clone_missing_folder");
    }

    await seedCheckout(projectName, destination, options.git, options.starterDocuments ?? []);

    const entry = await options.writer.rmw((list) => {
      const timestamp = new Date(options.now()).toISOString();
      const { entry: nextEntry, existing } = buildRegisteredProjectEntry(list, projectName, destination, timestamp);
      if (existing) list[list.indexOf(existing)] = nextEntry;
      else list.push(nextEntry);
      return { list, result: nextEntry, afterCommit: async () => { createdByClone = false; } };
    }, { operation: "clone-register", initialize });

    return entry;
  } catch (error) {
    if (createdByClone) {
      try {
        await options.writer.rmw(async (list) => {
          if (!list.some((row) => normalizeFolder(row.folder) === normalizeFolder(destination))) {
            await rm(destination, { recursive: true, force: true });
          }
          return { list, result: undefined, skipWrite: true };
        }, { initialize });
      } catch (cleanupError) {
        const baseMsg = error instanceof Error ? error.message : String(error);
        const cleanMsg = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
        throw new GitHubError(`${baseMsg}; cleanup failed: ${cleanMsg}`, 500, "clone_cleanup_failed");
      }
    }
    throw error;
  }
}

export async function inspectProjectRemote(
  folder: string,
  runner: GitHubCommandRunner = defaultGitHubRunner,
): Promise<GitHubRemoteInfo> {
  if (!isAbsolute(folder)) {
    throw new GitHubError("Project folder must be an absolute path.", 400, "invalid_folder");
  }
  const stat = await pathStat(folder);
  if (!stat?.isDirectory()) {
    throw new GitHubError(`Project folder does not exist: ${folder}`, 404, "folder_not_found");
  }
  const result = await runner("git", ["remote", "get-url", "origin"], {
    cwd: folder,
    timeoutMs: STATUS_TIMEOUT_MS,
  });
  if (result.exitCode !== 0) {
    return { hasOrigin: false };
  }
  const remoteUrl = firstLine(result.stdout);
  if (!remoteUrl) return { hasOrigin: false };
  let nameWithOwner: string | undefined;
  try {
    nameWithOwner = parseGitHubRepoRef(remoteUrl).nameWithOwner;
  } catch {
    nameWithOwner = undefined;
  }
  return {
    hasOrigin: true,
    remoteUrl,
    ...(nameWithOwner ? { nameWithOwner } : {}),
  };
}

/** Why a first push was refused, in a sentence. Git's first line only names the address. */
function pushRefusal(result: GitHubCommandResult): string {
  const said = `${result.stderr}\n${result.stdout}`;
  if (result.timedOut) return "Pushing the project to that repository timed out, so it was not linked.";
  if (/\[rejected\]/.test(said)) return "That repository already has commits this project does not have, so it was not linked. Use an empty repository, or clone that one instead.";
  const line = said.split(/\r?\n/).map((text) => text.trim()).find((text) => /^(?:fatal|error|remote): /i.test(text)) ?? firstLine(said);
  return `The project could not be pushed to that repository, so it was not linked${line ? `: ${line}` : "."}`;
}

export interface LinkProjectRemoteOptions {
  readonly folder: string;
  readonly mode: "create" | "link";
  readonly visibility?: "private" | "public" | undefined;
  readonly name?: string | undefined;
  readonly remoteUrl?: string | undefined;
  readonly push?: boolean | undefined;
  readonly runner?: GitHubCommandRunner | undefined;
}

export async function linkProjectRemote(options: LinkProjectRemoteOptions): Promise<GitHubLinkRemoteResponse> {
  const runner = options.runner ?? defaultGitHubRunner;
  if (!isAbsolute(options.folder)) {
    throw new GitHubError("Project folder must be an absolute path.", 400, "invalid_folder");
  }
  const stat = await pathStat(options.folder);
  if (!stat?.isDirectory()) {
    throw new GitHubError(`Project folder does not exist: ${options.folder}`, 404, "folder_not_found");
  }
  const gitCheck = await runner("git", ["rev-parse", "--git-dir"], {
    cwd: options.folder,
    timeoutMs: STATUS_TIMEOUT_MS,
  });
  if (gitCheck.exitCode !== 0) {
    throw new GitHubError("Folder is not a Git repository.", 400, "not_a_git_repo");
  }
  const existing = await inspectProjectRemote(options.folder, runner);
  if (existing.hasOrigin) {
    throw new GitHubError("Project already has an origin remote configured.", 409, "origin_exists");
  }

  if (options.mode === "create") {
    const repoName = validateFolderName(options.name?.trim() || basename(options.folder));
    const visibilityFlag = options.visibility === "public" ? "--public" : "--private";
    const createResult = await runner(
      "gh",
      ["repo", "create", repoName, visibilityFlag, "--source", options.folder, "--remote", "origin", "--push"],
      { cwd: options.folder, timeoutMs: CLONE_TIMEOUT_MS },
    );
    if (createResult.enoent) {
      throw new GitHubError("GitHub CLI (gh) was not found on this computer.", 503, "gh_not_installed");
    }
    if (createResult.timedOut) {
      throw new GitHubError("Creating the GitHub repository timed out.", 504, "gh_timeout");
    }
    if (createResult.exitCode !== 0) {
      const detail = firstLine(createResult.stderr) || firstLine(createResult.stdout) || "Could not create GitHub repository.";
      throw new GitHubError(detail, 400, "gh_create_failed");
    }
    const after = await inspectProjectRemote(options.folder, runner);
    return {
      ok: true,
      ...(after.remoteUrl ? { remoteUrl: after.remoteUrl } : {}),
      ...(after.nameWithOwner ? { nameWithOwner: after.nameWithOwner } : {}),
    };
  }

  if (!options.remoteUrl || !options.remoteUrl.trim()) {
    throw new GitHubError("A remote URL or owner/repo is required.", 400, "invalid_remote");
  }
  const parsed = parseGitHubRepoRef(options.remoteUrl);
  const addResult = await runner("git", ["remote", "add", "origin", "--", parsed.cloneUrl], {
    cwd: options.folder,
    timeoutMs: STATUS_TIMEOUT_MS,
  });
  if (addResult.exitCode !== 0) {
    const detail = firstLine(addResult.stderr) || firstLine(addResult.stdout) || "Could not add origin remote.";
    throw new GitHubError(detail, 400, "git_remote_add_failed");
  }

  if (options.push === true) {
    const pushResult = await runner("git", ["push", "-u", "origin", "HEAD"], {
      cwd: options.folder,
      timeoutMs: CLONE_TIMEOUT_MS,
    });
    if (pushResult.exitCode !== 0) {
      // The link is taken back: a project with a remote that holds none of it cannot open a pull request,
      // and would be refused here as one that already has an origin.
      await runner("git", ["remote", "remove", "origin"], { cwd: options.folder, timeoutMs: STATUS_TIMEOUT_MS });
      throw new GitHubError(pushRefusal(pushResult), 400, "git_push_failed");
    }
  }

  return {
    ok: true,
    remoteUrl: parsed.cloneUrl,
    ...(parsed.nameWithOwner ? { nameWithOwner: parsed.nameWithOwner } : {}),
  };
}
