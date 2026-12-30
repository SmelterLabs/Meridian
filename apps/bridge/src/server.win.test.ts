import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDiscoveringAccountBindingRegistry } from "./account-auth.js";
import { defaultAccountHomeBindings } from "./account-enrollment.js";
import { AccountStore, DurableAccountManager } from "./account-store.js";
import { DEFAULT_ACCOUNT_POLICY } from "./account-types.js";
import { ModelsCatalog } from "./models-catalog.js";
import { ProfilesStore } from "./profiles.js";
import { createBridgeServer, type BridgeServer } from "./server.js";
import { UsageRosterService } from "./usage/roster.js";

const TOKEN = "test-daemon-token-0123456789";

describe("Bridge server (Windows)", () => {
  let root: string;
  let bridge: BridgeServer;
  let base: string;
  let store: AccountStore;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "meridian-bridge-server-win-"));
    const appDataDir = join(root, "app");
    const uiDir = join(root, "ui");
    const homes = join(root, "homes");
    await mkdir(appDataDir, { recursive: true });
    await mkdir(uiDir, { recursive: true });
    await mkdir(homes, { recursive: true });
    await writeFile(join(uiDir, "index.html"), "<html>cockpit</html>", "utf8");
    const registryPath = join(root, "projects.json");
    await writeFile(registryPath, JSON.stringify([]), "utf8");

    const profilesStore = new ProfilesStore(appDataDir, { log: () => {} });
    store = new AccountStore(appDataDir);
    await mkdir(join(appDataDir, "accounts"));
    await writeFile(store.policyFilePath, JSON.stringify({ ...DEFAULT_ACCOUNT_POLICY, enabled: false }));
    const accountManager = new DurableAccountManager(store);
    await accountManager.getPolicy();
    const accountBindings = createDiscoveringAccountBindingRegistry({
      discover: () => defaultAccountHomeBindings(
        { USERPROFILE: homes }, undefined, store.registeredAccounts.map((row) => row.id),
      ).bindings,
      allowlistedRoots: [homes],
    });
    bridge = createBridgeServer({
      config: { host: "127.0.0.1", port: 0, appDataDir, tokenFile: join(appDataDir, "daemon-token"), maxBodyBytes: 64 * 1024 },
      token: TOKEN,
      accountManager,
      accountBindings,
      profilesStore,
      usageRoster: new UsageRosterService({
        loadAccounts: () => store.registeredAccounts,
        loadPolicy: () => store.getPolicy(),
        bindings: accountBindings,
        fetch: async () => new Response("{}", { status: 500 }),
      }),
      modelsCatalog: new ModelsCatalog(appDataDir, {
        listOpencodeModels: async () => [],
        fetchJson: async () => ({ data: [] }),
        readNousKey: async () => undefined,
      }),
      registryPath,
      uiDir,
      diagnosticsProbeRuntimeWs: async () => ({ state: "ok", detail: null }),
      termhostOrigin: "http://127.0.0.1:1",
      log: () => {},
    });
    await new Promise<void>((resolve) => bridge.server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(bridge.server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await bridge.close();
    await rm(root, { recursive: true, force: true });
  });

  const auth = { authorization: `Bearer ${TOKEN}` };

  it("signs in through an isolated CLI shim and forces a fresh verification", async () => {
    const shim = join(root, "test cli.cmd");
    await writeFile(shim, [
      "@echo off",
      'if not "%~1"=="auth" exit /b 1',
      'if "%~2"=="login" (',
      '  echo private>"%CLAUDE_CONFIG_DIR%\\marker"',
      "  exit /b 0",
      ")",
      'if not "%~2"=="status" exit /b 1',
      'if exist "%CLAUDE_CONFIG_DIR%\\marker" (',
      '  echo {"loggedIn":true,"email":"private"}',
      ") else (",
      '  echo {"loggedIn":false}',
      ")",
    ].join("\r\n"));
    const { id } = await store.changeAccount({ action: "add", provider: "claude", label: "New" }, 1);
    const post = async (action: string) => {
      const res = await fetch(base + "/accounts/" + action, {
        method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ id }),
      });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(JSON.stringify(data)).not.toContain("private");
      return data;
    };
    const homes = join(root, "homes");
    vi.stubEnv("USERPROFILE", homes);
    vi.stubEnv("MERIDIAN_CLAUDE_CLI", shim);
    try {
      expect(await post("sign-in")).toMatchObject({ account: { id, identityVerified: true, state: "ready" } });
      await rm(join(homes, ".meridian-" + id, "marker"));
      expect(await post("verify")).toMatchObject({ account: { id, identityVerified: false, state: "login_required" } });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
