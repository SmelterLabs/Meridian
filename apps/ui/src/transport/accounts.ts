import { loadAccountServiceTruth } from "../settings/accountClient";
import type { AccountOption } from "../mc/accountChoice";
import type { AccountPolicyLite } from "../mc/launchRoster";

export type AccountOptionsTruth = {
  readonly accounts: AccountOption[];
  readonly policy: AccountPolicyLite;
};

/**
 * GET /accounts reduced to what the pickers, titles and launch resolution
 * need — the account list AND the policy's per-provider primary. The full
 * policy client stays in settings/accountClient; this is the rail's poll.
 */
export async function loadAccountOptions(options: { timeoutMs?: number } = {}): Promise<AccountOptionsTruth> {
  const truth = await loadAccountServiceTruth(options);
  return {
    accounts: truth.accounts.map((account) => ({
      id: account.id,
      label: account.label,
      provider: account.provider,
    })),
    policy: {
      policies: truth.policy.policies.map((entry) => ({
        provider: entry.provider,
        primary: truth.launchAccounts?.[entry.provider] ?? entry.primary,
        fallbackOrder: [...entry.fallbackOrder],
        automaticFallback: entry.automaticFallback,
      })),
    },
  };
}
