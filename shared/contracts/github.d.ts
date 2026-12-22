export interface GitHubStatus {
  readonly installed: boolean;
  readonly authenticated: boolean;
  readonly username?: string;
  readonly host?: string;
  readonly error?: string;
}

export interface GitHubRepo {
  readonly name: string;
  readonly nameWithOwner: string;
  readonly url: string;
  readonly isPrivate: boolean;
  readonly updatedAt: string;
  readonly description?: string;
}

export interface GitHubReposResponse {
  readonly repos: readonly GitHubRepo[];
}

export interface GitHubCloneRequest {
  readonly repo: string;
  readonly parentFolder?: string;
  readonly name?: string;
  /** Write the starter documents into the clone where they are missing. Absent: the Bridge's saved answer for existing folders. */
  readonly starterDocs?: boolean;
}

export interface GitHubRemoteInfo {
  readonly hasOrigin: boolean;
  readonly remoteUrl?: string;
  readonly nameWithOwner?: string;
}

export interface GitHubLinkRemoteRequest {
  readonly folder: string;
  readonly mode: "create" | "link";
  readonly visibility?: "private" | "public";
  readonly name?: string;
  readonly remoteUrl?: string;
  readonly push?: boolean;
}

export interface GitHubLinkRemoteResponse {
  readonly ok: true;
  readonly remoteUrl?: string;
  readonly nameWithOwner?: string;
}
