import { originRepo, runGit } from "../sessions/worktree.js";
/** How long an answer from `origin` is used before it is asked again, when nothing asks for a fresh one. */
export const BASE_MAX_AGE_MS = 60_000;
const ASK_TIMEOUT_MS = 15_000;
const FETCH_TIMEOUT_MS = 120_000;
const COMMIT_ID = /^[0-9a-f]{40,64}$/;
export class ReviewBaseReader {
    git;
    now;
    answers = new Map();
    asking = new Map();
    /** The last commit `origin` gave for a branch, kept for when it cannot be reached. */
    lastKnown = new Map();
    /** Task heads whose merges were already looked up on a fresh answer. */
    mergesSeen = new Map();
    /** The copies each answer's commit was seen in: it is looked for once per answer, not once per read. */
    seenIn = new WeakMap();
    /** Per copy, the newest merge between a base commit and a head commit. Both are commits, so it holds for
     *  as long as they are the two asked about. */
    newestMerge = new Map();
    constructor(git = () => runGit, now = Date.now) {
        this.git = git;
        this.now = now;
    }
    /** The base of a task's review; null when nothing is known to compare with. `head` is the commit the
     *  caller has just read the copy's HEAD at, when it has: what follows from it and the base alone is then
     *  not asked for again while both stay the same. */
    async read(task, opts = {}) {
        const first = await this.resolve(task, Boolean(opts.fresh));
        if (opts.fresh || !first?.confirmed)
            return first;
        // The base may have moved on and been merged into the task since `origin` was last asked. Compared with
        // the older commit, what the merge brought in would look like the task's own work.
        const git = this.git();
        const range = COMMIT_ID.test(first.ref) && COMMIT_ID.test(opts.head ?? "") ? `${first.ref}..${opts.head}` : "";
        const known = range ? this.newestMerge.get(task.folder) : undefined;
        let merge;
        if (known && known.range === range) {
            merge = known.merge;
        }
        else {
            // Asked of the commit the caller read HEAD at, when it said: the answer is then that commit's for good.
            const merges = await git(["rev-list", "--merges", "--first-parent", "--max-count=1", range || `${first.ref}..HEAD`], task.folder, ASK_TIMEOUT_MS).catch(() => null);
            merge = merges?.code === 0 ? merges.stdout.trim() : "";
            if (range && merges?.code === 0) {
                this.newestMerge.delete(task.folder);
                if (this.newestMerge.size >= 256)
                    this.newestMerge.delete(this.newestMerge.keys().next().value);
                this.newestMerge.set(task.folder, { range, merge });
            }
        }
        if (!merge || this.mergesSeen.get(task.folder) === merge)
            return first;
        if (this.mergesSeen.size >= 256)
            this.mergesSeen.delete(this.mergesSeen.keys().next().value);
        this.mergesSeen.set(task.folder, merge);
        return this.resolve(task, true);
    }
    async resolve(task, fresh) {
        const git = this.git();
        const wanted = task.pr?.base?.trim() || task.baseBranch?.trim() || "";
        const key = `${task.root}\u0000${wanted}`;
        let answer = await this.ask(task, wanted, key, fresh);
        // A pull request goes into a branch `origin` has. Not finding it means the wrong place was asked.
        if (answer.kind === "local" && task.pr)
            answer = { kind: "unreachable" };
        if (answer.kind === "found" && await this.haveCommit(task, answer, git)) {
            this.lastKnown.set(key, { branch: answer.branch, sha: answer.sha });
            return { ref: answer.sha, name: `origin/${answer.branch}`, confirmed: sameRepository(answer.address, task.pr?.url) };
        }
        if (answer.kind === "local" && wanted) {
            const ref = `refs/heads/${wanted}`;
            const tip = await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], task.folder, ASK_TIMEOUT_MS).catch(() => null);
            if (tip?.code === 0 && tip.stdout.trim())
                return { ref, name: wanted, confirmed: false };
        }
        const known = this.lastKnown.get(key);
        if (known)
            return { ref: known.sha, name: `origin/${known.branch}`, confirmed: false };
        // The commit Meridian recorded when it made the task's copy. It can show too much, such as what a merge
        // of the base brought in, and never too little.
        const start = task.base?.trim();
        return start ? { ref: start, name: start.slice(0, 7), confirmed: false } : null;
    }
    async ask(task, wanted, key, fresh) {
        const saved = this.answers.get(key);
        if (!fresh && saved && this.now() - saved.at < BASE_MAX_AGE_MS)
            return saved.answer;
        // A fresh read never joins a question that was asked before it: the branch may have moved since.
        const pending = fresh ? undefined : this.asking.get(key);
        if (pending)
            return pending;
        const at = this.now();
        const asked = this.askOrigin(task.root, wanted).then((answer) => {
            const newer = this.answers.get(key);
            if (!newer || newer.at <= at)
                this.answers.set(key, { at, answer });
            return answer;
        }).finally(() => { if (this.asking.get(key) === asked)
            this.asking.delete(key); });
        this.asking.set(key, asked);
        return asked;
    }
    async askOrigin(root, wanted) {
        const git = this.git();
        const remote = await git(["remote", "get-url", "origin"], root, ASK_TIMEOUT_MS).catch(() => null);
        if (!remote)
            return { kind: "unreachable" };
        const address = remote.stdout.split(/\r?\n/)[0].trim();
        if (remote.code !== 0 || !address)
            return { kind: "local" };
        const listed = await git(["ls-remote", "--symref", "origin", wanted ? `refs/heads/${wanted}` : "HEAD"], root, ASK_TIMEOUT_MS).catch(() => null);
        if (!listed || listed.code !== 0)
            return { kind: "unreachable" };
        const lines = listed.stdout.split(/\r?\n/);
        // With no branch named, the one a pull request goes into is the one `origin` calls its own default.
        const branch = wanted || lines.map((line) => /^ref: refs\/heads\/(\S+)\tHEAD$/.exec(line)?.[1]).find(Boolean) || "";
        const name = wanted ? `refs/heads/${wanted}` : "HEAD";
        const sha = lines.map((line) => line.split("\t")).find(([id, ref]) => ref === name && COMMIT_ID.test(id ?? ""))?.[0];
        if (!sha || !branch)
            return { kind: "local" };
        return { kind: "found", branch, sha, address };
    }
    /** Whether the commit is here to compare with; fetched when it is not. No local name is moved. */
    async haveCommit(task, answer, git) {
        const here = async () => (await git(["cat-file", "-e", `${answer.sha}^{commit}`], task.folder, ASK_TIMEOUT_MS).catch(() => null))?.code === 0;
        // Seen here for this very answer, which is asked for again within `BASE_MAX_AGE_MS`.
        const seen = this.seenIn.get(answer) ?? new Set();
        if (seen.has(task.folder))
            return true;
        if (await here()) {
            this.seenIn.set(answer, seen.add(task.folder));
            return true;
        }
        await git(["fetch", "--no-tags", "--no-write-fetch-head", "--refmap=", "origin", `refs/heads/${answer.branch}`], task.root, FETCH_TIMEOUT_MS).catch(() => null);
        return here();
    }
}
/** Whether `origin` is the repository the pull request is in. An address that names no host's repository (a
 *  folder, an unusual host) cannot be told apart, and is not held against the task. */
function sameRepository(address, prUrl) {
    if (!prUrl)
        return true;
    const named = (url) => originRepo(url)?.split("/").slice(-2).join("/").toLowerCase();
    const origin = named(address);
    const pull = named(prUrl.replace(/\/pull\/\d+.*$/, ""));
    return !origin || !pull || origin === pull;
}
//# sourceMappingURL=review-base.js.map