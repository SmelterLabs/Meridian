/**
 * The code a new browser signs in with. Any program on this computer, another Windows account's too, can reach
 * the Bridge's port and send whatever headers a browser would, so headers prove nothing. What only the person
 * has is this file in their own data folder, or a browser that is signed in already.
 *
 * A code works once. Then, and at every start of the Bridge, there is a new one.
 */
import { randomInt, timingSafeEqual } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
export const SIGN_IN_FILE = "sign-in-code.txt";
/** No letters or digits that are taken for one another. */
const LETTERS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const LENGTH = 8;
const TRIES = 10;
const TRIES_MS = 60_000;
const plain = (code) => code.toUpperCase().replace(/[^A-Z0-9]/g, "");
export class SignInCode {
    dataDir;
    now;
    code = "";
    wrong = [];
    constructor(dataDir, now = Date.now) {
        this.dataDir = dataDir;
        this.now = now;
        this.renew();
    }
    renew() {
        const letters = Array.from({ length: LENGTH }, () => LETTERS[randomInt(LETTERS.length)]).join("");
        this.code = `${letters.slice(0, 4)}-${letters.slice(4)}`;
        try {
            writeFileSync(join(this.dataDir, SIGN_IN_FILE), `${this.code}\n\nType this code to sign a browser in to Meridian. It works once; this file then has a new one.\n`, { mode: 0o600 });
        }
        catch {
            // A signed-in browser can still show it.
        }
    }
    current() {
        return this.code;
    }
    /** `wait`: too many wrong codes in the last minute, so none is looked at now. */
    use(given) {
        const at = this.now();
        this.wrong = this.wrong.filter((time) => at - time < TRIES_MS);
        if (this.wrong.length >= TRIES)
            return "wait";
        const [have, want] = [Buffer.from(plain(given).padEnd(LENGTH).slice(0, LENGTH + 1)), Buffer.from(plain(this.code))];
        if (have.length !== want.length || !timingSafeEqual(have, want)) {
            this.wrong.push(at);
            return "wrong";
        }
        this.renew();
        return "ok";
    }
}
//# sourceMappingURL=sign-in-code.js.map