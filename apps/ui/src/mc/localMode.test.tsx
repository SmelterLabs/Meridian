import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const transportCall = vi.fn();
vi.mock("../transport", () => ({
  getTransport: () => ({ call: transportCall }),
}));

import { LOCAL_MODE_WARNING, LocalModeBanner, resolveLocalMode } from "./localMode";

describe("resolveLocalMode", () => {
  beforeEach(() => {
    transportCall.mockReset();
  });

  it("uses the transport seam by default", async () => {
    transportCall.mockResolvedValue({ active: true });

    await expect(resolveLocalMode()).resolves.toBe(false);
    expect(transportCall).toHaveBeenCalledWith("termhost_mode");
  });

  it("is LOCAL when the daemon is inactive", async () => {
    expect(await resolveLocalMode(async () => ({ active: false }))).toBe(true);
  });

  it("is not LOCAL when the daemon is active", async () => {
    expect(await resolveLocalMode(async () => ({ active: true }))).toBe(false);
  });

  it("fails VISIBLE: a rejecting command counts as LOCAL", async () => {
    expect(
      await resolveLocalMode(async () => {
        throw new Error("command not found");
      }),
    ).toBe(true);
  });
});

describe("LocalModeBanner", () => {
  it("renders the full warning when terminals are local", () => {
    const html = renderToStaticMarkup(<LocalModeBanner local={true} />);

    expect(html).toContain('data-testid="mc-local-mode-banner"');
    expect(html).toContain(LOCAL_MODE_WARNING);
  });

  it("renders nothing when terminals are daemon-hosted", () => {
    expect(renderToStaticMarkup(<LocalModeBanner local={false} />)).toBe("");
  });
});
