/**
 * What a pressed notification asks the page to show: the task it names, or the task list when it names several.
 * It comes from the service worker as a message when Meridian is open, and in the page's address when it is not
 * (`public/sw.js`). It is kept until the screen that can show it has its lists.
 */
export type OpenRequest = { readonly project: string; readonly session: string } | { readonly list: true };

/** The message's `type`. The worker writes the same word. */
export const OPEN_MESSAGE = "meridian:open-task";

let wanted: OpenRequest | null = null;
const listeners = new Set<() => void>();

export const getOpenRequest = (): OpenRequest | null => wanted;

export function subscribeOpenRequest(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function requestOpen(next: OpenRequest): void {
  wanted = next;
  for (const listener of [...listeners]) listener();
}

/** The screen has shown it. One that arrived meanwhile stays. */
export function openRequestDone(request: OpenRequest): void {
  if (wanted !== request) return;
  wanted = null;
  for (const listener of [...listeners]) listener();
}

function readRequest(project: unknown, session: unknown): OpenRequest {
  return typeof project === "string" && project && typeof session === "string" && session ? { project, session } : { list: true };
}

/** Reads the request from the page's address and takes it out again, so a reload does not open the task anew. */
export function takeOpenRequestFromAddress(
  page: { location: { href: string }; history: { state: unknown; replaceState(data: unknown, unused: string, url: string): void } } = window,
): void {
  // This runs before anything is drawn: an address that cannot be read or changed costs the request, not the page.
  try {
    const url = new URL(page.location.href);
    if (!url.searchParams.has("open")) return;
    requestOpen(readRequest(url.searchParams.get("project"), url.searchParams.get("task")));
    for (const name of ["open", "project", "task"]) url.searchParams.delete(name);
    page.history.replaceState(page.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  } catch { /* Meridian opens where it was. */ }
}

/** Listens from the first moment of the page: a press may come while it is still loading. */
export function listenForOpenRequests(worker: Pick<ServiceWorkerContainer, "addEventListener"> | undefined = globalThis.navigator?.serviceWorker): void {
  worker?.addEventListener("message", (event) => {
    const data = (event as MessageEvent).data as { type?: unknown; project?: unknown; session?: unknown } | null;
    if (data?.type === OPEN_MESSAGE) requestOpen(readRequest(data.project, data.session));
  });
}
