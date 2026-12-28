import { parseTaskStep } from "../../../../shared/task-preview.js";
import { MAX_PERSISTED_MESSAGES } from "./store.js";
/** Old versions used autoTitled for manual edits too. Require independent evidence from both sides
 * of the creation, and never take a title from a branch, a command argument, or a user's brief. */
export function recoverSeriesTitles(index, read, generatedTitle, log) {
    const projects = new Set();
    for (const row of index.values()) {
        if (row.project && row.autoTitled && !row.titleProtected && !row.draft &&
            row.kind !== "project-chat" && !parseTaskStep(row.title ?? ""))
            projects.add(row.project);
    }
    const records = new Map();
    for (const [key, chat] of index) {
        const project = key.split("\0")[0];
        if (!projects.has(project) || (key !== project &&
            (chat.kind !== "project-chat" || chat.project !== project || key !== project + "\0" + chat.session)))
            continue;
        for (const message of read(key)) {
            if (message.role !== "tool" || message.status !== "completed" || !message.text.includes("spawn_task.py"))
                continue;
            for (const match of message.text.matchAll(/^Created (?:draft )?task "(.{1,120})" \(session ([\w-]+), model [^,\r\n)]+(?:, branch [^\r\n)]+)?\)\r?$/gm)) {
                const taskKey = project + "\0" + match[2];
                const row = index.get(taskKey);
                if (row?.project !== project || row.session !== match[2] || row.kind === "project-chat")
                    continue;
                const titles = records.get(taskKey) ?? new Set();
                titles.add(match[1]);
                records.set(taskKey, titles);
            }
        }
    }
    let recovered = 0;
    for (const [key, titles] of records) {
        const row = index.get(key);
        const [original] = titles;
        if (!original || row.titleProtected || row.draft || !row.autoTitled || !row.title ||
            parseTaskStep(row.title) || ![...titles].some(title => /\d+[a-z]?\/\d+\b/i.test(title)))
            continue;
        const generated = new Set();
        const history = read(key);
        // At the retention limit the first remaining user message may be a later turn.
        let inTurn = false;
        for (const message of history) {
            if (message.role === "user") {
                if (inTurn)
                    break;
                inTurn = true;
            }
            if (inTurn && message.role === "assistant") {
                const title = generatedTitle(message.text);
                if (title)
                    generated.add(title);
            }
        }
        if (titles.size !== 1 || !parseTaskStep(original) || history.length >= MAX_PERSISTED_MESSAGES ||
            history[0]?.role !== "user" || generated.size !== 1 || !generated.has(row.title)) {
            log?.("[project-chat] kept uncertain numbered title for session " + row.session);
            continue;
        }
        row.title = original;
        row.titleProtected = true;
        recovered++;
    }
    return recovered;
}
//# sourceMappingURL=recover-titles.js.map