import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
const record = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const only = (value, keys) => Object.keys(value).every((key) => keys.includes(key));
const count = (value) => Number.isSafeInteger(value) && Number(value) >= 0;
const strings = (value) => Array.isArray(value) && value.every((item) => typeof item === "string");
// Impeccable's PostToolUse hook writes this v1 cache. Its sibling config.json can contain deliberate
// project suppressions. It has no exemption here, even when it accompanies a genuine cache.
function hookCache(value) {
    if (!record(value) || !only(value, ["version", "sessions"]) || value.version !== 1 || !record(value.sessions))
        return false;
    return Object.values(value.sessions).every((session) => {
        if (!record(session) || !only(session, ["updatedAt", "files", "footerShown"]) ||
            !count(session.updatedAt) || !record(session.files) ||
            (session.footerShown !== undefined && typeof session.footerShown !== "boolean"))
            return false;
        return Object.values(session.files).every((file) => {
            if (!record(file) || !only(file, ["editCount", "findings", "cleanAcked", "stopBaseline"]) ||
                !count(file.editCount) || !strings(file.findings) ||
                (file.cleanAcked !== undefined && typeof file.cleanAcked !== "boolean"))
                return false;
            const baseline = file.stopBaseline;
            return baseline === undefined || (record(baseline) && only(baseline, ["version", "engine", "counts"]) &&
                baseline.version === 1 && typeof baseline.engine === "string" && record(baseline.counts) &&
                Object.values(baseline.counts).every(count));
        });
    });
}
// Exact stock metadata from pytest and Ruff, normalized to LF. A cache README can also be edited.
const metadata = new Map([
    [".pytest_cache/.gitignore", "3ed731b65d06150c138e2dadb0be0697550888a6b47eb8c45ecc9adba8b8e9bd"],
    [".pytest_cache/CACHEDIR.TAG", "37dc88ef9a0abeddbe81053a6dd8fdfb13afb613045ea1eb4a5c815a74a3bde4"],
    [".pytest_cache/README.md", "73fd6fccdd802c419a6b2d983d6c3173b7da97558ac4b589edec2dfe443db9ad"],
    [".ruff_cache/.gitignore", "9e3a60f1e6ec4ae60215c11d54b171392745ec25e9dded433d5bd921363af316"],
    [".ruff_cache/CACHEDIR.TAG", "5953156d7e0c564a427251316eaf26f8870e6483ae2197f916b630e4f93e31ae"],
]);
/** Called only for regular files under real directories. Match complete path components, even when
 *  git collapsed a parent. Unknown versions, extra fields, unreadable and oversized files stay put. */
export async function generatedToolFile(folder, rel) {
    const match = /(?:^|\/)(\.(?:impeccable|pytest_cache|ruff_cache)\/[^\n]+)$/.exec(rel);
    if (!match)
        return false;
    const key = match[1];
    const expected = metadata.get(key);
    const hook = key === ".impeccable/hook.cache.json";
    const pytest = /^\.pytest_cache\/v\/cache\/(nodeids|lastfailed|stepwise)$/.exec(key);
    const ruff = /^\.ruff_cache\/\d+\.\d+\.\d+\/\d{1,20}$/.test(key);
    if (!expected && !hook && !pytest && !ruff)
        return false;
    try {
        const path = join(folder, rel);
        const stat = await lstat(path);
        if (!stat.isFile() || stat.size > 2 * 1024 * 1024)
            return false;
        const bytes = await readFile(path);
        // Ruff's binary cache starts with the absolute source root followed by NUL padding.
        if (ruff)
            return bytes.indexOf(0) > 0 && bytes.includes(Buffer.from([0, 0, 0, 0])) &&
                bytes.subarray(0, bytes.indexOf(0)).toString().startsWith(folder);
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        if (expected)
            return createHash("sha256").update(text.replace(/\r\n/g, "\n")).digest("hex") === expected;
        const value = JSON.parse(text);
        if (hook)
            return hookCache(value);
        if (pytest?.[1] === "lastfailed")
            return record(value) && Object.values(value).every((v) => v === true);
        return strings(value);
    }
    catch {
        return false;
    }
}
//# sourceMappingURL=generated-files.js.map