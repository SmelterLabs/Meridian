import { accessSync, constants, lstatSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
/** The full folders on PATH. An entry that is not a full path is left out: it would be read from whatever
 *  folder the program is started in. */
function pathFolders(env) {
    // A copied environment on Windows has the name in the case it was written in ("Path").
    const key = process.platform === "win32"
        ? Object.keys(env).filter((name) => name.toUpperCase() === "PATH").sort()[0] ?? "PATH"
        : "PATH";
    return (env[key] ?? process.env.PATH ?? "").split(delimiter)
        .map((entry) => entry.trim().replace(/^"|"$/g, ""))
        .filter((entry) => isAbsolute(entry));
}
function isProgram(path) {
    try {
        accessSync(path, constants.X_OK);
        // Not `stat`: Windows will not follow a Microsoft Store app's alias, which can be started all the same.
        return !lstatSync(path).isDirectory();
    }
    catch {
        return false;
    }
}
/** The full path to start a program by, for one that runs in a project's folder or a task's copy.
 *
 *  Started by its bare name on Windows, a program is looked for in the folder it is to run in before PATH,
 *  so a `git.exe` at the top of a cloned repository would run in place of Git. Here a name is looked for on
 *  PATH only, as `.com` and then `.exe` on Windows, which is what Node itself tries. A name PATH does not
 *  have is answered with a path in Node's own folder, so that the start fails with ENOENT, as it does for
 *  any missing program, and never falls back to the project's folder. */
export function programPath(name, env = process.env) {
    if (basename(name) !== name)
        return resolve(name);
    const files = process.platform === "win32" ? [`${name}.com`, `${name}.exe`] : [name];
    for (const folder of pathFolders(env)) {
        for (const file of files) {
            const program = resolve(folder, file);
            if (isProgram(program))
                return program;
        }
    }
    return join(dirname(process.execPath), name);
}
//# sourceMappingURL=program-path.js.map