import { describe, expect, it } from "vitest";
import { PtyAckLedger } from "./ptyAckLedger";

describe("PtyAckLedger", () => {
  it("accounts for delayed old receipts without replacing the current epoch or legacy mode", () => {
    const ledger = new PtyAckLedger();
    const oldConnection = ledger.getConnectionId();
    ledger.handleReconnect();
    ledger.recordSegment({ renderedLength: 2, outputEnd: 2, generation: "new", subscription: "new" });
    ledger.recordSegment({ renderedLength: 1, outputEnd: 100, generation: "old", subscription: "old", connectionId: oldConnection });
    expect(ledger.consume(2)).toEqual([{ end: 2, generation: "new", subscription: "new" }]);
    expect(ledger.consume(1)).toEqual([]);

    ledger.handleReconnect();
    ledger.recordSegment({ renderedLength: 1, outputEnd: 100, generation: "old", subscription: "old", connectionId: oldConnection });
    ledger.recordSegment({ renderedLength: 2, isLegacy: true });
    expect(ledger.consume(1)).toEqual([]);
    expect(ledger.takeConsumedLegacy()).toBe(false);
    expect(ledger.consume(2)).toEqual([]);
    expect(ledger.takeConsumedLegacy()).toBe(true);
  });
  it("coalesces three chunks into one write and emits ACK for the precisely consumed span", () => {
    const ledger = new PtyAckLedger();
    ledger.setEpoch("gen-1", "sub-1");

    ledger.recordSegment({ renderedLength: 10, outputEnd: 10 });
    ledger.recordSegment({ renderedLength: 20, outputEnd: 30 });
    ledger.recordSegment({ renderedLength: 30, outputEnd: 60 });

    expect(ledger.pendingBytesCount()).toBe(60);
    expect(ledger.pendingSegmentsCount()).toBe(3);

    // One batch completion with total rendered bytes = 60
    const acks = ledger.consume(60);
    expect(acks).toEqual([
      { end: 60, generation: "gen-1", subscription: "sub-1" },
    ]);
    expect(ledger.pendingBytesCount()).toBe(0);
    expect(ledger.pendingSegmentsCount()).toBe(0);
  });

  it("handles two unresolved writes: completing the first does not ACK the second", () => {
    const ledger = new PtyAckLedger();
    ledger.setEpoch("gen-1", "sub-1");

    // Write 1 segments
    ledger.recordSegment({ renderedLength: 15, outputEnd: 15 });
    // Write 2 segments (queued before Write 1 callback returns)
    ledger.recordSegment({ renderedLength: 25, outputEnd: 40 });

    // Write 1 completes (15 bytes)
    const ack1 = ledger.consume(15);
    expect(ack1).toEqual([
      { end: 15, generation: "gen-1", subscription: "sub-1" },
    ]);
    expect(ledger.pendingBytesCount()).toBe(25);
    expect(ledger.pendingSegmentsCount()).toBe(1);

    // Write 2 completes (25 bytes)
    const ack2 = ledger.consume(25);
    expect(ack2).toEqual([
      { end: 40, generation: "gen-1", subscription: "sub-1" },
    ]);
    expect(ledger.pendingBytesCount()).toBe(0);
  });

  it("only credits fully consumed segments when a write is partial", () => {
    const ledger = new PtyAckLedger();
    ledger.setEpoch("gen-1", "sub-1");

    ledger.recordSegment({ renderedLength: 20, outputEnd: 20 });
    ledger.recordSegment({ renderedLength: 30, outputEnd: 50 });

    // Suppose only 35 bytes rendered so far (20 of seg 1, 15 of seg 2)
    const acks = ledger.consume(35);
    // Only segment 1 is fully consumed -> credits 20, NOT 50
    expect(acks).toEqual([
      { end: 20, generation: "gen-1", subscription: "sub-1" },
    ]);
    expect(ledger.pendingBytesCount()).toBe(15); // 15 bytes of seg 2 remaining

    // Later the remaining 15 bytes complete
    const acks2 = ledger.consume(15);
    expect(acks2).toEqual([
      { end: 50, generation: "gen-1", subscription: "sub-1" },
    ]);
    expect(ledger.pendingBytesCount()).toBe(0);
  });

  it("treats synthetic RIS / loss notices as rendered bytes without creating output credit", () => {
    const ledger = new PtyAckLedger();
    ledger.setEpoch("gen-1", "sub-1");

    // Real output: 40 bytes
    ledger.recordSegment({ renderedLength: 40, outputEnd: 40 });
    // Synthetic reset: 2 bytes (e.g. \x1bc), no output cursor
    ledger.recordSegment({ renderedLength: 2, isSynthetic: true });
    // Real output: 60 bytes
    ledger.recordSegment({ renderedLength: 60, outputEnd: 100 });

    // Coalesced write of 102 bytes
    const acks = ledger.consume(102);
    expect(acks).toEqual([
      { end: 100, generation: "gen-1", subscription: "sub-1" },
    ]);
  });

  it("invalidates pending old credit on epoch change without allowing callback A to credit callback B", () => {
    const ledger = new PtyAckLedger();

    // Epoch 1: Enqueue Batch A
    ledger.setEpoch("gen-1", "sub-1");
    ledger.recordSegment({ renderedLength: 50, outputEnd: 50, generation: "gen-1", subscription: "sub-1" });

    // Disconnect / reconnect / resubscribe occurs -> Epoch 2 begins
    ledger.setEpoch("gen-1", "sub-2");

    // Epoch 2: Enqueue Batch B
    ledger.recordSegment({ renderedLength: 70, outputEnd: 120, generation: "gen-1", subscription: "sub-2" });

    // Asynchronous callback A from Batch A now finishes late with 50 bytes
    const acksA = ledger.consume(50);
    // Batch A's segment was invalidated by setEpoch, so no credit emitted for sub-1 or sub-2!
    expect(acksA).toEqual([]);
    // Batch B's 70 bytes remain safely pending in the ledger!
    expect(ledger.pendingBytesCount()).toBe(70);

    // Callback B from Batch B finishes with 70 bytes
    const acksB = ledger.consume(70);
    expect(acksB).toEqual([
      { end: 120, generation: "gen-1", subscription: "sub-2" },
    ]);
  });

  it("ignores empty replay boundaries with 0 rendered length", () => {
    const ledger = new PtyAckLedger();
    ledger.setEpoch("gen-1", "sub-1");

    ledger.recordSegment({ renderedLength: 0, outputEnd: 0 });
    expect(ledger.pendingSegmentsCount()).toBe(0);
    expect(ledger.pendingBytesCount()).toBe(0);

    const acks = ledger.consume(0);
    expect(acks).toEqual([]);
  });

  it("accurately accounts for multibyte UTF-8 byte spans", () => {
    const encoder = new TextEncoder();
    const utf8Chunk = encoder.encode("Hello 世界 🚀"); // multibyte sequence: 6 + 6 + 4 = 16 bytes
    const ledger = new PtyAckLedger();
    ledger.setEpoch("gen-1", "sub-1");

    ledger.recordSegment({ renderedLength: utf8Chunk.length, outputEnd: utf8Chunk.length });
    expect(ledger.pendingBytesCount()).toBe(utf8Chunk.length);

    const acks = ledger.consume(utf8Chunk.length);
    expect(acks).toEqual([
      { end: utf8Chunk.length, generation: "gen-1", subscription: "sub-1" },
    ]);
  });

  it("records and credits legacy segments when no modern epoch is active", () => {
    const ledger = new PtyAckLedger();
    ledger.recordSegment({ renderedLength: 5, isLegacy: true });
    expect(ledger.pendingBytesCount()).toBe(5);
    expect(ledger.takeConsumedLegacy()).toBe(false);

    const acks = ledger.consume(5);
    expect(acks).toEqual([]);
    expect(ledger.takeConsumedLegacy()).toBe(true);
    expect(ledger.takeConsumedLegacy()).toBe(false);
  });

  it("suppresses legacy credit when a modern epoch is active", () => {
    const ledger = new PtyAckLedger();
    ledger.setEpoch("gen-1", "sub-1");
    ledger.recordSegment({ renderedLength: 5, isLegacy: true });

    const acks = ledger.consume(5);
    expect(acks).toEqual([]);
    expect(ledger.takeConsumedLegacy()).toBe(false);
  });

  it("orders synthetic prefix and real tail in batch A without consuming unresolved batch B", () => {
    const ledger = new PtyAckLedger();
    ledger.setEpoch("gen-1", "sub-1");

    // Batch A: A (1 byte, end 1), RIS (2 bytes synthetic), WXYZ (4 bytes, end 100)
    ledger.recordSegment({ renderedLength: 1, outputEnd: 1 });
    ledger.recordSegment({ renderedLength: 2, isSynthetic: true });
    ledger.recordSegment({ renderedLength: 4, outputEnd: 100 });

    // Batch B: Q (1 byte, end 101)
    ledger.recordSegment({ renderedLength: 1, outputEnd: 101 });

    expect(ledger.pendingBytesCount()).toBe(8);

    // Complete batch A (7 bytes: 1 + 2 + 4)
    const acksA = ledger.consume(7);
    expect(acksA).toEqual([
      { end: 100, generation: "gen-1", subscription: "sub-1" },
    ]);
    expect(ledger.pendingBytesCount()).toBe(1);

    // Complete batch B (1 byte)
    const acksB = ledger.consume(1);
    expect(acksB).toEqual([
      { end: 101, generation: "gen-1", subscription: "sub-1" },
    ]);
    expect(ledger.pendingBytesCount()).toBe(0);
  });
});
