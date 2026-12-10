/** One-time migration within Meridian's own origin; Atlas runs on another origin. */
export function migrateMeridianStorage(storage: Storage): void {
  const marker = "meridian.storage-migration.v1";
  if (storage.getItem(marker) === "done") return;
  const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i))
    .filter((key): key is string => key !== null && key.startsWith("atlas."));
  for (const key of keys) {
    // Bootstrap the independently owned service token; never inherit Atlas's token.
    if (key === "atlas.daemon.token") continue;
    const target = `meridian.${key.slice("atlas.".length)}`;
    const value = storage.getItem(key);
    if (value !== null && storage.getItem(target) === null) storage.setItem(target, value);
  }
  storage.setItem(marker, "done");
}
