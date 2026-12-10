/** McRail: roster refresh sequencing (R08). Shared setup: McRail.fixture.tsx. */
import {
  invokeMock,
  renderRail,
  rerenderRail,
  runEffects,
} from "./McRail.fixture";
import { describe, it, expect, vi } from "vitest";
import { getProfiles } from "../transport/profiles";
import { getCachedSeatRoster, resetSeatRosterForTesting, seatRetirementBlocked } from "./seatPresentation";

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
      resetSeatRosterForTesting();
      const first = deferred<{ profiles: unknown[] }>();
      const second = deferred<{ profiles: unknown[] }>();
      const never = new Promise<never>(() => {});
      vi.mocked(getProfiles)
        .mockImplementationOnce(() => first.promise as never)
        .mockImplementationOnce(() => second.promise as never)
        .mockImplementation(() => never as never);
      const project = {
        name: "Atlas",
        folder: "C:\\dev\\Atlas",
        createdAt: "",
        lastActiveAt: "",
        workers: [],
      };
      renderRail({ fleetProject: project as never });
      const unmountFirst = runEffects();
      // A saved Accounts dialog refreshes while the first poll is in flight.
      (globalThis as { window: EventTarget }).window.dispatchEvent(
        new Event("meridian:accounts-changed"),
      );
      const OLD = [{ id: "old", label: "Old", harness: "grok", model: "grok-4.7" }];
      const NEW = [{ id: "new", label: "New", harness: "grok", model: "grok-4.7" }];
      first.resolve({ profiles: OLD });
      await new Promise((resolve) => setTimeout(resolve, 0));
      rerenderRail({ fleetProject: project as never });
      const unmountSecond = runEffects();
      expect(getCachedSeatRoster().profiles.map((profile) => profile.id)).toEqual([]);
      second.resolve({ profiles: NEW });
      await new Promise((resolve) => setTimeout(resolve, 0));
      rerenderRail({ fleetProject: project as never });
      const unmountThird = runEffects();
      unmountFirst();
      unmountSecond();
      unmountThird();
      expect(getCachedSeatRoster().profiles.map((profile) => profile.id)).toEqual(["new"]);
    } finally {
      delete (globalThis as { window?: EventTarget }).window;
      (globalThis as unknown as { document?: unknown }).document = previousDocument;
      vi.mocked(getProfiles).mockImplementation(async () => ({ profiles: [] }));
      resetSeatRosterForTesting();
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
      resetSeatRosterForTesting();
      const gate = deferred<{ profiles: unknown[] }>();
      const never = new Promise<never>(() => {});
      const getProfilesMock = vi.mocked(getProfiles);
      getProfilesMock
        .mockImplementationOnce(() => gate.promise as never)
        .mockImplementation(() => never as never);
      const project = {
        name: "Atlas",
        folder: "C:\\dev\\Atlas",
        createdAt: "",
        lastActiveAt: "",
        workers: [],
      };
      const refresh = () => {
        (globalThis as { window: EventTarget }).window.dispatchEvent(
          new Event("meridian:accounts-changed"),
        );
      };
      renderRail({ fleetProject: project as never });
      const cleanups = [runEffects()];
      gate.resolve({
        profiles: [{ id: "grok", label: "Grok", harness: "grok", model: "grok-4.7" }],
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      rerenderRail({ fleetProject: project as never });
      cleanups.push(runEffects());
      expect(getCachedSeatRoster().profiles.map((profile) => profile.id)).toEqual(["grok"]);
      // A failed read preserves the cache…
      getProfilesMock.mockImplementationOnce(() => Promise.reject(new Error("down")));
      refresh();
      await new Promise((resolve) => setTimeout(resolve, 0));
      rerenderRail({ fleetProject: project as never });
      cleanups.push(runEffects());
      expect(getCachedSeatRoster().profiles.map((profile) => profile.id)).toEqual(["grok"]);
      // …while an authoritative empty read clears it.
      getProfilesMock.mockImplementationOnce(() => Promise.resolve({ profiles: [] }));
      refresh();
      await new Promise((resolve) => setTimeout(resolve, 0));
      rerenderRail({ fleetProject: project as never });
      cleanups.push(runEffects());
      cleanups.forEach((cleanup) => cleanup());
      expect(getCachedSeatRoster().profiles).toEqual([]);
    } finally {
      delete (globalThis as { window?: EventTarget }).window;
      (globalThis as unknown as { document?: unknown }).document = previousDocument;
      vi.mocked(getProfiles).mockImplementation(async () => ({ profiles: [] }));
      resetSeatRosterForTesting();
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
      resetSeatRosterForTesting();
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
      const project = {
        name: "Atlas",
        folder: "C:\\dev\\Atlas",
        createdAt: "",
        lastActiveAt: "",
        workers: [],
      };
      renderRail({ fleetProject: project as never });
      const cleanups = [runEffects()];
      expect(getProfilesMock).toHaveBeenCalledTimes(1);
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
      expect(getCachedSeatRoster().profiles.map((profile) => profile.id)).toEqual([]);
      expect(getProfilesMock).toHaveBeenCalledTimes(2);
      // The pre-hide response resolves last and must go stale.
      second.resolve({ profiles: NEW });
      await new Promise((resolve) => setTimeout(resolve, 0));
      rerenderRail({ fleetProject: project as never });
      cleanups.push(runEffects());
      cleanups.forEach((cleanup) => cleanup());
      expect(getCachedSeatRoster().profiles.map((profile) => profile.id)).toEqual(["new"]);
    } finally {
      delete (globalThis as { window?: EventTarget }).window;
      (globalThis as unknown as { document?: unknown }).document = previousDocument;
      vi.mocked(getProfiles).mockImplementation(async () => ({ profiles: [] }));
      resetSeatRosterForTesting();
    }
  });

  it("failed and malformed pty reads keep the last-known sessions; only an authoritative empty clears them", async () => {
    (globalThis as { window?: EventTarget }).window = new EventTarget();
    const previousDocument = (globalThis as unknown as { document?: unknown }).document;
    (globalThis as unknown as { document: { visibilityState: string; addEventListener: () => void; removeEventListener: () => void } }).document = {
      visibilityState: "visible",
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const previousInvoke = invokeMock.getMockImplementation();
    try {
      resetSeatRosterForTesting();
      // This test's polls must resolve their profiles reads: drop any stale
      // once-queue and pin the inert empty answer for the whole test.
      const getProfilesMock = vi.mocked(getProfiles);
      getProfilesMock.mockReset();
      getProfilesMock.mockImplementation(async () => ({ profiles: [] }));
      let ptyNext: unknown = [
        { folder: "C:\\dev\\Atlas-w1", id: "pty-1" },
      ];
      invokeMock.mockImplementation(async (command: string) =>
        command === "pty_list_sessions"
          ? (typeof ptyNext === "function" ? (ptyNext as () => unknown)() : ptyNext)
          : undefined,
      );
      const project = {
        name: "Atlas",
        folder: "C:\\dev\\Atlas",
        createdAt: "",
        lastActiveAt: "",
        workers: [],
      };
      const seat = { id: "atlas-w1", folder: "C:\\dev\\Atlas-w1" };
      const cleanups: Array<() => void> = [];
      const sync = async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        rerenderRail({ fleetProject: project as never });
        cleanups.push(runEffects());
      };
      const refresh = () => {
        (globalThis as { window: EventTarget }).window.dispatchEvent(
          new Event("meridian:accounts-changed"),
        );
      };
      // A guard read from the roster cache, the way the retire confirm's
      // roster view and other surfaces consume it — not the confirm-time
      // proof, which has its own fail-closed path.
      const rosterBlocksRetirement = () =>
        seatRetirementBlocked(seat, {
          rows: [],
          ptySessions: getCachedSeatRoster().ptySessions ?? [],
        });
      renderRail({ fleetProject: project as never });
      cleanups.push(runEffects());
      await sync();
      expect(getCachedSeatRoster().ptySessions).toEqual([
        { id: "pty-1", folder: "C:\\dev\\Atlas-w1" },
      ]);
      expect(rosterBlocksRetirement()).toBe(true);
      // A rejected read is unavailable: last-known sessions stand.
      ptyNext = () => Promise.reject(new Error("pty down"));
      refresh();
      await sync();
      expect(getCachedSeatRoster().ptySessions).toEqual([
        { id: "pty-1", folder: "C:\\dev\\Atlas-w1" },
      ]);
      expect(rosterBlocksRetirement()).toBe(true);
      // A malformed (non-array) read is unavailable too.
      ptyNext = { sessions: [] };
      refresh();
      await sync();
      expect(getCachedSeatRoster().ptySessions).toEqual([
        { id: "pty-1", folder: "C:\\dev\\Atlas-w1" },
      ]);
      expect(rosterBlocksRetirement()).toBe(true);
      // Only a valid authoritative empty list clears the cache.
      for (const malformed of [[null], [{ id: 42, folder: seat.folder }], [{ id: "pty", folder: null }], ["bad"], [{ id: "pty" }]]) {
        ptyNext = malformed;
        refresh(); await sync();
        expect(getCachedSeatRoster().ptySessions).toEqual([{ id: "pty-1", folder: seat.folder }]);
        expect(rosterBlocksRetirement()).toBe(true);
      }
      ptyNext = [];
      refresh();
      await sync();
      cleanups.forEach((cleanup) => cleanup());
      expect(getCachedSeatRoster().ptySessions).toEqual([]);
      expect(rosterBlocksRetirement()).toBe(false);
    } finally {
      delete (globalThis as { window?: EventTarget }).window;
      (globalThis as unknown as { document?: unknown }).document = previousDocument;
      invokeMock.mockImplementation(previousInvoke ?? (async () => undefined));
      vi.mocked(getProfiles).mockImplementation(async () => ({ profiles: [] }));
      resetSeatRosterForTesting();
    }
  });
});
