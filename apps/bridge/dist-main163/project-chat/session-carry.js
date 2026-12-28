import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
/**
 * Makes a Claude Code session started under one account's home resumable under another's, by copying its
 * saved transcript across. Claude keeps a session as `<home>/projects/<folder name>/<session id>.jsonl`
 * (with a folder of the same name beside it for what its subagents wrote) and `--resume <id>` looks only in
 * the home it was started with; the file itself names no account. A session that failed on a refused
 * request resumes too, and then holds the request and everything done before the refusal.
 *
 * Returns false when there is nothing to carry or the copy fails; the caller then starts a new session and
 * hands it the conversation instead. Nothing is removed from the home it came from.
 */
export function carryClaudeSession(sessionId, fromHome, toHome, cwd) {
    // The id becomes a file name: only what Claude itself uses for one.
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/.test(sessionId) || fromHome === toHome)
        return false;
    try {
        const projects = join(fromHome, "projects");
        const file = `${sessionId}.jsonl`;
        // Claude names the folder after the working directory with every other character turned into "-".
        const expected = cwd.replace(/[^A-Za-z0-9]/g, "-");
        const folder = existsSync(join(projects, expected, file))
            ? expected
            : readdirSync(projects).find((name) => existsSync(join(projects, name, file)));
        if (!folder)
            return false;
        const target = join(toHome, "projects", folder);
        mkdirSync(target, { recursive: true });
        copyFileSync(join(projects, folder, file), join(target, file));
        const side = join(projects, folder, sessionId);
        if (existsSync(side) && statSync(side).isDirectory())
            cpSync(side, join(target, sessionId), { recursive: true });
        return true;
    }
    catch {
        return false;
    }
}
//# sourceMappingURL=session-carry.js.map