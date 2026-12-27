import { describe, expect, it } from "vitest";
import { DETAILS_GITHUB_POLL_MS, DETAILS_GITHUB_QUICK_READS, DETAILS_POLL_MS, detailsPollDelay } from "./chatShared";

describe("detailsPollDelay", () => {
  it("keeps the usual pace when GitHub is not being asked", () => {
    expect(detailsPollDelay(true, false, 0)).toBe(DETAILS_POLL_MS);
    expect(detailsPollDelay(false, false, 0)).toBe(15_000);
  });

  it("reads again a second later while GitHub is still being asked, working or at rest", () => {
    expect(detailsPollDelay(false, true, 0)).toBe(DETAILS_GITHUB_POLL_MS);
    expect(detailsPollDelay(true, true, 3)).toBe(DETAILS_GITHUB_POLL_MS);
    expect(detailsPollDelay(false, true, DETAILS_GITHUB_QUICK_READS - 1)).toBe(DETAILS_GITHUB_POLL_MS);
  });

  it("goes back to the usual pace for a GitHub that does not answer", () => {
    expect(detailsPollDelay(false, true, DETAILS_GITHUB_QUICK_READS)).toBe(15_000);
    expect(detailsPollDelay(true, true, DETAILS_GITHUB_QUICK_READS + 4)).toBe(DETAILS_POLL_MS);
  });
});
