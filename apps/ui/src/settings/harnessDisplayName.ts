import { CHAT_HARNESSES, isChatHarness, type ChatHarness } from "./harnessTypes";

/**
 * Display name shared by chat tiles and controls that select a chat harness.
 *
 * Reads the canonical registry (86akkupvu), so a harness added there is named
 * correctly here with no edit — the Muse rework (86akke6y6) had to add a branch
 * by hand and, until it did, every Muse tile header read "Claude".
 *
 * An unknown harness is TITLE-CASED, never defaulted to a real harness's name:
 * rendering "Claude" for something that is not Claude is a lie the rail, the
 * roster dialog and seat presentation each had to hand-guard against with their
 * own enumeration. Those guards are gone; this is the single rule. An empty or
 * missing harness stays empty — nothing was set, so nothing is claimed.
 */
export function harnessDisplayName(
  harness: ChatHarness | string | undefined,
): string {
  const raw = String(harness ?? "").trim();
  if (isChatHarness(raw)) return CHAT_HARNESSES[raw].label;
  if (!raw) return "";
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}
