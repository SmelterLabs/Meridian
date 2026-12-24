import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

/** Every test run gets a home folder of its own, so no test writes into the profile of whoever runs it, and
 *  none reads its accounts. Git keeps the person's name and settings. */
export default function setup(): (() => void) | void {
  if (process.env.MERIDIAN_TEST_HOME) return;
  const git = join(homedir(), ".gitconfig");
  const home = mkdtempSync(join(tmpdir(), "meridian-test-home-"));
  if (existsSync(git)) copyFileSync(git, join(home, ".gitconfig"));
  if (process.platform === "win32") mkdirSync(join(home, "AppData", "Local"), { recursive: true });
  Object.assign(process.env, { MERIDIAN_TEST_HOME: home, HOME: home, USERPROFILE: home });
  return () => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
