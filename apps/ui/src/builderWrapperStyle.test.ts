import { describe, expect, it } from "vitest";
import {
  builderWrapperStyle,
  stageHiddenAttr,
  workspaceStageStyle,
} from "./builderWrapperStyle";

describe("builderWrapperStyle", () => {
  it("hides an inactive surface with visibility + offscreen translate, never display:none", () => {
    const style = builderWrapperStyle(false);
    expect(style.visibility).toBe("hidden");
    expect(style.transform).toBe("translateX(-200000px)");
    expect(style.display).toBeUndefined();
    expect(style.pointerEvents).toBe("none");
  });

  it("keeps the hidden surface at full stage size (absolute inset 0, no 0×0 collapse)", () => {
    const style = builderWrapperStyle(false);
    expect(style.position).toBe("absolute");
    expect(style.inset).toBe(0);
  });

  it("shows an active surface without offscreen translate and restores pointer events", () => {
    const style = builderWrapperStyle(true);
    expect(style.visibility).toBe("visible");
    expect(style.transform).toBeUndefined();
    expect(style.pointerEvents).toBe("auto");
    expect(style.position).toBe("absolute");
    expect(style.inset).toBe(0);
  });
});

describe("stageHiddenAttr", () => {
  it("stamps data-stage-hidden on dormant surfaces/stages", () => {
    expect(stageHiddenAttr(false)).toBe("true");
  });

  it("removes data-stage-hidden when the surface/stage is active", () => {
    expect(stageHiddenAttr(true)).toBeUndefined();
  });
});

describe("workspaceStageStyle", () => {
  it("hides inactive workspaces with visibility + offscreen translate while keeping a full box", () => {
    const style = workspaceStageStyle(false);
    expect(style.visibility).toBe("hidden");
    expect(style.transform).toBe("translateX(-200000px)");
    expect(style.position).toBe("absolute");
    expect(style.inset).toBe(0);
    expect(style.width).toBe("100%");
    expect(style.height).toBe("100%");
    expect(style.pointerEvents).toBe("none");
    expect(style.display).toBe("flex");
  });

  it("does not force visibility/transform on the active workspace (inherits surface dormancy)", () => {
    const style = workspaceStageStyle(true);
    expect(style.visibility).toBeUndefined();
    expect(style.transform).toBeUndefined();
    expect(style.position).toBe("relative");
    expect(style.pointerEvents).toBeUndefined();
  });
});
