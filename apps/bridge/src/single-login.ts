import { lstat, readFile } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join } from "node:path";

import { isRealFile } from "./account-enrollment.js";
import { museSettingsPath } from "./live-harness-models.js";
import { acpExecutable, type AcpCli } from "./project-chat/acp.js";

export interface SingleLoginStatus {
  provider: AcpCli;
  installed: boolean;
  authentication: "configured" | "missing" | "unknown";
}

function installed(provider: AcpCli, env: NodeJS.ProcessEnv): boolean {
  const exe = acpExecutable(provider, env);
  if (isAbsolute(exe)) return isRealFile(exe);
  const names = process.platform === "win32" ? [exe + ".exe"] : [exe];
  return (env.PATH ?? "").split(delimiter).some((dir) =>
    isAbsolute(dir) && names.some((name) => isRealFile(join(dir, name))),
  );
}

// CLI-owned state is evidence of configuration only. Never return values or assume a token is live.
function hasCredential(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== "object" || depth > 6) return false;
  return Object.entries(value).some(([field, child]) =>
    (typeof child === "string" && child.trim() !== "" &&
      /^(?:api_?key|key|token|access|refresh|access_?token|refresh_?token)$/i.test(field)) ||
    hasCredential(child, depth + 1),
  );
}

async function authentication(path: string): Promise<SingleLoginStatus["authentication"]> {
  try {
    const file = await lstat(path);
    if (!file.isFile() || file.size > 1024 * 1024) return "unknown";
    const data: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data)) return "unknown";
    if (hasCredential(data)) return "configured";
    return Object.keys(data).length === 0 ? "missing" : "unknown";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unknown";
  }
}

export function singleLoginStatuses(
  env: NodeJS.ProcessEnv = process.env,
  isInstalled: typeof installed = installed,
): Promise<SingleLoginStatus[]> {
  const home = env.USERPROFILE || env.HOME;
  const files: Record<AcpCli, string | undefined> = {
    opencode: home && join(home, ".local", "share", "opencode", "auth.json"),
    grok: home && join(home, ".grok", "auth.json"),
    antigravity: home && join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
    muse: (env.XDG_CONFIG_HOME || home) && join(dirname(museSettingsPath(env)), "auth.json"),
  };
  return Promise.all((Object.keys(files) as AcpCli[]).map(async (provider): Promise<SingleLoginStatus> => {
    const path = files[provider];
    return {
      provider,
      installed: isInstalled(provider, env),
      authentication: path ? await authentication(path) : "unknown",
    };
  }));
}
