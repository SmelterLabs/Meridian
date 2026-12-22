import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  MIN_MATERIAL_BYTE_DELTA,
  MIN_PNG_BYTES,
  PNG_MAGIC,
  compareCaptures,
  pngIhdrSize,
  pngMagicOk,
  proofFailures,
  sha256Hex,
} from "./screenshotCompare.mjs";
import { portableArtifactReference } from "./screenshotReport.mjs";

const screenshotSource = readFileSync(fileURLToPath(new URL("./screenshot.mjs", import.meta.url)), "utf8");

function fakePng({ width, height, fill }) {
  const buf = Buffer.alloc(MIN_PNG_BYTES + 16, fill);
  PNG_MAGIC.copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12);
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

describe("screenshotCompare", () => {
  it("rejects a buffer that is not a PNG", () => {
    expect(pngMagicOk(Buffer.from("not a png"))).toBe(false);
    expect(pngIhdrSize(Buffer.from("not a png"))).toBeNull();
  });

  it("reads IHDR width and height off a PNG-shaped buffer", () => {
    const png = fakePng({ width: 1280, height: 720, fill: 0x11 });
    expect(pngMagicOk(png)).toBe(true);
    expect(pngIhdrSize(png)).toEqual({ width: 1280, height: 720 });
  });

  it("treats two identical captures as a failed proof (negative control)", () => {
    const png = fakePng({ width: 1280, height: 720, fill: 0x22 });
    const comparison = compareCaptures(png, png);
    expect(comparison.identical).toBe(true);
    expect(comparison.materialDifference).toBe(false);
    expect(comparison.sha256A).toBe(sha256Hex(png));
    expect(proofFailures(comparison)).toContain("the two captures are byte-identical");
  });

  it("treats two different captures as a material difference", () => {
    const a = fakePng({ width: 1280, height: 720, fill: 0x33 });
    const b = fakePng({ width: 1280, height: 720, fill: 0xcc });
    const comparison = compareCaptures(a, b);
    expect(comparison.identical).toBe(false);
    expect(comparison.sha256A).not.toBe(comparison.sha256B);
    expect(comparison.differingBytes).toBeGreaterThanOrEqual(MIN_MATERIAL_BYTE_DELTA);
    expect(comparison.materialDifference).toBe(true);
    expect(proofFailures(comparison)).toEqual([]);
  });

  it("fails closed on a backgrounded document even when the PNGs differ", () => {
    const a = fakePng({ width: 1280, height: 720, fill: 0x33 });
    const b = fakePng({ width: 1280, height: 720, fill: 0xcc });
    const comparison = compareCaptures(a, b);
    expect(proofFailures(comparison, { hiddenA: true })).toContain(
      "state A was captured with document.hidden=true (backgrounded frame)",
    );
  });

  it("fails closed on an unpainted as-served frame even when the PNGs differ", () => {
    const a = fakePng({ width: 1280, height: 720, fill: 0x33 });
    const b = fakePng({ width: 1280, height: 720, fill: 0xcc });
    const comparison = compareCaptures(a, b);
    expect(proofFailures(comparison, { paintedA: false })).toContain(
      "state A was captured before the served UI painted (blank frame)",
    );
  });

  it("fails closed on a tiny non-screenshot write", () => {
    const tiny = Buffer.concat([PNG_MAGIC, Buffer.from("IHDR")]);
    const comparison = compareCaptures(tiny, tiny);
    const fails = proofFailures(comparison);
    expect(fails.some((f) => f.includes("state A is"))).toBe(true);
  });

  it("fails closed on the measured unpainted cream fill (~4KB)", () => {
    const cream = Buffer.alloc(4259, 0xee);
    PNG_MAGIC.copy(cream, 0);
    cream.writeUInt32BE(13, 8);
    cream.write("IHDR", 12);
    cream.writeUInt32BE(1280, 16);
    cream.writeUInt32BE(720, 20);
    const painted = fakePng({ width: 1280, height: 720, fill: 0xcc });
    const comparison = compareCaptures(cream, painted);
    expect(proofFailures(comparison).some((f) => f.includes("state A is 4259 bytes"))).toBe(true);
  });
});

describe("screenshot proof report", () => {
  it("writes attachment references as portable basenames", () => {
    expect(portableArtifactReference("C:\\Projects\\Meridian\\w4\\apps\\ui\\tools\\rendererCpu\\measurements\\10-screenshot-proof-as-served.png"))
      .toBe("10-screenshot-proof-as-served.png");
    expect(portableArtifactReference("C:\\Users\\dev\\AppData\\Local\\Temp\\meridian-screenshot-x\\changed.png"))
      .toBe("changed.png");
    expect(portableArtifactReference("nested/proof.json")).toBe("proof.json");
  });

  it("does not restore unverifiable server attribution or emit capture paths", () => {
    expect(screenshotSource).not.toMatch(/served_by/);
    expect(screenshotSource).not.toMatch(/png:\s*png[AB]Path/);
    expect(screenshotSource).not.toMatch(/own_chrome_profile:\s*profileDir/);
    expect(screenshotSource).toMatch(/requested_url: opts\.url/);
    expect(screenshotSource).toMatch(/buildTag:/);
  });
});
