import { expect, it } from "vitest";
import { RequestRate, REQUESTS_PER_MINUTE } from "./request-rate.js";

it("takes the limit within any minute, and then one for each request that is a minute old", () => {
  let now = 5_000;
  const rate = new RequestRate(3, () => now);
  for (const at of [5_000, 15_000, 25_000]) { now = at; expect(rate.take("send")).toBe(0); }
  now = 30_000;
  expect(rate.take("send")).toBe(35_000);
  // A refused request is not counted, so trying again and again does not make the wait longer.
  now = 64_999;
  expect(rate.take("send")).toBe(1);
  now = 65_000;
  expect(rate.take("send")).toBe(0);
  expect(rate.take("send")).toBe(10_000);
});

it("counts each kind of request apart", () => {
  const rate = new RequestRate(1, () => 0);
  expect(rate.take("send")).toBe(0);
  expect(rate.take("create")).toBe(0);
  expect(rate.take("send")).toBeGreaterThan(0);
});

it("takes one a second for as long as it lasts", () => {
  let now = 0;
  const rate = new RequestRate(undefined, () => now);
  for (let i = 0; i < REQUESTS_PER_MINUTE * 3; i++) { expect(rate.take("send")).toBe(0); now += 1_000; }
});
