/** How often a live NDJSON stream carries a keep-alive. The page treats a stream silent for well over two
 *  of these as dead (`STREAM_STALE_MS` in the UI's `transport/liveStream.ts`). */
export const STREAM_HEARTBEAT_MS = 5_000;
/**
 * Writes an empty line on a live NDJSON stream every `intervalMs` until it closes.
 *
 * A phone or tablet freezes a backgrounded page and can leave its connection looking open after the page
 * wakes, with nothing arriving. An idle chat is silent too, so without a keep-alive the page cannot tell the
 * two apart. The line is empty rather than an event because every reader of these streams, including pages
 * loaded from an older build, already skips blank lines.
 */
export function keepStreamAlive(res, intervalMs = STREAM_HEARTBEAT_MS) {
    const timer = setInterval(() => {
        if (res.destroyed || res.writableEnded) {
            clearInterval(timer);
            return;
        }
        // A stream with data still queued is either delivering it or stuck; a keep-alive helps neither.
        if (res.writableLength === 0)
            res.write("\n");
    }, intervalMs);
    timer.unref?.();
    res.once("close", () => clearInterval(timer));
}
//# sourceMappingURL=stream-heartbeat.js.map