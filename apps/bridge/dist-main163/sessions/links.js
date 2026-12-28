/**
 * Links inside a folder that is about to be deleted. A task's copy is written by a model, which can put a link
 * to any folder of this computer in it, and some of what deletes a tree follows one: older versions of Git, and
 * Node when a link is of a kind it does not recognise. So every link is taken out first, never followed.
 */
import { readdir, readlink, realpath, rmdir, stat, symlink, unlink } from "node:fs/promises";
import { join } from "node:path";
/**
 * Takes out every link below `folder` but those `keep` names. `stuck` lists what could not be taken out or not
 * be looked into: with anything there, the tree must not be deleted.
 *
 * A junction to a volume by its number rather than its drive letter cannot be read, and can be reported as an
 * ordinary folder. It is known by its real location, which is not where it stands. It is not put back.
 */
export async function takeOutLinks(folder, keep = () => false) {
    const taken = [];
    const stuck = [];
    const gone = (error) => error?.code === "ENOENT";
    const visit = async (dir, real) => {
        let entries;
        try {
            entries = await readdir(dir, { withFileTypes: true });
        }
        catch (error) {
            if (!gone(error))
                stuck.push(dir);
            return;
        }
        for (const entry of entries) {
            const path = join(dir, entry.name);
            try {
                if (entry.isSymbolicLink()) {
                    if (keep(path))
                        continue;
                    const target = await readlink(path).catch(() => null);
                    // `rmdir` takes a junction away and leaves what is behind it; on a real folder it fails unless empty.
                    if (target === null) {
                        await rmdir(path);
                        continue;
                    }
                    const directory = await stat(path).then((to) => to.isDirectory(), () => false);
                    await unlink(path);
                    taken.push({ path, target, directory });
                }
                else if (entry.isDirectory()) {
                    const at = await realpath(path);
                    if (at === join(real, entry.name))
                        await visit(path, at);
                    else
                        await rmdir(path);
                }
            }
            catch (error) {
                if (!gone(error))
                    stuck.push(path);
            }
        }
    };
    try {
        await visit(folder, await realpath(folder));
    }
    catch (error) {
        if (!gone(error))
            stuck.push(folder);
    }
    return { taken, stuck };
}
/** Puts links back where they pointed, when the folder stays after all. */
export async function putLinksBack(links) {
    for (const { path, target, directory } of links) {
        await symlink(target, path, !directory ? "file" : process.platform === "win32" ? "junction" : "dir").catch(() => {
            // The task stays usable without it; a shared folder is linked again by task preparation.
        });
    }
}
/** Whether `folder`/`rel` really is there, with no link on the way: not one that says it is a folder either. */
export async function standsInside(folder, rel) {
    try {
        const path = join(folder, rel);
        return await realpath(path) === join(await realpath(folder), rel);
    }
    catch {
        return false;
    }
}
//# sourceMappingURL=links.js.map