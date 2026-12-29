import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHAT_TARGET_MARK, CHAT_TARGET_MARK_MS, showChatTarget } from "./chatTarget";

interface Place { focused: string[]; scrolled: ScrollIntoViewOptions[]; marks: Map<string, string>; disabled?: boolean }

/** One place in the conversation: it records what is done to it, and holds one control. */
function place(control: "textarea" | "button:not([disabled])" | null): Place & HTMLElement {
  const seen: Place = { focused: [], scrolled: [], marks: new Map() };
  return Object.assign(seen, {
    offsetWidth: 0,
    scrollIntoView: (options: ScrollIntoViewOptions) => { seen.scrolled.push(options); },
    setAttribute: (name: string, value: string) => { seen.marks.set(name, value); },
    removeAttribute: (name: string) => { seen.marks.delete(name); },
    querySelector: (selector: string) => selector === control ? { focus: () => { seen.focused.push(selector); } } : null,
  }) as unknown as Place & HTMLElement;
}

const root = (places: Record<string, HTMLElement>) => ({
  querySelector: (selector: string) => Object.entries(places).find(([part]) => selector.includes(part))?.[1] ?? null,
}) as unknown as HTMLElement;

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("taking the person to a place in the conversation", () => {
  it("scrolls the message box into view, puts the cursor in it and marks it for a moment", () => {
    const box = place("textarea");
    expect(showChatTarget(root({ "composer-card": box }), "composer", false)).toBe(true);
    expect(box.focused).toEqual(["textarea"]);
    expect(box.scrolled).toEqual([{ behavior: "smooth", block: "nearest" }]);
    expect(box.marks.get(CHAT_TARGET_MARK)).toBe("true");
    vi.advanceTimersByTime(CHAT_TARGET_MARK_MS);
    expect(box.marks.size).toBe(0);
  });

  it("marks it again for its whole time when it is pressed again", () => {
    const box = place("textarea");
    const page = root({ "composer-card": box });
    showChatTarget(page, "composer", false);
    vi.advanceTimersByTime(CHAT_TARGET_MARK_MS - 100);
    showChatTarget(page, "composer", false);
    vi.advanceTimersByTime(CHAT_TARGET_MARK_MS - 100);
    expect(box.marks.get(CHAT_TARGET_MARK)).toBe("true");
    vi.advanceTimersByTime(100);
    expect(box.marks.size).toBe(0);
  });

  it("does not glide there when motion is reduced", () => {
    const box = place("textarea");
    showChatTarget(root({ "composer-card": box }), "composer", true);
    expect(box.scrolled).toEqual([{ behavior: "auto", block: "nearest" }]);
    expect(box.marks.get(CHAT_TARGET_MARK)).toBe("true");
  });

  it("puts the focus on the first answer of an approval, and on the plan's first control", () => {
    for (const [target, part] of [["approval", "project-chat-approval"], ["plan", "plan-progress-track"]] as const) {
      const box = place("textarea");
      const there = place("button:not([disabled])");
      showChatTarget(root({ "composer-card": box, [part]: there }), target, false);
      expect(there.focused).toEqual(["button:not([disabled])"]);
      expect(there.marks.get(CHAT_TARGET_MARK)).toBe("true");
      expect(box.focused).toEqual([]);
      expect(box.marks.size).toBe(0);
    }
  });

  it("falls back to the message box when the approval has gone, so a press is never without effect", () => {
    const box = place("textarea");
    expect(showChatTarget(root({ "composer-card": box }), "approval", false)).toBe(true);
    expect(box.focused).toEqual(["textarea"]);
    expect(box.marks.get(CHAT_TARGET_MARK)).toBe("true");
    expect(showChatTarget(null, "composer", false)).toBe(false);
  });
});
