import { describe, expect, it } from "vitest";
import { canonicalTimeZone, clockTime, knownTimeZones, zoneLabel } from "./clockZones";

describe("clock zones", () => {
  it("names a zone by its city", () => {
    expect(zoneLabel("UTC")).toBe("UTC");
    expect(zoneLabel("Europe/Paris")).toBe("Paris");
    expect(zoneLabel("America/New_York")).toBe("New York");
    expect(zoneLabel("America/Argentina/Buenos_Aires")).toBe("Buenos Aires");
  });

  it("tells the time in a zone, 24-hour, and says null for a zone that does not exist", () => {
    const date = new Date("2026-01-15T18:47:00Z");
    expect(clockTime(date, "UTC")).toBe("18:47");
    expect(clockTime(date, "Asia/Tokyo")).toBe("03:47");
    expect(clockTime(date, "Nowhere/Land")).toBeNull();
    expect(clockTime(date)).toMatch(/^\d\d:\d\d$/);
  });

  it("gives a typed zone its proper name, or null", () => {
    expect(canonicalTimeZone(" europe/paris ")).toBe("Europe/Paris");
    expect(canonicalTimeZone("utc")).toBe("UTC");
    expect(canonicalTimeZone("Paris")).toBeNull();
    expect(canonicalTimeZone("")).toBeNull();
  });

  it("suggests UTC along with the zones the browser knows", () => {
    expect(knownTimeZones()).toContain("UTC");
  });
});
