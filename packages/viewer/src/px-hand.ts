/**
 * The hand that scrolls the picture, by wheel or by finger: it moves the picture with it, tells the
 * page in wheels, and a finger leaves momentum behind when it lets go.
 *
 * The page is told ahead of time. Where a hand or its glide will be when the picture of a wheel sent
 * now comes back is known well enough, so that is what the page is asked for. What it shows then is
 * drawn where it belongs whether the hand got there or not, and a page asked for too much is asked
 * back.
 */
import { createHandSpeed, createGlide, type Glide, type Point } from "./px-glide";
import type { PictureScroll } from "./px-scroll";

/** A finger that has moved less than this has not scrolled yet: it may still be a tap. */
const SLOP_PX = 10;
/** A finger that goes this much more one way than the other scrolls that way alone. */
const AXIS_RATIO = 2;
/**
 * The most the page is told to go in one frame of the screen, as a share of the page's height: two
 * of its pictures must have lines in common to say how far they are apart.
 */
const MOST_STEP = 0.2;
/** How far ahead of the hand the page may be told to be, as such a share. */
const MOST_AHEAD = 0.4;
/** A hand slower than this, in the page's pixels a millisecond, is not told ahead at all. */
const SLOW = 0.4;
/** So much too far is not worth a wheel back. */
const SETTLE_PX = 16;
/** Wheels this close together are a trackpad's; a mouse's come one notch at a time. */
const STREAM_MS = 40;
const STREAM_WHEELS = 4;

/** `Event` is what a wheel's message needs of the event it is for. */
export interface HandScrollOptions<Event> {
  scroll: Pick<
    PictureScroll,
    "begin" | "move" | "toTell" | "told" | "number" | "delay" | "scrollable"
  >;
  /** The page's size, and that of the box it is shown in. */
  boxes(): { page: { width: number; height: number }; shown: { width: number; height: number } };
  /** A place in the window, as the page's coordinates. */
  toPage(point: Point): Point;
  /** One wheel's message, in the page's pixels, at the place in the window the scroll began. */
  tell(at: Point, dx: number, dy: number, n: number, event: Event): void;
  now?(): number;
  nextFrame?(callback: () => void): void;
}

export interface HandScroll<Event> {
  /**
   * A wheel, in the page's pixels; `plain` when nothing makes it zoom or go sideways. `time` is when
   * the hand did it, which is before it is heard of.
   */
  wheel(at: Point, dx: number, dy: number, plain: boolean, event: Event, time?: number): void;
  /** Whether it stopped a glide, which is all such a touch means. */
  down(at: Point, event: Event, time?: number): boolean;
  /** Whether the finger scrolls. */
  move(to: Point, event: Event, time?: number): boolean;
  up(to: Point, event: Event): boolean;
  /** Ends whatever goes on: another finger, another tab. */
  stop(): void;
  /** Whether a hand is there, or what it moved still glides. */
  on(): boolean;
}

/** One scroll of a hand, from where it began. */
interface Going<Event> {
  start: Point;
  event: Event;
  /** The picture moves with it. */
  follows: boolean;
  /** How far down it has gone, or glides, in the page's pixels. */
  gone: number;
}

export function createHandScroll<Event>(options: HandScrollOptions<Event>): HandScroll<Event> {
  const { scroll } = options;
  const now = options.now ?? (() => performance.now());
  const nextFrame = options.nextFrame ?? ((callback) => void requestAnimationFrame(callback));
  const speed = createHandSpeed();
  let finger: (Going<Event> & { last: Point; axis: "x" | "y" | null; scrolls: boolean }) | null =
    null;
  let wheels: (Going<Event> & { at: number; count: number }) | null = null;
  let glides: (Going<Event> & { glide: Glide; since: number; done: Point }) | null = null;
  let following = false;

  const pageScale = (): Point => {
    const { page, shown } = options.boxes();
    return {
      x: shown.width > 0 ? page.width / shown.width : 0,
      y: shown.height > 0 ? page.height / shown.height : 0,
    };
  };
  const limited = (value: number, most: number) => Math.min(most, Math.max(-most, value));
  /**
   * Tells the page of `dx`, `beyond` its known end, and what it lacks to be `ahead` of the picture
   * that goes `way` (up is negative). One asked for too much waits for the hand to come up with it,
   * and is asked back only once that has stopped (0): pages take a wheel the other way for a change of
   * mind. For a little too much the picture goes on instead, unless a finger holds it. Only whole
   * pixels go before that: a page rounds each step for itself.
   */
  const tell = (going: Going<Event>, { dx = 0, ahead = 0, beyond = 0, way = 0 }): void => {
    const { height } = options.boxes().page;
    let lacking = going.follows ? scroll.toTell(limited(ahead, height * MOST_AHEAD)) : 0;
    if (way === 0 && finger === null && lacking * going.gone < 0 && Math.abs(lacking) < SETTLE_PX) {
      scroll.move(-lacking);
      lacking = 0;
    }
    const more = way > 0 ? Math.max(0, lacking) : Math.min(0, lacking);
    const step = way === 0 ? lacking : Math.trunc(limited(more, height * MOST_STEP));
    const dy = step + beyond;
    if (Math.abs(dy) < 0.01 && Math.abs(dx) < 0.01) return;
    const n = scroll.number();
    if (step !== 0) scroll.told(step, n);
    options.tell(going.start, dx, dy, n, going.event);
  };
  /**
   * Tells the page where the hand will be when the picture comes; one at rest stays where it is. A
   * hand that is slow, or has only just begun, may stop any moment: a page that has gone further than
   * it takes the way back for a change of mind, and shows its header or follows its end again.
   */
  const tellHand = (going: Going<Event>, dx = 0, beyond = 0) => {
    // The page goes the other way than a finger, and the same way as a wheel.
    const scale = finger === null ? 1 : -pageScale().y;
    const way = (speed.at(now())?.y ?? 0) * scale;
    const ahead = Math.abs(way) < SLOW ? 0 : speed.ahead(now(), scroll.delay()) * scale;
    tell(going, { dx, beyond, ahead: limited(ahead, Math.abs(going.gone)), way });
  };
  /** Until the hand rests: the page is asked back once it does. */
  const follow = () => {
    following = false;
    const going = finger ?? wheels;
    if (going?.follows !== true) return;
    tellHand(going);
    if (going === wheels && now() - wheels.at > STREAM_MS && speed.at(now()) === null)
      wheels = null;
    else followLater();
  };
  const followLater = () => {
    if (following) return;
    following = true;
    nextFrame(follow);
  };
  /** Moves the picture and tells the page. */
  const go = (going: Going<Event>, dx: number, dy: number) => {
    const at = options.toPage(going.start);
    going.follows = dy !== 0 && scroll.begin(at.x, at.y, dy);
    if (!going.follows) return tell(going, { dx, beyond: dy });
    tellHand(going, dx, dy - scroll.move(dy));
    followLater();
  };

  const glide = () => {
    const current = glides;
    if (current === null) return;
    const { glide: way, done, follows } = current;
    const elapsed = now() - current.since;
    const to = way.at(elapsed);
    const wanted = to.y - done.y;
    let over = elapsed >= way.ms;
    if (follows) {
      over ||= Math.abs(wanted - scroll.move(wanted)) > 0.5;
      current.done = to;
      tell(current, {
        dx: to.x - done.x,
        ahead: over ? 0 : way.at(elapsed + scroll.delay()).y - to.y,
        way: over ? 0 : way.at(way.ms).y,
      });
    } else {
      const dx = over ? to.x - done.x : Math.trunc(to.x - done.x);
      const dy = over ? wanted : Math.trunc(wanted);
      current.done = { x: done.x + dx, y: done.y + dy };
      tell(current, { dx, beyond: dy });
    }
    if (over) glides = null;
    else nextFrame(glide);
  };

  /** Ends what goes on; the page may be ahead of what is shown, and is asked back to it. */
  const stop = (): boolean => {
    const going = glides ?? finger ?? wheels;
    if (going?.follows === true) tell(going, {});
    const glided = glides !== null;
    finger = wheels = glides = null;
    return glided;
  };

  const drag = (to: Point, event: Event) => {
    const { last, axis } = finger!;
    const scale = pageScale();
    const dx = axis === "y" ? 0 : (last.x - to.x) * scale.x;
    const dy = axis === "x" ? 0 : (last.y - to.y) * scale.y;
    finger!.last = to;
    finger!.event = event;
    finger!.gone += dy;
    if (dx !== 0 || dy !== 0) go(finger!, dx, dy);
  };

  return {
    wheel(at, dx, dy, plain, event, time = now()) {
      if (finger !== null || glides !== null || !plain) stop();
      if (!plain) return tell({ start: at, event, follows: false, gone: 0 }, { dx, beyond: dy });
      if (wheels === null || time - wheels.at > STREAM_MS) {
        speed.start();
        wheels = { start: at, event, follows: false, gone: 0, at: time, count: 0 };
      }
      Object.assign(wheels, { start: at, event, at: time });
      wheels.gone += dy;
      wheels.count += 1;
      if (wheels.count >= STREAM_WHEELS) speed.moved(0, wheels.gone, time, now());
      go(wheels, dx, dy);
    },
    down(at, event, time = now()) {
      const stopped = stop();
      finger = {
        start: at,
        last: at,
        event,
        axis: null,
        scrolls: false,
        follows: false,
        gone: 0,
      };
      speed.start();
      speed.moved(at.x, at.y, time, now());
      return stopped;
    },
    move(to, event, time = now()) {
      if (finger === null) return false;
      speed.moved(to.x, to.y, time, now());
      if (!finger.scrolls) {
        const x = Math.abs(to.x - finger.start.x);
        const y = Math.abs(to.y - finger.start.y);
        if (Math.hypot(x, y) <= SLOP_PX) return false;
        finger.scrolls = true;
        finger.axis = y > x * AXIS_RATIO ? "y" : x > y * AXIS_RATIO ? "x" : null;
      }
      drag(to, event);
      return true;
    },
    up(to, event) {
      if (finger === null) return false;
      const { start, scrolls } = finger;
      const left = speed.at(now());
      if (!scrolls && Math.hypot(to.x - start.x, to.y - start.y) <= SLOP_PX) {
        stop();
        return false;
      }
      drag(to, event);
      const at = options.toPage(start);
      const { axis } = finger;
      const scale = pageScale();
      const away = {
        x: axis === "y" ? 0 : -(left?.x ?? 0) * scale.x,
        y: axis === "x" ? 0 : -(left?.y ?? 0) * scale.y,
      };
      if (Math.hypot(away.x, away.y) === 0 || !scroll.scrollable(at.x, at.y)) {
        stop();
        return true;
      }
      const follows = away.y !== 0 && scroll.begin(at.x, at.y, away.y);
      if (!follows) stop();
      finger = null;
      glides = {
        start,
        event,
        follows,
        gone: away.y,
        glide: createGlide(away),
        since: now(),
        done: { x: 0, y: 0 },
      };
      nextFrame(glide);
      return true;
    },
    stop: () => void stop(),
    on: () => finger !== null || glides !== null,
  };
}
