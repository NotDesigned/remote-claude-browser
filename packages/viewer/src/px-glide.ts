/**
 * The momentum a finger leaves behind, as iOS has it: the speed falls by a fixed share each
 * millisecond (UIScrollView's normal deceleration rate, 0.998), so where it ends is known when the
 * finger lets go.
 */
const DECAY = -Math.log(0.998);
/** Slower than this a hand has stopped, and a glide has ended; pixels a millisecond. */
const START_SPEED = 0.15;
const STOP_SPEED = 0.02;
/** A hand's last way, over which its speed is taken. */
const RECENT_MS = 90;
/** One that has not moved for this long rests; a finger that lets go then does not throw. */
const REST_MS = 50;

export interface Point {
  x: number;
  y: number;
}

/**
 * Follows a hand, for the speed it goes and lets go with. Its events say when it was where; a page at
 * work hears of them late and several at once, which would make it look now slower and now faster.
 */
export function createHandSpeed() {
  let track: (Point & { at: number })[] = [];
  let heardAt = 0;
  const atRest = (now: number) =>
    track.length < 2 || now - heardAt > REST_MS || track.at(-1)!.at - track[0]!.at < 1;
  return {
    start() {
      track = [];
    },
    moved(x: number, y: number, at: number, now: number) {
      heardAt = now;
      track.push({ x, y, at });
      while (at - track[0]!.at > RECENT_MS && track.length > 2) track.shift();
    },
    /** Pixels a millisecond, or null when it has stopped. */
    at(now: number): Point | null {
      if (atRest(now)) return null;
      const first = track[0]!;
      const last = track.at(-1)!;
      const speed = {
        x: (last.x - first.x) / (last.at - first.at),
        y: (last.y - first.y) / (last.at - first.at),
      };
      return Math.hypot(speed.x, speed.y) < START_SPEED ? null : speed;
    },
    /**
     * How much further down it will be in `ms` at the least: one that slows down is thought to go on
     * doing so, and to go half the way that leaves.
     */
    ahead(now: number, ms: number): number {
      if (atRest(now)) return 0;
      const first = track[0]!;
      const last = track.at(-1)!;
      const middle = track.find(({ at }) => at >= (first.at + last.at) / 2)!;
      const all = (last.y - first.y) / (last.at - first.at);
      // Two places alone do not say how it goes on.
      if (middle === last || middle === first) return 0;
      const before = (middle.y - first.y) / (middle.at - first.at);
      const after = (last.y - middle.y) / (last.at - middle.at);
      if (after * all <= 0) return 0;
      const slowing = (Math.abs(before) - Math.abs(after)) / ((last.at - first.at) / 2);
      if (slowing <= 0) return all * ms;
      const until = Math.min(ms, Math.abs(after) / slowing);
      return (Math.sign(all) * (Math.abs(after) * until - (slowing * until * until) / 2)) / 2;
    },
  };
}

export interface Glide {
  /** How far it has come after this many milliseconds. */
  at(ms: number): Point;
  /** How long it lasts. */
  ms: number;
}

export function createGlide(speed: Point): Glide {
  const total = Math.hypot(speed.x, speed.y);
  const ms = Math.max(0, Math.log(total / STOP_SPEED) / DECAY);
  return {
    ms,
    at(elapsed) {
      const share = (1 - Math.exp(-DECAY * Math.min(Math.max(0, elapsed), ms))) / DECAY;
      return { x: speed.x * share, y: speed.y * share };
    },
  };
}
