/**
 * The server's wall clock as this device can tell, for the latency breakdown (latency-probe.ts).
 *
 * A gateway timestamp is stamped before the message crosses the network. Approximating that
 * one-way trip as half of the best observed WebSocket RTT keeps the estimate insensitive to the
 * viewer machine's wall-clock offset. The best RTT is preferred because queueing can only make a
 * sample slower.
 */
export interface ServerClock {
  observeRtt(rttMs: number): void;
  observeServerTime(serverTs: number): void;
  estimatedServerNow(): number;
}

export function createServerClock(now: () => number = Date.now): ServerClock {
  let bestRttMs = Infinity;
  let last: { serverTs: number; receivedAt: number } | undefined;
  return {
    observeRtt(rttMs) {
      if (rttMs >= 0) bestRttMs = Math.min(bestRttMs, rttMs);
    },
    observeServerTime(serverTs) {
      if (Number.isFinite(serverTs)) last = { serverTs, receivedAt: now() };
    },
    estimatedServerNow() {
      if (last === undefined) return now();
      const oneWayMs = Number.isFinite(bestRttMs) ? bestRttMs / 2 : 0;
      return last.serverTs + oneWayMs + now() - last.receivedAt;
    },
  };
}
