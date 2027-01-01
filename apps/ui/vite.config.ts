import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { testCapacity } from "../../scripts/vitest-capacity";
import fs from "node:fs";
import { execSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { precompressDist } from "./tools/precompress.mjs";

// WS proxy path — MUST match `WS_PATH` in src/transport/http.ts. A Node config
// can't cheaply import the browser transport module, so the literal is duplicated.
const WS_PATH = "/termhost-ws";
// The live-stream WebSocket: MUST match `LIVE_STREAM_WS_PATH` in src/transport/liveStreamSocket.ts.
const LIVE_STREAM_WS_PATH = "/live-ws";

// HTTP prefixes the Bridge serves (natively or proxied to the runtime). In dev
// the vite server forwards them to the Bridge so the SPA is same-origin either
// way. Every route the page uses must be here: it asks its own origin only,
// because the browser sends the cookie it is signed in with nowhere else.
const BRIDGE_HTTP_PREFIXES = [
  "/pty",
  "/kanban",
  "/desk",
  "/dashboard",
  "/projects",
  "/test-capacity",
  "/profiles",
  "/accounts",
  "/models",
  "/usage",
  "/artifacts",
  "/vault",
  "/mc",
  "/dialog",
  "/external-apps",
  "/daemon",
  "/fleet",
  "/opencode",
  "/token-bootstrap",
  "/ws-ticket",
  "/sessions",
  "/sign-in",
  "/sign-out",
  "/health",
  "/gpus",
  "/cli-updates",
  "/notifications",
  "/app-update",
  "/clock",
  "/deploy",
  "/diagnostics",
  "/github",
  "/project-chat",
  "/review",
  "/tools",
  // Fleet window. `/models` already proxies this prefix; these name the contract paths.
  "/models/inventory",
  "/models/defaults",
];

const BRIDGE_ORIGIN = "http://127.0.0.1:8740";

/** Dev proxy: every Bridge prefix and the terminal WebSocket → the Bridge origin. */
export function devProxy(origin: string = BRIDGE_ORIGIN): Record<string, unknown> {
  const proxy: Record<string, unknown> = {};
  for (const prefix of BRIDGE_HTTP_PREFIXES) {
    proxy[prefix] = { target: origin, changeOrigin: true };
  }
  proxy[WS_PATH] = { target: origin, ws: true, changeOrigin: true };
  proxy[LIVE_STREAM_WS_PATH] = { target: origin, ws: true, changeOrigin: true };
  return proxy;
}

/** The prefix inventory, exported for the routing coverage test. */
export const BRIDGE_PROXY_PREFIXES: readonly string[] = BRIDGE_HTTP_PREFIXES;

/**
 * The UI bundle's own build sha, stamped into `__MERIDIAN_BUILD_SHA__` at compile
 * time. `MERIDIAN_UI_BUILD_SHA` overrides it. git runs with the UI package as
 * cwd and the dirty check is scoped to it, so a Bridge-only edit does not stamp
 * this bundle `-dirty`.
 */
function resolveBuildTag(): string {
  const envSha = (process.env.MERIDIAN_UI_BUILD_SHA || "").trim();
  if (envSha) {
    return envSha;
  }
  const packageDir = fileURLToPath(new URL(".", import.meta.url));
  const git = (command: string): string =>
    execSync(command, { cwd: packageDir, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] }).trim();
  try {
    const sha = git("git rev-parse --short HEAD");
    if (!sha) return "";
    // A sha whose dirtiness we could not establish would read clean — the one
    // direction that lies — so a failed status means no stamp at all.
    return git("git status --porcelain -- .") ? `${sha}-dirty` : sha;
  } catch {
    return "";
  }
}

/**
 * The last commit that changed one package's folder, as of this build's commit.
 * The Bridge stamps the same two values (`apps/bridge/scripts/stamp-build.mjs`);
 * the title bar compares them to tell a stale Bridge from an ordinary UI-only
 * release. Empty when git cannot answer: no stamp, never a guess.
 */
function resolveSourceSha(packageFolder: string): string {
  const packageDir = fileURLToPath(new URL(".", import.meta.url));
  try {
    return execSync(`git log -1 --format=%h --abbrev=12 -- ${packageFolder}`, {
      cwd: packageDir,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

/** The product version: `MERIDIAN_VERSION` or the workspace root package.json. */
function resolveMeridianVersion(): string {
  const envVersion = process.env.MERIDIAN_VERSION?.trim();
  const rootPackage = fileURLToPath(new URL("../../package.json", import.meta.url));
  const fromPackage = (JSON.parse(fs.readFileSync(rootPackage, "utf8")) as { version?: string }).version ?? "";
  const version = envVersion || fromPackage.trim();
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
    throw new Error(`Meridian version must be MAJOR.MINOR.PATCH; received ${JSON.stringify(version)}`);
  }
  return version;
}

function resolveBuildDate(): string {
  const now = new Date();
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * After a build that wrote its files: compressed copies of the text files and the list of
 * content-hashed files, for the Bridge to serve (see tools/precompress.mjs). It runs in `closeBundle`,
 * when the bundle and the copied `public/` files are all on disk, and not at all when the build failed
 * before writing.
 */
function precompress(): Plugin {
  let outDir = "";
  let bundled: string[] | null = null;
  return {
    name: "meridian-precompress",
    apply: "build",
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    writeBundle(_options, bundle) {
      bundled = Object.keys(bundle);
    },
    closeBundle() {
      if (bundled === null) return;
      const made = precompressDist(outDir, bundled);
      bundled = null;
      const kb = (bytes: number): string => `${(bytes / 1024).toFixed(0)} kB`;
      console.log(
        `precompressed ${made.compressed} files: ${kb(made.sourceBytes)} -> ${kb(made.brotliBytes)} brotli, ${kb(made.gzipBytes)} gzip; ${made.immutable} content-hashed files recorded`,
      );
    },
  };
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [testCapacity(2, ["ui"]), react(), precompress()],
  define: {
    __MERIDIAN_VERSION__: JSON.stringify(resolveMeridianVersion()),
    __MERIDIAN_BUILD_SHA__: JSON.stringify(resolveBuildTag()),
    __MERIDIAN_BUILD_DATE__: JSON.stringify(resolveBuildDate()),
    __MERIDIAN_UI_SOURCE_SHA__: JSON.stringify(resolveSourceSha(".")),
    __MERIDIAN_BRIDGE_SOURCE_SHA__: JSON.stringify(resolveSourceSha("../bridge")),
  },
  // One output directory: the Bridge serves `apps/ui/dist` straight from disk.
  build: {
    outDir: "dist",
  },
  // Keep generated JS/CSS URLs relative so one build works at `/` and `/chat/`.
  base: "./",
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    proxy: devProxy(),
  },
});
