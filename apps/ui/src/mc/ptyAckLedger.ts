/**
 * Ordered ledger of rendered output segments for PTY flow control (Slice I-FLOW).
 *
 * Rules:
 * 1. Do not capture the first frame's `end` in the first callback.
 * 2. Do not read mutable `lastReceivedEnd` in the completion callback.
 * 3. Consume rendered bytes from the front of the ledger.
 * 4. Only fully consumed segments produce output credit.
 * 5. Synthetic RIS / loss notices have rendered length but never create output credit.
 * 6. Epoch / generation changes invalidate pending old credit without misattributing
 *    bytes across callbacks.
 */

export interface RenderSegment {
  /** Number of bytes passed to term.write / writeCoalescer. */
  renderedLength: number;
  /**
   * Absolute output boundary from runtime for this segment.
   * `undefined` or `null` for synthetic bytes (e.g. RIS, loss notice) or empty bounds.
   */
  outputEnd?: number | null;
  /** PTY generation opaque string. */
  generation?: string | null;
  /** Subscription epoch opaque string. */
  subscription?: string | null;
  /** True if this segment is synthetic and must never produce output credit. */
  isSynthetic?: boolean;
  /** True if this segment is legacy output without modern flow control. */
  isLegacy?: boolean;
  /** Connection incarnation when segment was received. */
  connectionId?: number;
}

export interface ConsumedAck {
  end: number;
  generation: string;
  subscription: string;
}

export class PtyAckLedger {
  private segments: RenderSegment[] = [];
  private activeEpochKey: string | null = null;
  private currentGeneration: string | null = null;
  private currentSubscription: string | null = null;
  private highestDeliveredEnd = 0;
  private highestAcknowledgedEnd = 0;
  private hasConsumedLegacy = false;
  private currentConnectionId = 1;

  handleReconnect(newConnectionId?: number): void {
    this.currentConnectionId =
      typeof newConnectionId === "number" ? newConnectionId : this.currentConnectionId + 1;
    this.activeEpochKey = null;
    this.currentGeneration = null;
    this.currentSubscription = null;
    this.highestDeliveredEnd = 0;
    this.highestAcknowledgedEnd = 0;
    this.hasConsumedLegacy = false;
    // Invalidate existing pending segments so older callbacks cannot credit the new connection.
    for (const seg of this.segments) {
      seg.isSynthetic = true;
      seg.isLegacy = false;
      seg.outputEnd = undefined;
    }
  }

  setConnectionId(id: number): void {
    this.currentConnectionId = id;
  }

  getConnectionId(): number {
    return this.currentConnectionId;
  }

  /**
   * Set or update current active generation and subscription epoch.
   * Calling this with new values invalidates pending credit from previous epochs.
   */
  setEpoch(generation: string | null | undefined, subscription: string | null | undefined): void {
    const gen = generation ?? null;
    const sub = subscription ?? null;
    const newKey = gen && sub ? `${gen}:${sub}` : null;
    if (newKey !== this.activeEpochKey) {
      this.activeEpochKey = newKey;
      this.currentGeneration = gen;
      this.currentSubscription = sub;
      this.highestDeliveredEnd = 0;
      this.highestAcknowledgedEnd = 0;
      this.hasConsumedLegacy = false;
      // Invalidate existing pending segments so older callbacks cannot credit the new or old epoch.
      for (const seg of this.segments) {
        seg.isSynthetic = true;
      }
    }
  }

  /**
   * Record a segment before enqueueing it into the coalescer.
   * Empty replay boundaries require no fake byte credit.
   */
  recordSegment(segment: RenderSegment): void {
    if (segment.renderedLength <= 0) return;
    const connId = segment.connectionId ?? this.currentConnectionId;
    if (connId !== this.currentConnectionId) {
      // Still account for these rendered bytes, but a delayed old receipt must
      // neither grant credit nor replace the new connection's epoch or mode.
      this.segments.push({
        renderedLength: segment.renderedLength,
        isSynthetic: true,
        isLegacy: false,
        connectionId: connId,
      });
      return;
    }
    if (segment.isLegacy) {
      if (this.activeEpochKey !== null) {
        // Modern epoch is active: suppress legacy credit.
        this.segments.push({
          renderedLength: segment.renderedLength,
          isLegacy: false,
          isSynthetic: true,
          connectionId: connId,
        });
        return;
      }
      this.segments.push({
        renderedLength: segment.renderedLength,
        isLegacy: true,
        isSynthetic: false,
        connectionId: connId,
      });
      return;
    }
    if (segment.generation && segment.subscription) {
      const key = `${segment.generation}:${segment.subscription}`;
      if (key !== this.activeEpochKey) {
        this.setEpoch(segment.generation, segment.subscription);
      }
    }
    if (typeof segment.outputEnd === "number" && segment.outputEnd > this.highestDeliveredEnd) {
      this.highestDeliveredEnd = segment.outputEnd;
    }
    this.segments.push({
      renderedLength: segment.renderedLength,
      outputEnd: segment.outputEnd,
      generation: segment.generation ?? this.currentGeneration,
      subscription: segment.subscription ?? this.currentSubscription,
      isSynthetic: segment.isSynthetic === true || segment.outputEnd == null,
      isLegacy: false,
      connectionId: connId,
    });
  }

  /**
   * Consume rendered bytes from the front of the ledger (invoked by first write callback).
   * Computes the highest fully consumed output boundary belonging to each valid epoch.
   */
  consume(renderedBytes: number): ConsumedAck[] {
    if (renderedBytes <= 0 || this.segments.length === 0) return [];
    let remaining = renderedBytes;
    const highestFullyConsumed = new Map<string, ConsumedAck>();

    while (remaining > 0 && this.segments.length > 0) {
      const front = this.segments[0];
      if (front.renderedLength <= remaining) {
        remaining -= front.renderedLength;
        this.segments.shift();
        // Fully consumed
        const isCurrentConn =
          front.connectionId === undefined || front.connectionId === this.currentConnectionId;
        if (front.isLegacy) {
          if (isCurrentConn && !this.activeEpochKey && !front.isSynthetic) {
            this.hasConsumedLegacy = true;
          }
        } else if (
          isCurrentConn &&
          !front.isSynthetic &&
          typeof front.outputEnd === "number" &&
          front.generation &&
          front.subscription
        ) {
          const key = `${front.generation}:${front.subscription}`;
          if (key === this.activeEpochKey && front.outputEnd > this.highestAcknowledgedEnd) {
            const existing = highestFullyConsumed.get(key);
            if (!existing || front.outputEnd > existing.end) {
              highestFullyConsumed.set(key, {
                end: front.outputEnd,
                generation: front.generation,
                subscription: front.subscription,
              });
            }
          }
        }
      } else {
        // Partially consumed: deduct rendered bytes, but this segment is NOT fully consumed.
        front.renderedLength -= remaining;
        remaining = 0;
        break;
      }
    }

    const acks = Array.from(highestFullyConsumed.values());
    for (const ack of acks) {
      if (ack.end > this.highestAcknowledgedEnd) {
        this.highestAcknowledgedEnd = ack.end;
      }
    }
    return acks;
  }

  takeConsumedLegacy(): boolean {
    const val = this.hasConsumedLegacy;
    this.hasConsumedLegacy = false;
    return val;
  }

  pendingSegmentsCount(): number {
    return this.segments.length;
  }

  pendingBytesCount(): number {
    return this.segments.reduce((acc, s) => acc + s.renderedLength, 0);
  }

  reset(): void {
    this.segments = [];
    this.activeEpochKey = null;
    this.currentGeneration = null;
    this.currentSubscription = null;
    this.highestDeliveredEnd = 0;
    this.highestAcknowledgedEnd = 0;
    this.hasConsumedLegacy = false;
    this.currentConnectionId = 1;
  }
}
