import { describe, expect, it } from "vitest";

import { meridianPath, resolveMeridianBasePath } from "./appPath";

describe("Meridian mount paths", () => {
  it("keeps direct-root routes at the root", () => {
    expect(resolveMeridianBasePath("/")).toBe("");
    expect(meridianPath("assets/app.js", "/")).toBe("/assets/app.js");
  });

  it("prefixes routes at the `/chat/` mount, including deep links", () => {
    expect(resolveMeridianBasePath("/chat")).toBe("/chat");
    expect(resolveMeridianBasePath("/chat/")).toBe("/chat");
    expect(resolveMeridianBasePath("/chat/room/123")).toBe("/chat");
    expect(meridianPath("token-bootstrap", "/chat/")).toBe(
      "/chat/token-bootstrap",
    );
  });

  it("does not mistake a similarly named root route for the mount", () => {
    expect(resolveMeridianBasePath("/chatty")).toBe("");
    expect(meridianPath("termhost-ws", "/chatty")).toBe("/termhost-ws");
  });
});
