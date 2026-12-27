/** McRail: roster refresh sequencing (R08). Shared setup: McRail.fixture.tsx. */
import {
  renderRail,
  rerenderRail,
  runEffects,
} from "./McRail.fixture";
import { describe, it, expect, vi } from "vitest";
import { getProfiles } from "../transport/profiles";
import { loadAccountOptions } from "../transport/accounts";
import { PERIODIC_READ_TIMEOUT_MS } from "../transport/readDeadline";
import { getCachedLaunchRoster, resetLaunchRosterForTesting } from "./launchRoster";

describe("McRail roster refresh sequencing (R08)", () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  }

  it("an older poll resolving after a policy-save refresh does not overwrite it", async () => {
    (globalThis as { window?: EventTarget }).window = new EventTarget();
    const previousDocument = (globalThis as unknown as { document?: unknown }).document;
    (globalThis as unknown as { document: { visibilityState: string; addEventListener: () => void; removeEventListener: () => void } }).document = {
      visibilityState: "visible",
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    try {
      resetLaunchRosterForTesting();
      const first = deferred<{ profiles: unknown[] }>();
      const second = deferred<{ profiles: unknown[] }>();
      const never = new Promise<never>(() => {});
      vi.mocked(getProfiles)
        .mockImplementationOnce(() => first.promise as never)
        .mockImplementationOnce(() => second.promise as never)
        .mockImplementation(() => never as never);
      renderRail();
      const unmountFirst = runEffects();
      // A saved Accounts dialog refreshes while the first poll is in flight.
      (globalThis as { window: EventTarget }).window.dispatchEvent(
        new Event("meridian:accounts-changed"),
      );
      const OLD = [{ id: "old", label: "Old", harness: "grok", model: "grok-4.7" }];
      const NEW = [{ id: "new", label: "New", harness: "grok", model: "grok-4.7" }];
      first.resolve({ profiles: OLD });
      await new Promise((resolve) => setTimeout(resolve, 0));
      rerenderRail();
      const unmountSecond = runEffects();
      expect(getCachedLaunchRoster().profiles.map((profile) => profile.id)).toEqual([]);
      second.resolve({ profiles: NEW });
      await new Promise((resolve) => setTimeout(resolve, 0));
      rerenderRail();
      const unmountThird = runEffects();
      unmountFirst();
      unmountSecond();
      unmountThird();
      expect(getCachedLaunchRoster().profiles.map((profile) => profile.id)).toEqual(["new"]);
    } finally {
      delete (globalThis as { window?: EventTarget }).window;
      (globalThis as unknown as { document?: unknown }).document = previousDocument;
      vi.mocked(getProfiles).mockImplementation(async () => ({ profiles: [] }));
      resetLaunchRosterForTesting();
    }
  });

  it("profiles land while the accounts read is still waiting on sign-in checks, and the accounts land when it answers", async () => {
    (globalThis as { window?: EventTarget }).window = new EventTarget();
    const previousDocument = (globalThis as unknown as { document?: unknown }).document;
    (globalThis as unknown as { document: { visibilityState: string; addEventListener: () => void; removeEventListener: () => void } }).document = {
      visibilityState: "visible",
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const getProfilesMock = vi.mocked(getProfiles);
    const loadAccountsMock = vi.mocked(loadAccountOptions);
    const cleanups: Array<() => void> = [];
    try {
      resetLaunchRosterForTesting();
      const accounts = deferred<Awaited<ReturnType<typeof loadAccountOptions>>>();
      getProfilesMock.mockReset();
      getProfilesMock.mockImplementation(async () => ({
        profiles: [{ id: "grok", label: "Grok", harness: "grok", model: "grok-4.7" }],
      }) as never);
      loadAccountsMock.mockImplementationOnce(() => accounts.promise);
      renderRail();
      cleanups.push(runEffects());
      await new Promise((resolve) => setTimeout(resolve, 0));
      rerenderRail();
      cleanups.push(runEffects());
      expect(getCachedLaunchRoster().profiles.map((profile) => profile.id)).toEqual(["grok"]);
      expect(getCachedLaunchRoster().accounts ?? []).toEqual([]);
      accounts.resolve({
        accounts: [{ id: "claude_personal", label: "Invented", provider: "claude" }],
        policy: { policies: [] },
      } as never);
      await new Promise((resolve) => setTimeout(resolve, 0));
      rerenderRail();
      cleanups.push(runEffects());
      expect(getCachedLaunchRoster().accounts?.map((account) => account.id)).toEqual(["claude_personal"]);
      expect(getCachedLaunchRoster().profiles.map((profile) => profile.id)).toEqual(["grok"]);
      // A later accounts poll can hit its deadline before a hung CLI times out.
      // Its successful sibling still updates the rail without losing the last account.
      getProfilesMock.mockResolvedValue({
        profiles: [{ id: "next", label: "Next", harness: "grok", model: "grok-4.7" }],
      } as never);
      loadAccountsMock.mockRejectedValue(new DOMException("Read timed out", "TimeoutError"));
      window.dispatchEvent(new Event("meridian:accounts-changed"));
      await new Promise((resolve) => setTimeout(resolve, 0));
      rerenderRail();
      cleanups.push(runEffects());
      expect(getCachedLaunchRoster().profiles.map((profile) => profile.id)).toEqual(["next"]);
      expect(getCachedLaunchRoster().accounts?.map((account) => account.id)).toEqual(["claude_personal"]);
    } finally {
      cleanups.forEach((cleanup) => cleanup());
      delete (globalThis as { window?: EventTarget }).window;
      (globalThis as unknown as { document?: unknown }).document = previousDocument;
      getProfilesMock.mockImplementation(async () => ({ profiles: [] }));
      loadAccountsMock.mockReset();
      loadAccountsMock.mockImplementation(async () => [] as never);
      resetLaunchRosterForTesting();
    }
  });

  it("a failed profiles read preserves cached identities instead of clearing them", async () => {
    (globalThis as { window?: EventTarget }).window = new EventTarget();
    const previousDocument = (globalThis as unknown as { document?: unknown }).document;
    (globalThis as unknown as { document: { visibilityState: string; addEventListener: () => void; removeEventListener: () => void } }).document = {
      visibilityState: "visible",
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    try {
      resetLaunchRosterForTesting();
      const gate = deferred<{ profiles: unknown[] }>();
      const never = new Promise<never>(() => {});
      const getProfilesMock = vi.mocked(getProfiles);
      getProfilesMock
        .mockImplementationOnce(() => gate.promise as never)
        .mockImplementation(() => never as never);
      const refresh = () => {
        (globalThis as { window: EventTarget }).window.dispatchEvent(
          new Event("meridian:accounts-changed"),
        );
      };
      renderRail();
      const cleanups = [runEffects()];
      gate.resolve({
        profiles: [{ id: "grok", label: "Grok", harness: "grok", model: "grok-4.7" }],
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      rerenderRail();
      cleanups.push(runEffects());
      expect(getCachedLaunchRoster().profiles.map((profile) => profile.id)).toEqual(["grok"]);
      // A failed read preserves the cache…
      getProfilesMock.mockImplementationOnce(() => Promise.reject(new Error("down")));
      refresh();
      await new Promise((resolve) => setTimeout(resolve, 0));
      rerenderRail();
      cleanups.push(runEffects());
      expect(getCachedLaunchRoster().profiles.map((profile) => profile.id)).toEqual(["grok"]);
      // …while an authoritative empty read clears it.
      getProfilesMock.mockImplementationOnce(() => Promise.resolve({ profiles: [] }));
      refresh();
      await new Promise((resolve) => setTimeout(resolve, 0));
      rerenderRail();
      cleanups.push(runEffects());
      cleanups.forEach((cleanup) => cleanup());
      expect(getCachedLaunchRoster().profiles).toEqual([]);
    } finally {
      delete (globalThis as { window?: EventTarget }).window;
      (globalThis as unknown as { document?: unknown }).document = previousDocument;
      vi.mocked(getProfiles).mockImplementation(async () => ({ profiles: [] }));
      resetLaunchRosterForTesting();
    }
  });

  it("a visibility return starts a fresh generation while a poll is in flight (visibility-only)", async () => {
    (globalThis as { window?: EventTarget }).window = new EventTarget();
    const previousDocument = (globalThis as unknown as { document?: unknown }).document;
    let visibilityState = "visible";
    let visibilityListener: (() => void) | undefined;
    (globalThis as unknown as { document: unknown }).document = {
      get visibilityState() {
        return visibilityState;
      },
      addEventListener: (type: string, listener: () => void) => {
        if (type === "visibilitychange") visibilityListener = listener;
      },
      removeEventListener: () => {
        visibilityListener = undefined;
      },
    };
    try {
      resetLaunchRosterForTesting();
      const first = deferred<{ profiles: unknown[] }>();
      const second = deferred<{ profiles: unknown[] }>();
      const never = new Promise<never>(() => {});
      const getProfilesMock = vi.mocked(getProfiles);
      // Call counts accumulate across this file and a stale once-queue would
      // steal these gates: reset before chaining this test's reads.
      getProfilesMock.mockReset();
      getProfilesMock
        .mockImplementationOnce(() => first.promise as never)
        .mockImplementationOnce(() => second.promise as never)
        .mockImplementation(() => never as never);
      renderRail();
      const cleanups = [runEffects()];
      expect(getProfilesMock).toHaveBeenCalledTimes(1);
      expect(getProfilesMock).toHaveBeenLastCalledWith({ timeoutMs: PERIODIC_READ_TIMEOUT_MS });
      expect(loadAccountOptions).toHaveBeenLastCalledWith({ timeoutMs: PERIODIC_READ_TIMEOUT_MS });
      // Hide, then return while the first read is still unresolved. No
      // meridian:accounts-changed event is dispatched anywhere in this test:
      // the return alone must start a newer generation.
      visibilityState = "hidden";
      visibilityListener?.();
      expect(getProfilesMock).toHaveBeenCalledTimes(1);
      visibilityState = "visible";
      visibilityListener?.();
      expect(getProfilesMock).toHaveBeenCalledTimes(1);
      const OLD = [{ id: "old", label: "Old", harness: "grok", model: "grok-4.7" }];
      const NEW = [{ id: "new", label: "New", harness: "grok", model: "grok-4.7" }];
      first.resolve({ profiles: OLD });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(getCachedLaunchRoster().profiles.map((profile) => profile.id)).toEqual([]);
      expect(getProfilesMock).toHaveBeenCalledTimes(2);
      // The pre-hide response resolves last and must go stale.
      second.resolve({ profiles: NEW });
      await new Promise((resolve) => setTimeout(resolve, 0));
      rerenderRail();
      cleanups.push(runEffects());
      cleanups.forEach((cleanup) => cleanup());
      expect(getCachedLaunchRoster().profiles.map((profile) => profile.id)).toEqual(["new"]);
    } finally {
      delete (globalThis as { window?: EventTarget }).window;
      (globalThis as unknown as { document?: unknown }).document = previousDocument;
      vi.mocked(getProfiles).mockImplementation(async () => ({ profiles: [] }));
      resetLaunchRosterForTesting();
    }
  });
});
