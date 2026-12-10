import type {
  GitHubCloneRequest,
  GitHubLinkRemoteRequest,
  GitHubLinkRemoteResponse,
  GitHubRemoteInfo,
  GitHubRepo,
  GitHubStatus,
} from "../../../../shared/contracts/github";
import { browserEndpoints, requestBridge } from "./http";

export interface GitHubClientOptions {
  readonly fetchImpl?: typeof fetch;
  readonly token?: string | null;
  readonly signal?: AbortSignal;
}

function githubUrl(path: string): string {
  return `${browserEndpoints().httpBase}${path}`;
}

function bridgeOpts(options: GitHubClientOptions) {
  return {
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.token !== undefined ? { token: options.token } : {}),
  };
}

export async function getGitHubStatus(options: GitHubClientOptions = {}): Promise<GitHubStatus> {
  const res = await requestBridge(
    githubUrl("/github/status"),
    { method: "GET", ...(options.signal ? { signal: options.signal } : {}) },
    bridgeOpts(options),
  );
  return (await res.json()) as GitHubStatus;
}

export async function getGitHubRepos(
  query?: string,
  options: GitHubClientOptions = {},
): Promise<GitHubRepo[]> {
  const suffix = query && query.trim() ? `?q=${encodeURIComponent(query.trim())}` : "";
  const res = await requestBridge(
    githubUrl(`/github/repos${suffix}`),
    { method: "GET", ...(options.signal ? { signal: options.signal } : {}) },
    bridgeOpts(options),
  );
  const body = (await res.json()) as { repos?: GitHubRepo[] };
  return Array.isArray(body?.repos) ? body.repos : [];
}

export async function cloneGitHubRepo(
  input: GitHubCloneRequest,
  options: GitHubClientOptions = {},
): Promise<{ key: string; name: string; folder: string }> {
  const res = await requestBridge(
    githubUrl("/github/clone"),
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Meridian-Client": "cockpit",
      },
      body: JSON.stringify(input),
      ...(options.signal ? { signal: options.signal } : {}),
    },
    bridgeOpts(options),
  );
  return (await res.json()) as { key: string; name: string; folder: string };
}

export async function getProjectRemote(
  folder: string,
  options: GitHubClientOptions = {},
): Promise<GitHubRemoteInfo> {
  const res = await requestBridge(
    githubUrl(`/github/remote?folder=${encodeURIComponent(folder)}`),
    { method: "GET", ...(options.signal ? { signal: options.signal } : {}) },
    bridgeOpts(options),
  );
  return (await res.json()) as GitHubRemoteInfo;
}

export async function linkProjectRemote(
  input: GitHubLinkRemoteRequest,
  options: GitHubClientOptions = {},
): Promise<GitHubLinkRemoteResponse> {
  const res = await requestBridge(
    githubUrl("/github/link-remote"),
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Meridian-Client": "cockpit",
      },
      body: JSON.stringify(input),
      ...(options.signal ? { signal: options.signal } : {}),
    },
    bridgeOpts(options),
  );
  return (await res.json()) as GitHubLinkRemoteResponse;
}
