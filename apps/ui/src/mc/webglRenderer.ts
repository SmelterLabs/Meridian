import { Terminal } from "@xterm/xterm";
import { WebglAddon } from "@xterm/addon-webgl";

export interface WebglAddonLike {
  onContextLoss: (listener: (e?: unknown) => void) => { dispose: () => void } | void;
  dispose: () => void;
}

export type WebglAddonConstructor = new () => WebglAddonLike;

export interface WebglHandle {
  readonly addon: WebglAddonLike | null;
  dispose: () => void;
}

export function tryLoadWebglAddon(
  term: Terminal,
  AddonCtor: WebglAddonConstructor = WebglAddon as unknown as WebglAddonConstructor,
): WebglHandle {
  let addon: WebglAddonLike | null = null;
  let contextLossSub: { dispose: () => void } | void = undefined;
  let disposed = false;

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    if (contextLossSub && typeof contextLossSub.dispose === "function") {
      try {
        contextLossSub.dispose();
      } catch {
        // ignore
      }
      contextLossSub = undefined;
    }
    if (addon) {
      try {
        addon.dispose();
      } catch {
        // ignore
      }
      addon = null;
    }
  };

  try {
    addon = new AddonCtor();
    term.loadAddon(addon as unknown as any);

    if (addon && typeof addon.onContextLoss === "function") {
      contextLossSub = addon.onContextLoss(() => {
        dispose();
      });
    }
  } catch {
    if (addon) {
      try {
        addon.dispose();
      } catch {
        // ignore
      }
      addon = null;
    }
  }

  return {
    get addon() {
      return addon;
    },
    dispose,
  };
}
