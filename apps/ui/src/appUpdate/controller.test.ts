import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  APP_UPDATE_POLL_MS,
  APP_UPDATE_RETURN_CHECK_MS,
  AppUpdateController,
  type AppUpdateClient,
} from "./controller";
import type { AppUpdateStatus } from "../transport/appUpdate";

const STATUS = { channel: "main", updateAvailable: false, checkedAt: "2026-01-01T00:00:00.000Z", lastError: null } as AppUpdateStatus;

function makeClient(): AppUpdateClient & { check: ReturnType<typeof vi.fn> } {
  const refuse = async () => { throw new Error("not used"); };
  return {
    getStatus: vi.fn(async () => STATUS),
    check: vi.fn(async () => STATUS),
    setChannel: refuse,
    apply: refuse,
    switchBack: refuse,
  };
}

describe("update checks from an open page", () => {
  let visibilityState: DocumentVisibilityState;
  let page: EventTarget;
  let win: EventTarget;
  let client: ReturnType<typeof makeClient>;
  let controller: AppUpdateController;
  const hide = () => { visibilityState = "hidden"; page.dispatchEvent(new Event("visibilitychange")); };
  const show = () => { visibilityState = "visible"; page.dispatchEvent(new Event("visibilitychange")); };
  const focus = () => win.dispatchEvent(new Event("focus"));
  /** Lets a started check finish, so the next one is not refused as "already checking". */
  const settle = () => vi.advanceTimersByTimeAsync(0);

  beforeEach(async () => {
    vi.useFakeTimers();
    visibilityState = "visible";
    page = Object.defineProperty(new EventTarget(), "visibilityState", { get: () => visibilityState });
    win = new EventTarget();
    vi.stubGlobal("document", page);
    vi.stubGlobal("window", win);
    client = makeClient();
    controller = new AppUpdateController(client);
    controller.startPolling();
    await settle();
  });

  afterEach(() => {
    controller.stopPolling();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("polls every 5 minutes", async () => {
    expect(APP_UPDATE_POLL_MS).toBe(5 * 60 * 1000);
    expect(client.check).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(APP_UPDATE_POLL_MS - 1);
    expect(client.check).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(client.check).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(APP_UPDATE_POLL_MS);
    expect(client.check).toHaveBeenCalledTimes(2);
  });

  it("checks when the page becomes visible again or regains focus, at most once a minute", async () => {
    expect(APP_UPDATE_RETURN_CHECK_MS).toBe(60 * 1000);
    hide();
    await settle();
    expect(client.check).not.toHaveBeenCalled();

    show();
    await settle();
    expect(client.check).toHaveBeenCalledTimes(1);

    // Visible and focused usually arrive together, and again on every switch back to the tab.
    focus();
    hide();
    show();
    await vi.advanceTimersByTimeAsync(APP_UPDATE_RETURN_CHECK_MS - 1);
    focus();
    await settle();
    expect(client.check).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    focus();
    await settle();
    expect(client.check).toHaveBeenCalledTimes(2);
  });

  it("counts any check toward the minute, and never checks behind a hidden page", async () => {
    await vi.advanceTimersByTimeAsync(APP_UPDATE_RETURN_CHECK_MS);
    await controller.check();
    expect(client.check).toHaveBeenCalledTimes(1);
    focus();
    await settle();
    expect(client.check).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(APP_UPDATE_RETURN_CHECK_MS);
    visibilityState = "hidden";
    focus();
    await settle();
    expect(client.check).toHaveBeenCalledTimes(1);
  });

  it("stops listening when polling stops", async () => {
    controller.stopPolling();
    await vi.advanceTimersByTimeAsync(APP_UPDATE_POLL_MS);
    focus();
    hide();
    show();
    await settle();
    expect(client.check).not.toHaveBeenCalled();
  });
});
