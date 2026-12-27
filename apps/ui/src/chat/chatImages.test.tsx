import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from "vitest";
import type { ProjectChatImageRef } from "../../../../shared/contracts/project-chat";
import * as http from "../transport/http";
import { HttpTransportError } from "../transport/types";
import { IMAGE_RETRY_DELAYS_MS, keepSentImage, resetChatImages } from "./chatImages";
import type { ShownImage } from "./chatShared";
import { ReferencedImage } from "./TranscriptView";
import { TestNode, findAll, findOptional, installTestDom } from "./testDom";

const ref = (id: string, bytes = 10): ProjectChatImageRef =>
  ({ name: `${id}.png`, mediaType: "image/png", bytes, id, url: `/project-chat/image?project=alpha&id=${id}` });

let container: TestNode;
let root: Root | null = null;
let opened: ShownImage[];
let requests: MockInstance<typeof http.requestBridge>;

const thumbs = () => findAll(container, (node) => node.tagName === "IMG");
const missing = (state: string) => findOptional(container, (node) => node.getAttribute("data-state") === state);
const answer = (size = 10) => ({ blob: async () => ({ size }) }) as unknown as Response;

async function flush(ticks = 8) {
  for (let i = 0; i < ticks; i++) await act(async () => { await Promise.resolve(); });
}
function show(images: ProjectChatImageRef[]) {
  root ??= createRoot(container as unknown as Element);
  act(() => root!.render(<>{images.map((image, index) => <ReferencedImage key={index} image={image} openImage={(shown) => opened.push(shown)} />)}</>));
}
function click(node: TestNode) {
  act(() => { node.dispatchEvent(new Event("click", { bubbles: true, cancelable: true })); });
}

beforeEach(() => {
  ({ container } = installTestDom(new Map()));
  opened = [];
  let made = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:kept-${++made}`);
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  requests = vi.spyOn(http, "requestBridge").mockImplementation(async () => answer());
});

afterEach(async () => {
  if (root) act(() => root?.unmount());
  root = null;
  await flush(2);
  resetChatImages();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("shows a placeholder while a referenced image is read, then its thumbnail, which opens full size", async () => {
  show([ref("a")]);
  expect(missing("loading")?.getAttribute("aria-label")).toBe("Loading a.png");
  expect(missing("loading")?.textContent).toBe("Loading image…");
  expect(thumbs()).toHaveLength(0);
  await flush();
  expect(requests).toHaveBeenCalledExactlyOnceWith("/project-chat/image?project=alpha&id=a", {});
  const [thumb] = thumbs();
  expect(thumb?.getAttribute("src")).toBe("blob:kept-1");
  expect(thumb?.getAttribute("alt")).toBe("a.png");
  click(thumb!.parentNode as TestNode);
  expect(opened).toEqual([{ src: "blob:kept-1", name: "a.png" }]);
});

it("reads each image once: shown twice at the same moment, and shown again after the transcript was left", async () => {
  show([ref("a"), ref("a"), ref("b")]);
  await flush();
  expect(thumbs().map((node) => node.getAttribute("src"))).toEqual(["blob:kept-1", "blob:kept-1", "blob:kept-2"]);
  expect(requests).toHaveBeenCalledTimes(2);

  show([]);
  await flush();
  // Back to the task: the pictures are drawn in the first render, with nothing asked of the Bridge.
  show([ref("a"), ref("b")]);
  expect(thumbs().map((node) => node.getAttribute("src"))).toEqual(["blob:kept-1", "blob:kept-2"]);
  await flush();
  expect(requests).toHaveBeenCalledTimes(2);
  expect(URL.revokeObjectURL).not.toHaveBeenCalled();
});

it("tries again by itself when a read fails, and shows the image once one works", async () => {
  vi.useFakeTimers();
  requests.mockReset()
    .mockRejectedValueOnce(new TypeError("Failed to fetch"))
    .mockRejectedValueOnce(new HttpTransportError("Daemon HTTP 503", 503))
    .mockResolvedValueOnce(answer());
  show([ref("a")]);
  await flush();
  expect(requests).toHaveBeenCalledTimes(1);
  expect(missing("loading")).toBeDefined();
  await act(async () => { await vi.advanceTimersByTimeAsync(IMAGE_RETRY_DELAYS_MS[0]!); });
  expect(requests).toHaveBeenCalledTimes(2);
  await act(async () => { await vi.advanceTimersByTimeAsync(IMAGE_RETRY_DELAYS_MS[1]!); });
  await flush();
  expect(requests).toHaveBeenCalledTimes(3);
  expect(thumbs()).toHaveLength(1);
});

it("says so when an image cannot be loaded, never draws a broken picture, and loads it when asked to try again", async () => {
  vi.useFakeTimers();
  requests.mockReset().mockRejectedValue(new TypeError("Failed to fetch"));
  show([ref("a")]);
  await flush();
  for (const wait of IMAGE_RETRY_DELAYS_MS) await act(async () => { await vi.advanceTimersByTimeAsync(wait); });
  await flush();
  expect(requests).toHaveBeenCalledTimes(IMAGE_RETRY_DELAYS_MS.length + 1);
  const failed = missing("failed")!;
  expect(failed.textContent).toBe("Couldn’t load imageTry again");
  expect(thumbs()).toHaveLength(0);
  // Left alone it stays as it is: no request loop on a dead link.
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(requests).toHaveBeenCalledTimes(IMAGE_RETRY_DELAYS_MS.length + 1);

  requests.mockReset().mockResolvedValue(answer());
  click(failed);
  await flush();
  expect(requests).toHaveBeenCalledTimes(1);
  expect(thumbs()).toHaveLength(1);
  expect(missing("failed")).toBeUndefined();
});

it("brings back every copy of a picture when one of them is asked to try again", async () => {
  vi.useFakeTimers();
  requests.mockReset().mockRejectedValue(new TypeError("Failed to fetch"));
  // The same picture in two messages, and a different one that also failed.
  show([ref("a"), ref("a"), ref("b")]);
  await flush();
  for (const wait of IMAGE_RETRY_DELAYS_MS) await act(async () => { await vi.advanceTimersByTimeAsync(wait); });
  await flush();
  const failed = () => findAll(container, (node) => node.getAttribute("data-state") === "failed");
  expect(failed()).toHaveLength(3);
  // One request per try serves both copies: the two share a read.
  expect(requests.mock.calls.filter(([url]) => String(url).endsWith("id=a"))).toHaveLength(IMAGE_RETRY_DELAYS_MS.length + 1);

  requests.mockReset().mockResolvedValue(answer());
  click(failed()[0]!);
  await flush();
  // Both copies of the picture are drawn from the one read; the other picture is still as it was.
  expect(requests).toHaveBeenCalledExactlyOnceWith("/project-chat/image?project=alpha&id=a", {});
  expect(thumbs().map((node) => node.getAttribute("src"))).toEqual(["blob:kept-1", "blob:kept-1"]);
  expect(failed()).toHaveLength(1);
});

it("says an image is no longer kept when the Bridge has dropped it, without asking again", async () => {
  vi.useFakeTimers();
  requests.mockReset().mockRejectedValue(new HttpTransportError("That image is no longer kept.", 404));
  show([ref("a")]);
  await flush();
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(requests).toHaveBeenCalledTimes(1);
  expect(missing("gone")?.textContent).toBe("Image no longer kept");
  expect(thumbs()).toHaveLength(0);
});

it("shows the sender their own picture from the file they sent, without reading it back", async () => {
  const bytes = new Uint8Array([1, 2, 3, 4]);
  // SHA-256 of 01 02 03 04.
  const id = "9f64a747e1b97f131fabb6b447296c9b6f0201e79fb3c5356e6c77e89b6a806a";
  await keepSentImage(new Blob([bytes], { type: "image/png" }), bytes);
  show([ref(id, 4)]);
  expect(thumbs().map((node) => node.getAttribute("src"))).toEqual(["blob:kept-1"]);
  await flush();
  expect(requests).not.toHaveBeenCalled();
});

it("reads a sent picture from the Bridge like any other where the browser offers no hashing (a page not on https)", async () => {
  vi.stubGlobal("crypto", {});
  const bytes = new Uint8Array([1, 2, 3, 4]);
  await keepSentImage(new Blob([bytes], { type: "image/png" }), bytes);
  await keepSentImage(new Blob([bytes], { type: "text/plain" }), bytes);
  expect(URL.createObjectURL).not.toHaveBeenCalled();
  show([ref("9f64a747e1b97f131fabb6b447296c9b6f0201e79fb3c5356e6c77e89b6a806a", 4)]);
  await flush();
  expect(requests).toHaveBeenCalledTimes(1);
  expect(thumbs()).toHaveLength(1);
});

it("lets go of the pictures nobody is looking at once it holds too many bytes, and never one on screen", async () => {
  const big = 30 * 1024 * 1024;
  requests.mockReset().mockImplementation(async () => answer(big));
  show([ref("on-screen", big), ref("left", big)]);
  await flush();
  show([ref("on-screen", big)]);
  await flush();
  expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  // A third picture takes the total past what the page keeps: the one no transcript shows goes.
  show([ref("on-screen", big), ref("new", big)]);
  await flush();
  expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith("blob:kept-2");
  expect(thumbs().map((node) => node.getAttribute("src"))).toEqual(["blob:kept-1", "blob:kept-3"]);
  // Shown again, it is read again (from the browser's own cache, which keeps it for good).
  requests.mockClear();
  show([ref("on-screen", big), ref("new", big), ref("left", big)]);
  await flush();
  expect(requests).toHaveBeenCalledExactlyOnceWith("/project-chat/image?project=alpha&id=left", {});
  expect(thumbs()).toHaveLength(3);
});
