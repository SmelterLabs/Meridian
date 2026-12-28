/**
 * An install that was in use before a setting existed keeps what it did, saved as its settings. That is decided
 * at the first start of a version that has the settings, and only then: at its second start a new install has
 * projects too, and looks just like an earlier one.
 */
import { statSync } from "node:fs";
import { join } from "node:path";
import { replaceFileAtomicSync } from "./atomic-file.js";
const MARKER = "earlier-settings-decided.json";
/** False only when the file is known not to be there. One that cannot be looked at counts as there. */
export function mayExist(path) {
    try {
        statSync(path);
        return true;
    }
    catch (error) {
        return error.code !== "ENOENT";
    }
}
/** Runs `decide` at the first start for this data folder, and never again. */
export function decideOnce(appDataDir, decide) {
    const marker = join(appDataDir, MARKER);
    if (mayExist(marker))
        return false;
    decide();
    replaceFileAtomicSync(marker, `${JSON.stringify({ decidedAt: new Date().toISOString() })}\n`, { ensureDir: true });
    return true;
}
//# sourceMappingURL=earlier-install.js.map