import { afterEach, describe, expect, it, vi } from "vitest";
import { HOME_BASE_FOLDER } from "./homeBase";
import { persistProjectOrder, reorderPinnedProjects } from "./projectActions";
import { PROJECTS_CHANGED_EVENT } from "./workspaceStorage";
import { getTransport } from "../transport";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("reorderPinnedProjects", () => {
  const base = [
    { key: "home-base", folder: HOME_BASE_FOLDER, pinned: true, order: 0 },
    { key: "alpha", folder: "C:/Projects/Alpha", pinned: true, order: 1 },
    { key: "beta", folder: "C:/Projects/Beta", pinned: true, order: 2 },
    { key: "delta", folder: "C:/Projects/Delta", pinned: false, order: 3 },
    { key: "epsilon", folder: "C:/Projects/Epsilon", pinned: false, order: 4 },
  ];

  it("moves a pinned project before another pinned project and renumbers all order ranks", () => {
    const next = reorderPinnedProjects(base, "beta", "home-base", "before");
    expect(next?.map((p) => [p.key, p.order])).toEqual([
      ["beta", 0],
      ["home-base", 1],
      ["alpha", 2],
      ["delta", 3],
      ["epsilon", 4],
    ]);
  });

  it("moves a pinned project after another pinned project while keeping unpinned order intact", () => {
    const next = reorderPinnedProjects(base, "home-base", "beta", "after");
    expect(next?.map((p) => [p.key, p.order])).toEqual([
      ["alpha", 0],
      ["beta", 1],
      ["home-base", 2],
      ["delta", 3],
      ["epsilon", 4],
    ]);
  });

  it("returns null for unpinned source or target, same project, or no-op drops", () => {
    expect(reorderPinnedProjects(base, "delta", "alpha", "before")).toBeNull();
    expect(reorderPinnedProjects(base, "alpha", "delta", "after")).toBeNull();
    expect(reorderPinnedProjects(base, "alpha", "alpha", "before")).toBeNull();
    expect(reorderPinnedProjects(base, "home-base", "alpha", "before")).toBeNull();
    expect(reorderPinnedProjects(base, "alpha", "home-base", "after")).toBeNull();
  });
});

describe("persistProjectOrder", () => {
  it("persists every folder including Home Base and notifies other views", async () => {
    const callSpy = vi.spyOn(getTransport(), "call").mockResolvedValue({ ok: true } as never);
    const events: string[] = [];
    vi.stubGlobal("window", {
      dispatchEvent: (event: Event) => {
        events.push(event.type);
        return true;
      },
    });

    const folders = ["C:/Projects/Alpha", "C:/Projects/Beta", HOME_BASE_FOLDER, "C:/Projects/Delta"];
    await persistProjectOrder(folders);

    expect(callSpy).toHaveBeenCalledExactlyOnceWith("projects_set_order", { order: folders });
    expect(events).toEqual([PROJECTS_CHANGED_EVENT]);
  });
});
