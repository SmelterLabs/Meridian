import type { PageResume } from "../visibility";

/** A page a test can hide, show and bring back online. */
export function fakePage() {
  let visible = true;
  const listeners = new Set<(resume: PageResume) => void>();
  const fire = (resume: PageResume) => { for (const cb of [...listeners]) cb(resume); };
  return {
    env: {
      isVisible: () => visible,
      onResume: (cb: (resume: PageResume) => void) => {
        listeners.add(cb);
        return () => { listeners.delete(cb); };
      },
    },
    hide() { visible = false; },
    /** `visibilitychange` to visible. */
    show() { visible = true; fire({ persisted: false, wasHidden: true }); },
    /** `pageshow`; `persisted` is a back/forward-cache restore. */
    pageshow(persisted = false, wasHidden = persisted) { visible = true; fire({ persisted, wasHidden }); },
    /** The browser's `online` event on a page that stayed in view. */
    online() { fire({ persisted: false, wasHidden: false, online: true }); },
    listeners,
  };
}
