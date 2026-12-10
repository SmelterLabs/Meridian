import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const SLOW_FIXTURE_TIMEOUT_MS = 60_000;

export const fixtureGitEnv = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !/^GIT_/iu.test(name)),
);

export function runFixtureGit(args: string[], cwd?: string) {
  return spawnSync("git", args, {
    ...(cwd === undefined ? {} : { cwd }),
    encoding: "utf8",
    env: fixtureGitEnv,
    windowsHide: true,
  });
}

export async function prepareRepositoryTemplate(prefix: string, seed: (folder: string) => Promise<void>): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), prefix));
  try {
    await seed(folder);
    return folder;
  } catch (error) {
    await removeTestDirectory(folder);
    throw error;
  }
}

/** Clean up a disposable path created by the test, leaving product assertions separate. */
export async function removeTestDirectory(folder: string): Promise<void> {
  try {
    await rm(folder, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.warn(`[fixture cleanup] Left ${folder}: ${detail.replace(/\s+/gu, " ")}`);
  }
}
