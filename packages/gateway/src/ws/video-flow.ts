/**
 * How far behind a viewer is with the picture's video.
 *
 * What a slow link cannot carry waits in the buffers of the proxy and of TCP, megabytes of it, where
 * the gateway does not see it: the socket here is empty, and the picture seconds old. The viewer
 * says which frames have come, so the wait shows as a delay beyond the link's own.
 */

/** A frame may take this much longer than the quickest of late: a lost packet's repeat, a jitter. */
export const LATE_MS = 250;
/** The quickest is that of the last one or two of these. */
const BASE_WINDOW_MS = 5_000;

export interface VideoFlow {
  sent(seq: number): void;
  /** Frames up to this one have come. */
  came(seq: number): void;
  /** Whether frames wait on their way, so that another would only wait with them. */
  behind(): boolean;
}

export function createVideoFlow(now: () => number): VideoFlow {
  let waiting: { seq: number; at: number }[] = [];
  /** An older viewer does not say what has come, and is not waited for. */
  let answers = false;
  let quickest = { before: Infinity, now: Infinity, since: now() };
  return {
    sent(seq) {
      // A new stream after another tab's, or after one that ended.
      if (waiting.length > 0 && waiting.at(-1)!.seq >= seq) waiting = [];
      waiting.push({ seq, at: now() });
    },
    came(seq) {
      answers = true;
      const at = now();
      let last: number | undefined;
      while (waiting.length > 0 && waiting[0]!.seq <= seq) last = waiting.shift()!.at;
      if (last === undefined) return;
      if (at - quickest.since > BASE_WINDOW_MS)
        quickest = { before: quickest.now, now: Infinity, since: at };
      quickest.now = Math.min(quickest.now, at - last);
    },
    behind() {
      if (!answers || waiting.length === 0) return false;
      const usual = Math.min(quickest.before, quickest.now);
      return now() - waiting[0]!.at > (Number.isFinite(usual) ? usual : 0) + LATE_MS;
    },
  };
}
