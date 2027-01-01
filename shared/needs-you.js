// @ts-check
/**
 * When a task arrives in "Needs you". One answer for the sound an open page makes and the notification the
 * Bridge sends. Whether a task needs the person is `taskTurn`'s to say; this only compares two readings.
 *
 * A task seen for the first time sets its baseline and is not an arrival; one that was in another state and now
 * needs the person is; staying and leaving are not. `seen` is brought up to date with `states`, and forgets
 * what is no longer listed.
 * @param {Map<string, boolean>} seen @param {ReadonlyMap<string, boolean>} states
 * @returns {string[]} the keys that arrived
 */
export function needsYouArrivals(seen, states) {
  const arrived = [];
  for (const [key, needsYou] of states) {
    if (needsYou && seen.get(key) === false) arrived.push(key);
    seen.set(key, needsYou);
  }
  for (const key of seen.keys()) {
    if (!states.has(key)) seen.delete(key);
  }
  return arrived;
}
