import { describe, it, expect, vi } from "vitest";
import { runBrowserBrowse, type FolderPick } from "./folderBrowse";

describe("runBrowserBrowse (production browser folder pick)", () => {
  it("launches exactly once with the daemon-returned absolute folder", async () => {
    const onFolder = vi.fn();
    const onError = vi.fn();
    await runBrowserBrowse({
      pick: () => Promise.resolve({ folder: "C:\\dev\\Atlas" }),
      onFolder,
      onError,
    });
    expect(onFolder).toHaveBeenCalledTimes(1);
    expect(onFolder).toHaveBeenCalledWith("C:\\dev\\Atlas");
    expect(onError).not.toHaveBeenCalled();
  });

  it("is a quiet no-op on cancel (null folder): no launch, no error", async () => {
    const onFolder = vi.fn();
    const onError = vi.fn();
    await runBrowserBrowse({
      pick: () => Promise.resolve({ folder: null }),
      onFolder,
      onError,
    });
    expect(onFolder).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("treats an empty-string folder as cancel, not a launch", async () => {
    const onFolder = vi.fn();
    const onError = vi.fn();
    await runBrowserBrowse({
      pick: () => Promise.resolve({ folder: "" }),
      onFolder,
      onError,
    });
    expect(onFolder).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("surfaces a daemon/transport failure and never launches", async () => {
    const onFolder = vi.fn();
    const onError = vi.fn();
    await runBrowserBrowse({
      pick: () => Promise.reject(new Error("daemon unreachable")),
      onFolder,
      onError,
    });
    expect(onFolder).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith("daemon unreachable");
  });

  it("falls back to a readable message when the error has no message", async () => {
    const onError = vi.fn();
    await runBrowserBrowse({
      pick: () => Promise.reject("boom"),
      onFolder: vi.fn(),
      onError,
    });
    expect(onError).toHaveBeenCalledWith("Could not open the folder picker.");
  });

  it("is single-flight: rapid duplicate calls launch at most one chooser", async () => {
    const inFlight = { current: false };
    let resolvePick: (v: FolderPick) => void = () => {};
    const pick = vi.fn(
      () => new Promise<FolderPick>((resolve) => (resolvePick = resolve)),
    );
    const onFolder = vi.fn();
    const onError = vi.fn();

    // First call opens the chooser (pick pending); second call while it is open
    // must be ignored — one native dialog only.
    const first = runBrowserBrowse({ pick, onFolder, onError, inFlight });
    const second = runBrowserBrowse({ pick, onFolder, onError, inFlight });
    await second;
    expect(pick).toHaveBeenCalledTimes(1);

    // After the first resolves, the guard clears so a later Browse works again.
    resolvePick({ folder: "C:\\dev\\Atlas" });
    await first;
    expect(onFolder).toHaveBeenCalledTimes(1);
    expect(inFlight.current).toBe(false);

    await runBrowserBrowse({
      pick: () => Promise.resolve({ folder: "C:\\dev\\Relay" }),
      onFolder,
      onError,
      inFlight,
    });
    expect(onFolder).toHaveBeenCalledTimes(2);
  });
});
