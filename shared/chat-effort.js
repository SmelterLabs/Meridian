/** The same resolution for a row click, an old session, and a new driver. Never round a level. */
export function chatEffort(model, wanted) {
  if (model?.variantEffort) return model.variantEffort;
  const levels = model?.efforts ?? [];
  if (wanted && levels.includes(wanted)) return wanted;
  if (levels.includes("medium")) return "medium";
  return levels.includes("default") ? "default" : undefined;
}
