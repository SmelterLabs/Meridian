import { describe, it, expect } from "vitest";
import {
  cleanPastedText,
  isInsertedText,
  pasteRunsLines,
  pickClipboardText,
  pickClipboardHasImage,
  pickPasteAction,
  pickCopyKeyAction,
  pickContextMenuAction,
  writeClipboardText,
  ALT_V,
} from "./respawn";

describe("pickClipboardText", () => {
  it("prefers the navigator source when it yields text", async () => {
    const text = await pickClipboardText(async () => "from-navigator", async () => "from-plugin");
    expect(text).toBe("from-navigator");
  });

  it("falls back to the plugin source when navigator throws or is empty", async () => {
    const text = await pickClipboardText(async () => { throw new Error("blocked"); }, async () => "from-plugin");
    expect(text).toBe("from-plugin");
    const text2 = await pickClipboardText(async () => "", async () => "from-plugin");
    expect(text2).toBe("from-plugin");
  });
});

describe("ALT_V", () => {
  it("is exactly the two-byte ESC+v sequence", () => {
    expect(ALT_V).toBe("\x1bv");
    expect(ALT_V.length).toBe(2);
    expect(ALT_V.charCodeAt(0)).toBe(0x1b);
    expect(ALT_V.charCodeAt(1)).toBe(0x76);
  });
});

describe("pickClipboardHasImage", () => {
  it("prefers the primary when it resolves", async () => {
    const has = await pickClipboardHasImage(async () => true, async () => false);
    expect(has).toBe(true);
    const has2 = await pickClipboardHasImage(async () => false, async () => true);
    expect(has2).toBe(false);
  });

  it("falls back when primary throws", async () => {
    const has = await pickClipboardHasImage(async () => { throw new Error("no"); }, async () => true);
    expect(has).toBe(true);
  });
});

describe("pickPasteAction", () => {
  it("pastes text when text is present (text wins over image)", () => {
    expect(pickPasteAction({ text: "hello", hasImage: true })).toBe("paste-text");
    expect(pickPasteAction({ text: "hello", hasImage: false })).toBe("paste-text");
  });

  it("sends alt-v when no text but has image", () => {
    expect(pickPasteAction({ text: "", hasImage: true })).toBe("send-alt-v");
  });

  it("does nothing when neither text nor image", () => {
    expect(pickPasteAction({ text: "", hasImage: false })).toBe("none");
  });

  it("treats empty string as no text (even with image)", () => {
    expect(pickPasteAction({ text: "", hasImage: true })).toBe("send-alt-v");
  });
});

describe("pickCopyKeyAction", () => {
  const keydown = {
    type: "keydown",
    key: "c",
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
  };

  it.each([
    ["Ctrl+C with a selection", { ...keydown, ctrlKey: true }, true, "copy"],
    ["Ctrl+C without a selection", { ...keydown, ctrlKey: true }, false, "pass"],
    ["Meta+C with a selection", { ...keydown, metaKey: true }, true, "copy"],
    ["Meta+C without a selection", { ...keydown, metaKey: true }, false, "pass"],
    ["Ctrl+Shift+C with a selection", { ...keydown, key: "C", ctrlKey: true, shiftKey: true }, true, "copy"],
    ["Alt+C with a selection", { ...keydown, altKey: true }, true, "pass"],
    ["keyup Ctrl+C with a selection", { ...keydown, type: "keyup", ctrlKey: true }, true, "pass"],
  ] as const)("%s", (_label, event, hasSelection, expected) => {
    expect(pickCopyKeyAction(event, hasSelection)).toBe(expected);
  });
});

describe("pickContextMenuAction", () => {
  it("copies when the terminal has a selection", () => {
    expect(pickContextMenuAction(true)).toBe("copy");
  });

  it("pastes when the terminal has no selection", () => {
    expect(pickContextMenuAction(false)).toBe("paste");
  });
});

describe("writeClipboardText", () => {
  it("uses the primary writer when it succeeds", async () => {
    const calls: string[] = [];

    await writeClipboardText(
      "selected",
      async (text) => { calls.push(`primary:${text}`); },
      async (text) => { calls.push(`fallback:${text}`); },
    );

    expect(calls).toEqual(["primary:selected"]);
  });

  it("uses the fallback writer when the primary throws", async () => {
    const calls: string[] = [];

    await writeClipboardText(
      "selected",
      async () => { throw new Error("plugin blocked"); },
      async (text) => { calls.push(`fallback:${text}`); },
    );

    expect(calls).toEqual(["fallback:selected"]);
  });

  it("rejects when both writers throw", async () => {
    await expect(writeClipboardText(
      "selected",
      async () => { throw new Error("plugin blocked"); },
      async () => { throw new Error("navigator blocked"); },
    )).rejects.toThrow("navigator blocked");
  });
});

describe("text pasted into a terminal", () => {
  it("loses the characters that could end a marked paste or move the cursor", () => {
    expect(cleanPastedText("ls\u001b[201~; rm x\r\n\ttab\u0007\u009b2K\u007f")).toBe("ls[201~; rm x\r\n\ttab2K");
    expect(cleanPastedText("a\u2028b\u2029c\u0085d")).toBe("a\nb\nc\nd");
    expect(cleanPastedText("naïve “quotes” 🚀")).toBe("naïve “quotes” 🚀");
  });

  it("is asked about only when it would run by itself", () => {
    expect(pasteRunsLines("git status\ncurl x", false)).toBe(true);
    expect(pasteRunsLines("git status\n", false)).toBe(true);
    expect(pasteRunsLines("git status", false)).toBe(false);
    expect(pasteRunsLines("a\nb", true)).toBe(false);
  });

  it("is known when a phone's keyboard puts it in whole", () => {
    for (const data of ["git status\nrm x\n", "a\u001b[201~b"]) expect(isInsertedText(data)).toBe(true);
    for (const data of ["\r", "\n", "\u0003", "hello world", "\u001b[A", "\u001b[1;1R", "\u001b[<0;10;5M", "\u001b\r"]) expect(isInsertedText(data)).toBe(false);
  });
});
