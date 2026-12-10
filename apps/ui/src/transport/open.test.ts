import { describe, expect, it, vi } from "vitest";
import { OpenUnavailableError, openExternalUrl, openLocalPath } from "./open";

// No Tauri globals in the test env, so detectEnvironment() reports "browser" —
// which is the environment these two helpers exist for.

const fakeWin = (opened: Window | null) => {
  const open = vi.fn(() => opened);
  return { win: { open } as unknown as Window, open };
};

describe("openExternalUrl (browser)", () => {
  it("opens the URL in a new tab", () => {
    const { win, open } = fakeWin({} as Window);
    openExternalUrl("https://mail.google.com/mail/u/0/", win);
    expect(open).toHaveBeenCalledWith("https://mail.google.com/mail/u/0/", "_blank", "noopener");
  });

  it("reports a blocked window instead of failing silently", () => {
    const { win, open } = fakeWin(null);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    openExternalUrl("https://example.com", win);
    expect(open).toHaveBeenCalled();
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it("ignores an empty URL", () => {
    const { win, open } = fakeWin({} as Window);
    openExternalUrl("", win);
    expect(open).not.toHaveBeenCalled();
  });
});

describe("openLocalPath (browser)", () => {
  it("REJECTS rather than resolving quietly — the caller must show the failure", async () => {
    // The whole bug class: a browser control that swallows its own error looks
    // alive and does nothing.
    await expect(openLocalPath("C:/vault/note.md")).rejects.toBeInstanceOf(OpenUnavailableError);
  });
});
