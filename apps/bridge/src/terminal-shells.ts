import { readFileSync } from "node:fs";
import type { ProjectSettings } from "../../../shared/contracts/project-settings.js";

// The picker, settings validator and CLI update safety check must agree on shell IDs.
const labels = JSON.parse(readFileSync(new URL("../../../shared/terminal-shells.json", import.meta.url), "utf8"));
export const terminalShells = Object.keys(labels);

export function isTerminalShell(value: unknown): value is NonNullable<ProjectSettings["terminalShell"]> {
  return typeof value === "string" && terminalShells.includes(value);
}
