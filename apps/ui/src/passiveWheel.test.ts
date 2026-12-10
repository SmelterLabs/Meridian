import { describe, expect, it, vi } from "vitest";
import { installCtrlArmingWheel, shouldArmNonPassiveWheel } from "./passiveWheel";

describe("passive wheel arming", () => {
  it("shouldArmNonPassiveWheel is true only while ctrl is held", () => {
    expect(shouldArmNonPassiveWheel(false)).toBe(false);
    expect(shouldArmNonPassiveWheel(true)).toBe(true);
  });

  it("arms non-passive wheel on Control keydown and disarms on keyup", () => {
    const listeners = new Map<string, Set<EventListener>>();
    const host = {
      addEventListener: vi.fn((type: string, listener: EventListener) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(listener);
      }),
      removeEventListener: vi.fn((type: string, listener: EventListener) => {
        listeners.get(type)?.delete(listener);
      }),
    } as unknown as Window;

    const onCtrlWheel = vi.fn();
    const cleanup = installCtrlArmingWheel(host, { onCtrlWheel });

    // No wheel listener until Control is pressed
    expect(listeners.get("wheel")?.size ?? 0).toBe(0);

    const keydown = [...(listeners.get("keydown") ?? [])][0];
    keydown({ key: "Control", ctrlKey: true } as unknown as Event);

    expect(host.addEventListener).toHaveBeenCalledWith(
      "wheel",
      expect.any(Function),
      { passive: false },
    );
    expect(listeners.get("wheel")?.size).toBe(1);

    const keyup = [...(listeners.get("keyup") ?? [])][0];
    keyup({ key: "Control", ctrlKey: false } as unknown as Event);
    expect(host.removeEventListener).toHaveBeenCalledWith("wheel", expect.any(Function));
    expect(listeners.get("wheel")?.size ?? 0).toBe(0);

    cleanup();
  });

  it("disarms on window blur", () => {
    const listeners = new Map<string, Set<EventListener>>();
    const host = {
      addEventListener: vi.fn((type: string, listener: EventListener) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(listener);
      }),
      removeEventListener: vi.fn((type: string, listener: EventListener) => {
        listeners.get(type)?.delete(listener);
      }),
    } as unknown as Window;

    installCtrlArmingWheel(host, { onCtrlWheel: vi.fn() });
    const keydown = [...(listeners.get("keydown") ?? [])][0];
    keydown({ key: "Control", ctrlKey: true } as unknown as Event);
    expect(listeners.get("wheel")?.size).toBe(1);

    const blur = [...(listeners.get("blur") ?? [])][0];
    blur({} as Event);
    expect(listeners.get("wheel")?.size ?? 0).toBe(0);
  });
});
