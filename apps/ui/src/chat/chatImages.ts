import { useEffect, useState } from "react";
import type { ProjectChatImageRef } from "../../../../shared/contracts/project-chat";
import { meridianPath } from "../appPath";
import { requestBridge } from "../transport/http";
import { HttpTransportError } from "../transport/types";

// Images a chat sends by reference. The stream names each image (its id is the hash of its bytes) and this
// page reads the bytes once, from an address the browser may keep for good, where the stream used to carry
// every image again on each open, reconnect and task switch. One id is one picture wherever it appears, so
// what is read is kept by id for the life of the page and shared by every chat that shows it.

/** Waits between tries of one image, after the first: a blip on a phone link is over in a few seconds. */
export const IMAGE_RETRY_DELAYS_MS: readonly number[] = [1000, 3000];
/** The image bytes this page keeps before it lets go of pictures no open transcript is showing. */
const MAX_KEPT_BYTES = 64 * 1024 * 1024;

type Kept = {
  /** The object URL once the bytes are here. */
  src?: string;
  loading?: Promise<string>;
  bytes: number;
  /** Thumbnails on screen that show it: an image in use is never let go. */
  users: number;
};
/** By image id, least recently used first. */
const kept = new Map<string, Kept>();
/** Thumbnails on screen, by the id they show: each is told the moment its picture's bytes are here, whoever
 *  asked for them. One id is one picture, so "Try again" on one copy brings back every copy of it. */
const watchers = new Map<string, Set<(src: string) => void>>();

/** The Bridge no longer holds the image (it left the conversation's image budget): asking again cannot help. */
export class ImageGoneError extends Error {
  constructor() { super("Image no longer kept"); }
}

function touch(id: string): Kept {
  const entry = kept.get(id) ?? { bytes: 0, users: 0 };
  kept.delete(id);
  kept.set(id, entry);
  return entry;
}

function letGoOfUnused(): void {
  let total = 0;
  for (const entry of kept.values()) total += entry.bytes;
  for (const [id, entry] of kept) {
    if (total <= MAX_KEPT_BYTES) return;
    if (entry.users > 0 || !entry.src) continue;
    URL.revokeObjectURL(entry.src);
    total -= entry.bytes;
    kept.delete(id);
  }
}

function keep(id: string, blob: Blob): string {
  const entry = touch(id);
  if (!entry.src) {
    entry.src = URL.createObjectURL(blob);
    entry.bytes = blob.size;
    letGoOfUnused();
    for (const tell of watchers.get(id) ?? []) tell(entry.src);
  }
  return entry.src;
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function read(image: ProjectChatImageRef): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await requestBridge(meridianPath(image.url), {});
      return keep(image.id, await response.blob());
    } catch (failure) {
      if (failure instanceof HttpTransportError && failure.status === 404) throw new ImageGoneError();
      const wait = IMAGE_RETRY_DELAYS_MS[attempt];
      if (wait === undefined) throw failure;
      await pause(wait);
    }
  }
}

/** The image's object URL, reading it if this page does not hold it yet. Readers of one image share one
 *  request; a read that failed is forgotten, so the next one asks again. */
export function loadChatImage(image: ProjectChatImageRef): Promise<string> {
  const entry = touch(image.id);
  if (entry.src) return Promise.resolve(entry.src);
  if (!entry.loading) {
    const loading = read(image).finally(() => {
      if (entry.loading === loading) delete entry.loading;
      if (!entry.src && entry.users === 0 && kept.get(image.id) === entry) kept.delete(image.id);
    });
    entry.loading = loading;
  }
  return entry.loading;
}

/** The object URL of an image this page already holds. */
export function keptChatImage(id: string): string | undefined {
  return kept.get(id)?.src;
}

/**
 * A file this page is about to send is kept under the id its reference will carry, so the page that sent a
 * photo never downloads it back. Needs the browser's own SHA-256, which it only offers on a secure page;
 * without it the image is simply read from the Bridge like any other.
 */
export async function keepSentImage(file: Blob, bytes: Uint8Array): Promise<void> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || !file.type.startsWith("image/")) return;
  try {
    const digest = new Uint8Array(await subtle.digest("SHA-256", bytes as BufferSource));
    keep(Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(""), file);
  } catch {
    // Not kept: the image is read from the Bridge when its message arrives.
  }
}

export type ChatImageView =
  | { state: "shown"; src: string }
  | { state: "loading" }
  /** Tried several times and failed: `retry` tries again. */
  | { state: "failed"; retry: () => void }
  /** The Bridge no longer keeps the image. */
  | { state: "gone" };

/** One referenced image for a thumbnail: shown at once when this page already holds it. */
export function useChatImage(image: ProjectChatImageRef): ChatImageView {
  const [result, setResult] = useState<{ id: string; src?: string; failed?: "failed" | "gone" }>({ id: image.id });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    const entry = touch(image.id);
    entry.users++;
    const arrived = (src: string) => { if (live) setResult({ id: image.id, src }); };
    const watching = watchers.get(image.id) ?? new Set();
    watchers.set(image.id, watching.add(arrived));
    loadChatImage(image).then(
      (src) => { if (live) setResult({ id: image.id, src }); },
      (failure) => { if (live) setResult({ id: image.id, failed: failure instanceof ImageGoneError ? "gone" : "failed" }); },
    );
    return () => {
      live = false;
      watching.delete(arrived);
      if (watching.size === 0 && watchers.get(image.id) === watching) watchers.delete(image.id);
      entry.users--;
      if (!entry.src && !entry.loading && entry.users === 0 && kept.get(image.id) === entry) kept.delete(image.id);
    };
    // The id names the bytes and the address only says where to read them, so a new address is no new image.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [image.id, attempt]);
  // Read during render, so a transcript opened again draws its pictures in its first frame.
  const src = (result.id === image.id ? result.src : undefined) ?? keptChatImage(image.id);
  if (src) return { state: "shown", src };
  if (result.id === image.id && result.failed === "gone") return { state: "gone" };
  if (result.id === image.id && result.failed === "failed") {
    return { state: "failed", retry: () => { setResult({ id: image.id }); setAttempt((n) => n + 1); } };
  }
  return { state: "loading" };
}

/** Test seam: forget every kept image. */
export function resetChatImages(): void {
  for (const entry of kept.values()) if (entry.src) URL.revokeObjectURL(entry.src);
  kept.clear();
  watchers.clear();
}
