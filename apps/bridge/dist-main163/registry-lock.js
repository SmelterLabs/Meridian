import { link, readFile, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
/** Atomically publish owner metadata across Bridge writers and older Runtime builds. */
export async function withRegistryLock(registryPath, run, { waitMs = 3_000 } = {}) {
    const lockPath = `${registryPath}.lock`;
    const nonce = randomUUID();
    const staged = `${lockPath}.owner-${nonce}`;
    const metadata = JSON.stringify({
        version: 1, pid: process.pid, nonce,
        process_started_at: new Date(Date.now() - process.uptime() * 1000).toISOString(),
        acquired_at: new Date().toISOString(), executable: basename(process.execPath), host: hostname(),
    });
    await writeFile(staged, metadata, { flag: "wx" });
    let owned = false;
    try {
        const deadline = Date.now() + waitMs;
        while (!owned) {
            try {
                await link(staged, lockPath);
                owned = true;
            }
            catch (error) {
                if (error.code !== "EEXIST")
                    throw error;
                // Preserve a live or ambiguous owner's lock, including during a rolling upgrade.
                if (Date.now() >= deadline)
                    throw new Error("Project registry is busy; retry after its current writer finishes.");
                await delay(25);
            }
        }
        return await run();
    }
    finally {
        if (owned) {
            const current = await readFile(lockPath, "utf8").catch(() => "");
            if (current === metadata)
                await unlink(lockPath);
        }
        await unlink(staged).catch(() => { });
    }
}
//# sourceMappingURL=registry-lock.js.map