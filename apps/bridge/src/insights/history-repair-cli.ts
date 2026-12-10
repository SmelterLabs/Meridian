import { fileURLToPath } from "node:url";
import path from "node:path";
import { previewHistoricalRepair, dryRunHistoricalRepair, publishHistoricalRepair, recoverHistoricalRepair, rollbackHistoricalRepair,
  type RepairInputs, type PublicationInputs } from "./history-repair.js";

const REASONS = new Set(["unsafe_destination", "missing_input", "size_limit", "input_changed", "malformed_input",
  "malformed_registry", "seat_fill_unsupported", "malformed_checkpoint_inventory", "invalid_manifest", "stale_review",
  "preservation_failed", "invalid_publication", "invalid_attempt", "backup_changed", "rollback_progressed", "invalid_arguments"]);
/** Local explicit-input CLI only. Errors never forward Node/provider messages or selected paths. */
export async function runHistoryRepairCli(args: readonly string[]): Promise<unknown> {
  let command = "dry-run", offset = 0;
  if (args[0] && !args[0].startsWith("--")) { command = args[0]; offset = 1; }
  const options = new Map<string, string>();
  const allowed = new Set(["root", "source", "registry", "candidate", "manifest", "backup", "publication", "attempt", "mode"]);
  for (let index = offset; index < args.length; index += 2) {
    const key = args[index]?.replace(/^--/, ""), value = args[index + 1];
    if (!key || !args[index]?.startsWith("--") || !allowed.has(key) || !value || value.startsWith("--") || options.has(key)) throw new Error("invalid_arguments");
    options.set(key, value);
  }
  const required = (key: string): string => {
    const value = options.get(key);
    if (!value) throw new Error("invalid_arguments");
    return value;
  };
  const snapshot = { root: required("root"), source: required("source"), registry: required("registry") };
  if (options.has("mode") && options.get("mode") !== "project-only") throw new Error("seat_fill_unsupported");
  if (command === "dry-run") {
    if (options.has("candidate") !== options.has("manifest")) throw new Error("invalid_arguments");
    const result = options.has("candidate") ? dryRunHistoricalRepair({ ...snapshot, candidate: required("candidate"), manifest: required("manifest") })
      : previewHistoricalRepair(snapshot);
    return { schema: result.schema, projection: result.projection, sourceHash: result.sourceHash, candidateHash: result.candidateHash,
      counts: result.counts, validated: result.validated };
  }
  const input: RepairInputs = { ...snapshot, candidate: required("candidate"), manifest: required("manifest") };
  const publication: PublicationInputs = { ...input, backup: required("backup"), publication: required("publication"), attempt: required("attempt") };
  if (command === "publish") { const result = await publishHistoricalRepair(publication); return { status: result.status, activeHash: result.repair.candidateHash }; }
  if (command === "rollback") { const result = await rollbackHistoricalRepair(publication); return { status: result.status, activeHash: result.backupHash }; }
  if (command === "recover") return recoverHistoricalRepair(publication);
  throw new Error("invalid_arguments");
}
export function publicHistoryError(error: unknown): { error: string } {
  return { error: error instanceof Error && REASONS.has(error.message) ? error.message : "history_operation_failed" };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.stdout.write(JSON.stringify(await runHistoryRepairCli(process.argv.slice(2))) + "\n"); }
  catch (error) { process.stderr.write(JSON.stringify(publicHistoryError(error)) + "\n"); process.exitCode = 1; }
}
