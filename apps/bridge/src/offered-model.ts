import { legacyModelUpgrade } from "./model-defaults-policy.js";
import { compareVersions, parseModelFamily } from "./model-family.js";
import { parseProviderModel } from "./project-chat/cli-drivers.js";

/** The model a Codex Fast id is the faster, costlier service of, or null for any other id. */
export function fastModelOf(id: string): string | null {
  return id.startsWith("codex:") && id.endsWith("@fast") ? id.slice(0, -"@fast".length) : null;
}

/**
 * The offered model a saved `provider:model` id continues on: itself, the id it was retired to, or the
 * newest later version of its family on the same CLI. Undefined when the family is gone.
 */
export function offeredModel(models: readonly { readonly id: string }[], saved: string | undefined): string | undefined {
  if (!saved || models.some(m => m.id === saved)) return saved || undefined;
  // Losing the priority tier must not lose the model or opt in on another model.
  const normal = fastModelOf(saved);
  if (normal !== null) return offeredModel(models, normal);
  const parsed = parseProviderModel(saved);
  if (!parsed) return undefined;
  const upgraded = legacyModelUpgrade(parsed.provider, parsed.modelId);
  const target = parsed.provider + ":" + upgraded;
  if (models.some(m => m.id === target)) return target;
  const family = parseModelFamily(upgraded);
  if (!family) return undefined;
  let best: { id: string; version: readonly number[] } | undefined;
  for (const { id } of models) {
    if (fastModelOf(id) !== null) continue;
    const other = parseProviderModel(id);
    const candidate = other?.provider === parsed.provider ? parseModelFamily(other.modelId) : null;
    if (candidate?.family !== family.family) continue;
    if (compareVersions(candidate.version, best?.version ?? family.version) > 0) best = { id, version: candidate.version };
  }
  return best?.id;
}
