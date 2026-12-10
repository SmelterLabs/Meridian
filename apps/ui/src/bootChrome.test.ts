import { describe, expect, it, vi } from "vitest";
import { installExternalLinkGuard } from "./bootChrome";

describe("installExternalLinkGuard", () => {
  it("opens off-origin http(s) anchors via the opener and prevents navigation", () => {
    const openUrl = vi.fn().mockResolvedValue(undefined);
    const listeners: Array<(e: Event) => void> = [];
    const doc = { addEventListener: (_: string, l: (e: Event) => void) => listeners.push(l) };
    installExternalLinkGuard({ document: doc as unknown as Document, origin: "http://127.0.0.1:8730", openUrl });
    const a = { href: "https://example.com/x" };
    const e = { target: { closest: () => a }, preventDefault: vi.fn() };
    listeners[0](e as unknown as Event);
    expect(e.preventDefault).toHaveBeenCalled();
    expect(openUrl).toHaveBeenCalledWith("https://example.com/x");
  });

  it("lets same-origin anchors navigate normally", () => {
    const openUrl = vi.fn();
    const listeners: Array<(e: Event) => void> = [];
    const doc = { addEventListener: (_: string, l: (e: Event) => void) => listeners.push(l) };
    installExternalLinkGuard({ document: doc as unknown as Document, origin: "http://127.0.0.1:8730", openUrl });
    const e = { target: { closest: () => ({ href: "http://127.0.0.1:8730/builder/" }) }, preventDefault: vi.fn() };
    listeners[0](e as unknown as Event);
    expect(e.preventDefault).not.toHaveBeenCalled();
    expect(openUrl).not.toHaveBeenCalled();
  });
});

