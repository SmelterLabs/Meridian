import { join } from "node:path";
import { createDiscoveringAccountBindingRegistry } from "./account-auth.js";
import { defaultAccountHomeBindings, refreshAccountIdentities, shareInFlight } from "./account-enrollment.js";
import { AccountStore, DurableAccountManager } from "./account-store.js";
import { loadDaemonToken } from "./auth.js";
import { ClaudeModelsLoader } from "./claude-models.js";
import { CodexModelsLoader } from "./codex-models.js";
import { loadConfig } from "./config.js";
import { takeLauncherStart } from "./launcher-restart.js";
import { LocalModelCatalog, localInventoryModels } from "./local-models/catalog.js";
import { LocalModelsService } from "./local-models/service.js";
import { createModelFleet } from "./model-fleet.js";
import { createModelInventoryService } from "./model-inventory.js";
import { ModelsCatalog } from "./models-catalog.js";
import { ProfilesStore } from "./profiles.js";
import { runGit as runBridgeGit } from "./sessions/git-runner.js";
import { ProjectsFolderStore } from "./projects-folder.js";
import { ClockSettingsStore } from "./clock-settings.js";
import { StarterDocsStore } from "./starter-docs.js";
import { ToolSettingsStore } from "./tool-settings.js";
import { defaultProjectRegistryPath, hasSavedProjectData, readInstallAtStart, } from "./project-registry.js";
import { decideOnce } from "./earlier-install.js";
import { RegistryWriter } from "./registry-writer.js";
import { createBridgeServer } from "./server.js";
import { isUiServed } from "./static-ui.js";
import { resolveTermhostOrigin } from "./termhost-proxy.js";
import { USAGE_READING_FILE, UsageRosterService } from "./usage/roster.js";
const IDENTITY_STALE_AFTER_MS = 5 * 60_000;
/** Creating a project commits, and its commit hooks can take a while. */
const runGit = async (args, cwd) => {
    const { code, stdout, stderr } = await runBridgeGit(args, cwd, 300_000);
    return { stdout, stderr, exitCode: code ? 1 : 0 };
};
async function main() {
    // Read before anything is started, so no child process inherits what the launcher said to this one.
    const launcherStart = takeLauncherStart();
    const config = loadConfig();
    const token = await loadDaemonToken(config.tokenFile);
    const accountStore = new AccountStore(config.appDataDir);
    const accountManager = new DurableAccountManager(accountStore);
    // Initialize synchronous launch lookups before accepting requests.
    try {
        await accountManager.getPolicy();
    }
    catch {
        // A malformed config leaves the roster empty. Other Bridge services can still start.
        console.warn("[bridge] Account policy unavailable. Account reads will retry.");
    }
    const discover = () => defaultAccountHomeBindings(process.env, undefined, accountStore.registeredAccounts.map((row) => row.id));
    const accountBindings = createDiscoveringAccountBindingRegistry({
        discover: () => discover().bindings,
        allowlistedRoots: [config.appDataDir, ...discover().allowlistedRoots],
    });
    // Tabs and dialogs read the accounts at the same moments: they share one round of checks.
    const refreshIdentities = shareInFlight(() => refreshAccountIdentities({
        manager: accountManager,
        bindings: accountBindings,
        env: process.env,
        now: new Date(),
        staleAfterMs: IDENTITY_STALE_AFTER_MS,
    }));
    const claudeModels = new ClaudeModelsLoader({
        accountManager,
        accountBindings,
    });
    const codexModels = new CodexModelsLoader({
        accountManager,
        accountBindings,
    });
    const modelInventory = createModelInventoryService({
        appDataDir: config.appDataDir,
        claudeModels,
        codexModels,
    });
    let modelFleet = null;
    const profilesStore = new ProfilesStore(config.appDataDir, {
        inventory: () => modelFleet?.validationInventory() ?? null,
    });
    const usageRoster = new UsageRosterService({
        bindings: accountBindings,
        loadPolicy: () => accountManager.getPolicy(),
        loadAccounts: () => accountStore.registeredAccounts,
        loadProfiles: async () => (await profilesStore.getDocument()).profiles,
        storePath: join(config.appDataDir, USAGE_READING_FILE),
    });
    const termhostOrigin = resolveTermhostOrigin();
    const modelsCatalog = new ModelsCatalog(config.appDataDir, {
        runtime: { origin: termhostOrigin, token },
    });
    const registryPath = defaultProjectRegistryPath();
    const projectsFolder = new ProjectsFolderStore(config.appDataDir);
    const toolSettings = new ToolSettingsStore(config.appDataDir);
    const starterDocs = new StarterDocsStore(config.appDataDir);
    const clockSettings = new ClockSettingsStore(config.appDataDir);
    const registryRouteDeps = registryPath
        ? { writer: new RegistryWriter(registryPath), git: runGit, now: Date.now, projectsFolder, starterDocs }
        : undefined;
    if (registryPath) {
        // A new install starts with an empty project list; a used one whose list is gone still reports it.
        const install = await readInstallAtStart(registryPath, () => hasSavedProjectData(config.appDataDir));
        if (install.created)
            console.log(`[bridge] first run: created an empty project list at ${registryPath}`);
        if (install.error)
            console.warn("[bridge] initial project registry load failed:", install.error);
        try {
            const usedChats = install.existingInstall && await hasSavedProjectData(config.appDataDir);
            decideOnce(config.appDataDir, () => {
                // An install that was already in use keeps creating projects where it always did.
                if (projectsFolder.keepEarlierFolder(install.existingInstall)) {
                    console.log("[bridge] kept the earlier projects folder as this install's setting");
                }
                if (starterDocs.keepEarlierBehaviour(install.existingInstall)) {
                    console.log("[bridge] kept starter documents for existing folders as this install's setting");
                }
                // Approving for the person takes more than a project list: only an install with chats of its own did it.
                if (toolSettings.keepEarlierBehaviour(usedChats)) {
                    console.log("[bridge] kept automatic approval as this install's setting");
                }
                if (clockSettings.keepEarlierZones(install.existingInstall)) {
                    console.log("[bridge] kept the two earlier title bar clocks as this install's setting");
                }
            });
        }
        catch (error) {
            console.warn("[bridge] could not save this install's earlier settings:", error);
        }
    }
    // One detection service and one catalogue for the whole Bridge: the model fleet lists what the routes report.
    const localModels = new LocalModelsService({ appDataDir: config.appDataDir });
    const localModelCatalog = new LocalModelCatalog({ service: localModels, appDataDir: config.appDataDir });
    modelFleet = createModelFleet({
        appDataDir: config.appDataDir,
        inventory: modelInventory,
        profilesStore,
        localModels: localInventoryModels(localModelCatalog),
    });
    try {
        await modelFleet.snapshot();
    }
    catch (error) {
        console.warn(`[bridge] initial model inventory load failed: ${error instanceof Error ? error.message : String(error)}`);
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
        claudeModels,
        codexModels,
        localModels,
        localModelCatalog,
        ...(modelFleet ? { modelFleet } : {}),
        ...(registryRouteDeps ? { registryRouteDeps } : {}),
        toolSettings,
        clockSettings,
        ...(registryPath ? { registryPath } : {}),
        termhostOrigin,
        launcherStart,
        exitForRestart: (code) => {
            console.log(`[bridge] closed for a restart, exiting with code ${code} for the launcher`);
            process.exit(code);
        },
    });
    await new Promise((resolve, reject) => {
        bridge.server.once("error", reject);
        bridge.server.listen(config.port, config.host, () => {
            bridge.server.off("error", reject);
            resolve();
        });
    });
    console.log(`[bridge] listening on http://${config.host}:${config.port} (ui ${isUiServed(bridge.uiDir) ? "served from" : "NOT built at"} ${bridge.uiDir})`);
    let closing = false;
    const shutdown = (signal) => {
        if (closing)
            return;
        closing = true;
        console.log(`[bridge] ${signal} received, closing`);
        bridge.close().then(() => process.exit(0), () => process.exit(1));
    };
    process.on("SIGINT", () => shutdown("SIGINT"));
    process.on("SIGTERM", () => shutdown("SIGTERM"));
}
main().catch((error) => {
    console.error(`[bridge] fatal: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
});
//# sourceMappingURL=index.js.map