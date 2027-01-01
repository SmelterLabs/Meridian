import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type TestDocument, type TestNode, findAll, installTestDom } from "./chat/testDom";
import { checkSession, isSignedOut } from "./transport/http";
import { SignedOutPrompt } from "./SignIn";

let doc: TestDocument;
let root: Root;
let signedIn: boolean;
const showModal = vi.fn();
const answer = (async () => signedIn ? Response.json({ sessions: [] }) : Response.json({}, { status: 401 })) as typeof fetch;
const dialogs = () => findAll(doc.body, (node) => node.tagName === "DIALOG");
const check = () => act(async () => { await checkSession(answer); });

beforeEach(async () => {
  const dom = installTestDom(new Map());
  doc = dom.doc;
  vi.stubGlobal("fetch", answer);
  // The test DOM has no modal dialogs of its own.
  const create = doc.createElement.bind(doc);
  vi.spyOn(doc, "createElement").mockImplementation((tag: string) => Object.assign(create(tag), tag === "dialog" ? { showModal } : {}));
  showModal.mockReset();
  signedIn = true;
  await checkSession(answer);
  root = createRoot(dom.container as unknown as Element);
  await act(async () => { root.render(<SignedOutPrompt />); });
});
afterEach(async () => {
  signedIn = true;
  await check();
  act(() => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("covers the open page with the sign-in form while this browser is signed out", async () => {
  expect(dialogs()).toEqual([]);
  signedIn = false;
  await check();
  expect(dialogs()).toHaveLength(1);
  expect(showModal).toHaveBeenCalledTimes(1);
  expect(doc.body.textContent).toContain("Sign in to Meridian");

  // Escape does not uncover the page.
  const props = Object.entries(dialogs()[0] as unknown as Record<string, unknown>).find(([key]) => key.startsWith("__reactProps$"))![1] as
    { onCancel(event: unknown): void; onClose(event: unknown): void };
  const preventDefault = vi.fn();
  props.onCancel({ preventDefault });
  expect(preventDefault).toHaveBeenCalled();
  props.onClose({ currentTarget: dialogs()[0] as TestNode });
  expect(showModal).toHaveBeenCalledTimes(2);
});

it("goes away when the code was typed in another tab", async () => {
  signedIn = false;
  await check();
  signedIn = true;
  await act(async () => { doc.dispatchEvent(new Event("visibilitychange")); await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(isSignedOut()).toBe(false);
  expect(dialogs()).toEqual([]);
});
