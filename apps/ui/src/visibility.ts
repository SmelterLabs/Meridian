/** Shared document-visibility seam — all pollers gate through here. */

export function isDocumentVisible(): boolean {
  if (typeof document === "undefined") return true;
  return document.visibilityState !== "hidden";
}

export function onVisibilityChange(cb: () => void): () => void {
  if (typeof document === "undefined") {
    return () => {};
  }
  const handler = () => cb();
  document.addEventListener("visibilitychange", handler);
  return () => document.removeEventListener("visibilitychange", handler);
}

/** `persisted`: the browser restored the page from its back/forward cache. `wasHidden`: the document has been
 *  hidden since the last resume, so anything started before it may have been frozen or cut. `online`: the
 *  browser reported that the network came back. */
export type PageResume = { persisted: boolean; wasHidden: boolean; online?: boolean };

const resumers = new Set<() => void>();

/**
 * Treats the page as just returned to, for everything {@link onPageResume} serves: the Bridge refused this
 * browser for a while and takes it again, so what was live has been cut and its timers have backed off.
 */
export function resumePage(): void {
  for (const resume of [...resumers]) resume();
}

/**
 * Calls back when a person is looking at the page again after it could have been suspended: the document
 * became visible, the page was shown (including a back/forward-cache restore), or the network came back.
 * A phone or tablet freezes a backgrounded page and drops its connections without telling it, so anything
 * live (a stream, a socket, a poll) refreshes here instead of waiting out a timer that was frozen too.
 * Never fires while the document is hidden: the network returning behind a hidden page waits for the person.
 */
export function onPageResume(cb: (resume: PageResume) => void): () => void {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return () => {};
  }
  let wasHidden = !isDocumentVisible();
  const fire = (persisted: boolean, online = false) => {
    if (!isDocumentVisible()) {
      wasHidden = true;
      return;
    }
    const resume: PageResume = online ? { persisted, wasHidden, online: true } : { persisted, wasHidden };
    wasHidden = false;
    cb(resume);
  };
  const onChange = () => fire(false);
  const onOnline = () => fire(false, true);
  const onShow = (event: Event) => fire(Boolean((event as PageTransitionEvent).persisted));
  const offVisibility = onVisibilityChange(onChange);
  const onResumed = () => { wasHidden = true; fire(false); };
  resumers.add(onResumed);
  window.addEventListener("pageshow", onShow);
  window.addEventListener("online", onOnline);
  return () => {
    offVisibility();
    resumers.delete(onResumed);
    window.removeEventListener("pageshow", onShow);
    window.removeEventListener("online", onOnline);
  };
}
