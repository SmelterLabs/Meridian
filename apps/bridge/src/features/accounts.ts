import { type IncomingMessage, type ServerResponse } from "node:http";
import { ACCOUNT_ACTION_PATHS } from "../routes-table.js";
import { signInAccount, verifyAccount } from "../account-enrollment.js";
import { PolicyValidationError } from "../account-store.js";
import { AccountApi } from "../account-api.js";
import type { AccountPolicyDocument } from "../account-types.js";
import { sendJson } from "../http-util.js";
import { CliUpdatesManager } from "../cli-updates.js";
import type { FeatureContext, FeatureRoute } from "./context.js";

function isAccountRoutePath(path: string): boolean {
  return path === "/accounts" || path.startsWith("/accounts/");
}

export function createAccounts(
  { options, config, requireAuth }: FeatureContext,
  cliUpdatesManager: CliUpdatesManager,
  onPolicySaved?: (previous: AccountPolicyDocument, next: AccountPolicyDocument) => void,
) {
  const originalRefreshIdentities = options.refreshIdentities;
  const wrappedRefreshIdentities = originalRefreshIdentities
    ? async (): Promise<void> => {
        if (cliUpdatesManager.holdsStarts()) {
          return;
        }
        cliUpdatesManager.incrementInFlightStarts();
        try {
          await originalRefreshIdentities();
        } finally {
          cliUpdatesManager.decrementInFlightStarts();
        }
      }
    : undefined;

  const accountApi = new AccountApi({
    accountManager: options.accountManager,
    profilesStore: options.profilesStore,
    ...(options.accountBindings ? { accountBindings: options.accountBindings } : {}),
    maxBodyBytes: config.maxBodyBytes,
    async checkIdentity(account, signIn) {
      const bindings = options.accountBindings;
      if (!bindings || cliUpdatesManager.holdsStarts()) {
        throw new PolicyValidationError("Account checks are unavailable. Try again later.");
      }
      cliUpdatesManager.incrementInFlightStarts();
      try {
        if (signIn && !await signInAccount(account, bindings)) {
          throw new PolicyValidationError("Sign-in did not complete. Check the CLI on the host and try again.");
        }
        return await verifyAccount({
          manager: options.accountManager, bindings, env: process.env, now: new Date(),
        }, account, { force: true });
      } finally {
        cliUpdatesManager.decrementInFlightStarts();
      }
    },
    ...(wrappedRefreshIdentities ? { refreshIdentities: wrappedRefreshIdentities } : {}),
    ...(onPolicySaved ? { onPolicySaved } : {}),
  });
  return {
    async handle(req: IncomingMessage, res: ServerResponse, { method, path }: FeatureRoute): Promise<boolean> {
      if (isAccountRoutePath(path)) {
        if (!requireAuth(req, res)) return true;
        if (path === "/accounts") {
          if (method !== "GET") {
            res.setHeader("Allow", "GET");
            sendJson(res, 405, { error: "Method not allowed." });
            return true;
          }
          await accountApi.handleGetAccounts(req, res);
          return true;
        }
        if (path === "/accounts/policy") {
          if (method !== "PUT") {
            res.setHeader("Allow", "PUT");
            sendJson(res, 405, { error: "Method not allowed." });
            return true;
          }
          await accountApi.handlePutPolicy(req, res);
          return true;
        }
        const action = ACCOUNT_ACTION_PATHS.find((candidate) => candidate === path);
        if (action) {
          if (method !== "POST") {
            res.setHeader("Allow", "POST");
            sendJson(res, 405, { error: "Method not allowed." });
            return true;
          }
          await accountApi.handleAction(req, res, action);
          return true;
        }
        sendJson(res, 404, { error: "Not found" });
        return true;
      }
      return false;
    },
    async handleUsage(req: IncomingMessage, res: ServerResponse, { method, path }: FeatureRoute): Promise<boolean> {
      if (path === "/usage" || path === "/usage/refresh") {
        if (!requireAuth(req, res)) return true;
        const wantsRefresh = path === "/usage/refresh";
        if ((wantsRefresh && method !== "POST") || (!wantsRefresh && method !== "GET")) {
          res.setHeader("Allow", wantsRefresh ? "POST" : "GET");
          sendJson(res, 405, { error: "Method not allowed." });
          return true;
        }
        try {
          const roster = wantsRefresh ? await options.usageRoster.refresh() : await options.usageRoster.get();
          sendJson(res, 200, JSON.parse(JSON.stringify(roster)) as Record<string, unknown>);
        } catch {
          sendJson(res, 500, { error: "Usage roster unavailable." });
        }
        return true;
      }
      return false;
    },
  };
}
