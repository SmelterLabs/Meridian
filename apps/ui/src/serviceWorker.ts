import { resolveMeridianBasePath } from "./appPath";

type ServiceWorkerHost = {
  serviceWorker?: {
    register(script: string, options: { scope: string; updateViaCache: "none" }): Promise<unknown>;
  };
};

/**
 * Register the cache-less worker (`public/sw.js`) from the mount this page was served at, so its scope is
 * the whole app at `/` and at `/chat/` alike. Built pages only: the dev server has no use for it. A browser
 * that refuses (no support, an insecure origin) loses nothing, because the worker holds no state.
 */
export function registerServiceWorker({
  navigator: host = globalThis.navigator as ServiceWorkerHost | undefined,
  pathname,
  enabled = import.meta.env.PROD,
}: { navigator?: ServiceWorkerHost; pathname?: string; enabled?: boolean } = {}): boolean {
  if (!enabled || !host?.serviceWorker) return false;
  const base = resolveMeridianBasePath(pathname);
  void host.serviceWorker
    .register(`${base}/sw.js`, { scope: `${base}/`, updateViaCache: "none" })
    .catch(() => undefined);
  return true;
}
