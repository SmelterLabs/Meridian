import { describe, it, expect } from "vitest";
import { ptyDataEvent, ptyExitEvent } from "./ptyEvents";

describe("ptyEvents", () => {
  it("builds per-id event names matching the Rust convention", () => {
    expect(ptyDataEvent("term-1-abcd1234")).toBe("pty:data:term-1-abcd1234");
    expect(ptyExitEvent("term-1-abcd1234")).toBe("pty:exit:term-1-abcd1234");
  });
});
