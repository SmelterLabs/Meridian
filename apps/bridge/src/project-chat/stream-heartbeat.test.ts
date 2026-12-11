import type { ServerResponse } from "node:http";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { STREAM_HEARTBEAT_MS, keepStreamAlive } from "./stream-heartbeat.js";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function response() {
  const stream = new PassThrough();
  const written: string[] = [];
  stream.on("data", (chunk: Buffer) => written.push(chunk.toString()));
  return { res: stream as unknown as ServerResponse, stream, written };
}

it("writes an empty line on an idle stream every few seconds, which no reader takes for an event", () => {
  const { res, written } = response();
  keepStreamAlive(res);
  vi.advanceTimersByTime(STREAM_HEARTBEAT_MS - 1);
  expect(written).toEqual([]);
  vi.advanceTimersByTime(1);
  vi.advanceTimersByTime(STREAM_HEARTBEAT_MS * 2);
  expect(written).toEqual(["\n", "\n", "\n"]);
  // A reader that skips blank lines, as every reader of these streams does, sees nothing.
  expect(written.join("").split("\n").filter((line) => line.trim())).toEqual([]);
});

it("stops when the stream closes and never writes to one that has ended", () => {
  const { res, stream, written } = response();
  keepStreamAlive(res, 1_000);
  vi.advanceTimersByTime(1_000);
  stream.destroy();
  stream.emit("close");
  vi.advanceTimersByTime(60_000);
  expect(written).toEqual(["\n"]);
  expect(vi.getTimerCount()).toBe(0);

  const ended = response();
  keepStreamAlive(ended.res, 1_000);
  ended.stream.end();
  expect(() => vi.advanceTimersByTime(5_000)).not.toThrow();
  expect(ended.written).toEqual([]);
});

it("adds nothing behind data that is still waiting to be sent", () => {
  // A response whose socket has not taken what was already written (a phone that stopped reading).
  const res = { destroyed: false, writableEnded: false, writableLength: 4096, write: vi.fn(), once: vi.fn() };
  keepStreamAlive(res as unknown as ServerResponse, 1_000);
  vi.advanceTimersByTime(5_000);
  expect(res.write).not.toHaveBeenCalled();
  res.writableLength = 0;
  vi.advanceTimersByTime(1_000);
  expect(res.write).toHaveBeenCalledExactlyOnceWith("\n");
});
