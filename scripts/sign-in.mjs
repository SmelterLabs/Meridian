// `pnpm sign-in`: opens this computer's browser on Meridian, signed in with the one-time code from the data
// folder. `--print` shows the code instead, to type on a phone or in another browser.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const base = process.env.MERIDIAN_APP_DATA?.trim() ||
  join(process.env.APPDATA?.trim() || ".", "com.smelterlabs.meridian");
let code = "";
try {
  code = readFileSync(join(base, "sign-in-code.txt"), "utf8").split("\n")[0].trim();
} catch {
  // Said below.
}
if (!/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code)) {
  console.error("No sign-in code was found. Start Meridian first, then run this again.");
  process.exit(1);
}
if (process.argv.includes("--print")) {
  console.log(code);
} else {
  const url = `http://127.0.0.1:${process.env.MERIDIAN_BRIDGE_PORT?.trim() || "8740"}/#sign-in=${code}`;
  const [command, args] = process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]] : [process.platform === "darwin" ? "open" : "xdg-open", [url]];
  spawn(command, args, { stdio: "ignore", detached: true }).unref();
  console.log("Meridian is opening in your browser.");
}
