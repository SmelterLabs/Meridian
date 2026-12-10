import { spawn as spawnChild, execFile, type SpawnOptions } from "node:child_process";
import { access, readFile, rm, unlink, writeFile } from "node:fs/promises";

import { createDiscoveringAccountBindingRegistry } from "./account-auth.js";
import { defaultAccountHomeBindings, refreshAccountIdentities } from "./account-enrollment.js";
import { AccountStore, DurableAccountManager } from "./account-store.js";
import { KNOWN_ACCOUNTS } from "./account-types.js";
import { loadDaemonToken } from "./auth.js";
import { CodexModelsLoader } from "./codex-models.js";
import { loadConfig } from "./config.js";
import { createModelFleet, type ModelFleet } from "./model-fleet.js";
import { createModelInventoryService } from "./model-inventory.js";
import { ModelsCatalog } from "./models-catalog.js";
import { ProfilesStore } from "./profiles.js";
import { defaultProjectRegistryPath } from "./project-registry.js";
import type { RegistryRouteDeps } from "./registry-routes.js";
import type { WorkerSetupDeps } from "./registry-setup.js";
import { RegistryWriter } from "./registry-writer.js";
import { createSeatActivity } from "./seat-activity.js";
import { createBridgeServer } from "./server.js";
import { isUiServed } from "./static-ui.js";
import { resolveTermhostOrigin } from "./termhost-proxy.js";
import { UsageRosterService } from "./usage/roster.js";

const IDENTITY_STALE_AFTER_MS = 5 * 60_000;

function workerSetupDeps(activity: WorkerSetupDeps["activity"]): WorkerSetupDeps {
  return {
    git: (args, cwd) =>
      new Promise((resolve) => {
        execFile("git", args, { cwd }, (error, stdout, stderr) => {
          resolve({
            stdout: stdout ?? "",
            stderr: stderr ?? "",
            exitCode: error ? ((error.code as number) ?? 1) : 0,
          });
        });
      }),
    spawn: ((command: string, args: string[], options: { cwd: string; stdio: string[] }) =>
      spawnChild(command, args, options as SpawnOptions)) as WorkerSetupDeps["spawn"],
    fs: {
      exists: (path) => access(path).then(() => true, () => false),
      readFile: (path, encoding) => readFile(path, encoding as BufferEncoding),
      writeFile,
      unlink,
      rm: (path, options) => rm(path, options),
    },
    now: Date.now,
    // A seat's only occupant is its terminal tile. Before a seat is removed or
    // re-prepared, that tile is closed so Windows releases the folder.
    activity,
  };
}

async function main(): Promise<void> {
  const config = loadConfig();
  const token = await loadDaemonToken(config.tokenFile);

  const accountStore = new AccountStore(config.appDataDir);
  const accountManager = new DurableAccountManager(accountStore);
  const derived = defaultAccountHomeBindings(process.env);
  const accountBindings = createDiscoveringAccountBindingRegistry({
    discover: () => defaultAccountHomeBindings(process.env).bindings,
    allowlistedRoots: [config.appDataDir, ...derived.allowlistedRoots],
  });
  const refreshIdentities = (): Promise<void> =>
    refreshAccountIdentities({
      manager: accountManager,
      bindings: accountBindings,
      accountIds: KNOWN_ACCOUNTS.map((account) => account.id),
      env: process.env,
      now: new Date(),
      staleAfterMs: IDENTITY_STALE_AFTER_MS,
    });

  const codexModels = new CodexModelsLoader({
    accountManager,
    accountBindings,
  });
  const modelInventory = createModelInventoryService({
    appDataDir: config.appDataDir,
    codexModels,
  });
  let modelFleet: ModelFleet | null = null;
  const profilesStore = new ProfilesStore(config.appDataDir, {
    inventory: () => modelFleet?.validationInventory() ?? null,
  });
  const usageRoster = new UsageRosterService({
    bindings: accountBindings,
    loadPolicy: () => accountManager.getPolicy(),
    loadProfiles: async () => (await profilesStore.getDocument()).profiles,
  });
  const termhostOrigin = resolveTermhostOrigin();
  const modelsCatalog = new ModelsCatalog(config.appDataDir, {
    runtime: { origin: termhostOrigin, token },
  });

  const seatActivity = createSeatActivity({ termhostOrigin, token });
  const registryPath = defaultProjectRegistryPath();
  const registryWriter = registryPath ? new RegistryWriter(registryPath) : undefined;
  const registryRouteDeps: RegistryRouteDeps | undefined =
    registryPath && registryWriter
      ? {
          registryPath,
          writer: registryWriter,
          setupDeps: workerSetupDeps(seatActivity),
          loadProfiles: () => profilesStore.tryLoad(),
          activity: seatActivity,
        }
      : undefined;

  if (registryWriter) {
    modelFleet = createModelFleet({
      appDataDir: config.appDataDir,
      inventory: modelInventory,
      profilesStore,
      registryWriter,
    });
    try {
      await modelFleet.snapshot();
    } catch (error) {
      console.warn(
        `[bridge] initial model inventory load failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const bridge = createBridgeServer({
    config,
    token,
    accountManager,
    accountBindings,
    refreshIdentities,
    profilesStore,
    usageRoster,
    modelsCatalog,
    codexModels,
    ...(modelFleet ? { modelFleet } : {}),
    ...(registryRouteDeps ? { registryRouteDeps } : {}),
    ...(registryPath ? { registryPath } : {}),
    termhostOrigin,
  });

  await new Promise<void>((resolve, reject) => {
    bridge.server.once("error", reject);
    bridge.server.listen(config.port, config.host, () => {
      bridge.server.off("error", reject);
      resolve();
    });
  });
  console.log(
    `[bridge] listening on http://${config.host}:${config.port} (ui ${isUiServed(bridge.uiDir) ? "served from" : "NOT built at"} ${bridge.uiDir})`,
  );

  let closing = false;
  const shutdown = (signal: string): void => {
    if (closing) return;
    closing = true;
    console.log(`[bridge] ${signal} received, closing`);
    bridge.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((error: unknown) => {
  console.error(`[bridge] fatal: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
