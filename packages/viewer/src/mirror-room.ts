/**
 * Room for what is still to come of a large change (PartOfChange). From its first part on, the
 * replay's scrollers have as much in them as the page's: an empty box stands where the rest has its
 * place, above and below what the page shows, and shrinks by what comes. So a position is the same
 * place here as there, a person can go on reading, fling or leave as if all of it were there, and
 * nothing has to be scrolled when the rest comes, which would end the momentum of their scroll.
 *
 * How tall the box above has to be is measured: what is in sight stays where it is. The page is never
 * quite as tall here as there (other fonts), so in the end some is left of it, or missing. That goes
 * into the scroll position once nothing glides.
 */
import {
  EventType,
  IncrementalSource,
  type eventWithTime,
  type Gap,
  type PartOfChange,
  type PartScroller,
} from "@mirror/protocol";
import { isElement } from "./input/pointer";
import { inSight, SHIFT_PX, topOf } from "./pipeline/sight";

/** How often it is seen whether a glide is over. */
const GLIDE_CHECK_MS = 200;
/** Rounding of the browser's measures. */
const EXACT_PX = 0.5;

export interface PartRoom {
  /**
   * To be called before an event is applied; what it returns, after it. Null for one that says only
   * what a change in parts said before.
   */
  applying(event: eventWithTime): (() => void) | null;
  /** Some is still to come. */
  isOpen(): boolean;
  /** The page goes out of view. What is left to do is done with its next change, if it comes back. */
  stop(): void;
}

export interface PartRoomOptions {
  node(id: number): Node | null;
  /** Something still moves from the person's scroll. */
  gliding(): boolean;
  /** Puts a scroller where the page has it. */
  place(at: PartScroller): void;
  /** The browser may have moved the scroller with less in it: it is where it was, or was put. */
  expected(scroller: Element): void;
  /** The scroller was moved, with what is in sight in it staying where it is. */
  shifted(scroller: Element): void;
}

/** An empty box, `size` tall. With less than nothing it draws up what comes after it. */
interface Box {
  element: HTMLElement;
  size: number;
}

interface Room {
  above: Box;
  below: Box;
}

interface Fitting {
  scroller: Element;
  room: Room;
  /** Where the scroller was before this part, and the height of all in it that there is to be. */
  scrolled: number;
  total: number;
  /** How much is missing above what is there. */
  missingAbove(): number;
}

const setSize = (box: Box, size: number) => {
  box.size = size;
  box.element.style.cssText =
    "all: initial !important; display: block !important; flex: none !important;" +
    "grid-column: 1 / -1 !important; pointer-events: none !important; overflow-anchor: none;" +
    `height: ${Math.max(0, size)}px !important; margin-top: ${Math.min(0, size)}px !important;`;
};

const mutationOf = ({ type, data }: eventWithTime): PartOfChange | null =>
  type === EventType.IncrementalSnapshot && data.source === IncrementalSource.Mutation
    ? (data as PartOfChange)
    : null;

export function createPartRoom(options: PartRoomOptions): PartRoom {
  const rooms = new Map<Element, Room>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  /** Boxes with a last difference in them, until nothing glides. */
  let left: { scroller: Element; box: Box }[] = [];
  /**
   * Where a first part had each scroller. The page's scroll event for that is still to come, with a
   * number for its own page, where the same place can have another one here.
   */
  const said = new Map<number, number>();
  const isSaid = ({ type, data }: eventWithTime): boolean => {
    if (type !== EventType.IncrementalSnapshot) return false;
    if (data.source !== IncrementalSource.Scroll) return false;
    const y = said.get(data.id);
    said.delete(data.id);
    return y !== undefined && Math.abs(y - data.y) <= 1;
  };

  const scrollerOf = (id: number): Element | null => {
    const node = options.node(id);
    if (node?.nodeType === 9) return (node as Document).scrollingElement;
    return isElement(node) ? node : null;
  };
  const createBox = (scroller: Element): Box => {
    const box = { element: scroller.ownerDocument.createElement("div"), size: 0 };
    setSize(box, 0);
    return box;
  };
  const put = ({ element }: Box, { parentId, nextId }: Gap) => {
    const parent = options.node(parentId);
    const next = nextId === null ? null : options.node(nextId);
    parent?.insertBefore(element, next?.parentNode === parent ? next : null);
  };
  /**
   * Gives the box what `missing` says is missing. Where it stands among things side by side it moves
   * nothing: then it goes out of what is around it, as far as the scroller.
   */
  const stretch = (scroller: Element, box: Box, side: "above" | "below", missing: () => number) => {
    const { element } = box;
    while (element.parentNode !== null) {
      const before = missing();
      const size = box.size + before;
      if (Math.abs(before) < EXACT_PX || (side === "below" && size < 0 && box.size === 0)) return;
      setSize(box, side === "below" ? Math.max(0, size) : size);
      const after = missing();
      if (Math.abs(after) < Math.abs(before) / 2) {
        // Margins around it can count for more or less than they did.
        if (Math.abs(after) >= EXACT_PX && box.size + after >= 0) setSize(box, box.size + after);
        return;
      }
      setSize(box, 0);
      const around = element.parentNode;
      if (around === scroller || around.parentNode === null) return element.remove();
      around.parentNode.insertBefore(element, side === "above" ? around : around.nextSibling);
    }
  };
  const shift = (scroller: Element, by: number) => {
    if (Math.abs(by) < SHIFT_PX) return;
    scroller.scrollTo({ top: scroller.scrollTop + by, behavior: "instant" });
    options.shifted(scroller);
  };

  /** Notes where things are in a scroller; what it returns says how much is missing above them. */
  const holding = (scroller: Element, { above }: Room): (() => number) => {
    const scrolled = scroller.scrollTop;
    const seen = inSight(scroller);
    // In the empty box nothing is: then what comes right after it.
    const next = above.element.nextElementSibling;
    if (seen.length === 0 && next !== null)
      seen.push({ element: next, top: next.getBoundingClientRect().top - topOf(scroller) });
    return () => {
      const from = topOf(scroller) + scrolled - scroller.scrollTop;
      const shifts = seen
        .filter(({ element }) => element.isConnected)
        .map(({ element, top }) => top + from - element.getBoundingClientRect().top)
        .sort((a, b) => a - b);
      // What sticks to the scroller stays where it is whatever happens to the others.
      return shifts[shifts.length >> 1] ?? 0;
    };
  };

  /**
   * Makes the room there has to be now: `total` in all, with nothing missing above what is there. The
   * scroller stays at `scrolled`, where the browser stops it while there is less in it.
   */
  const fit = (
    { scroller, room, scrolled, total, missingAbove }: Fitting,
    { above, below }: Pick<PartScroller, "above" | "below"> = {},
  ) => {
    if (above !== undefined) put(room.above, above);
    stretch(scroller, room.above, "above", missingAbove);
    if (below !== undefined) put(room.below, below);
    stretch(scroller, room.below, "below", () => total - scroller.scrollHeight);
    if (scroller.scrollTop === scrolled) return;
    scroller.scrollTop = scrolled;
    options.expected(scroller);
  };

  const enter = (scroller: Element, at: PartScroller, scrolled: number) => {
    const room = { above: createBox(scroller), below: createBox(scroller) };
    rooms.set(scroller, room);
    const { id, top } = at.at ?? { id: -1, top: 0 };
    const shown = options.node(id);
    const missingAbove = () => {
      if (isElement(shown)) {
        const here = shown.getBoundingClientRect().top - topOf(scroller) + scroller.scrollTop;
        return at.y + top - here;
      }
      return at.end && at.above ? at.height - scroller.scrollHeight : 0;
    };
    fit({ scroller, room, scrolled, total: at.height, missingAbove }, at);
    options.place(at);
    said.set(at.id, at.y);
    options.expected(scroller);
    shift(scroller, -missingAbove());
  };

  /** All of it is there. */
  const leave = (scroller: Element, { above, below }: Room) => {
    rooms.delete(scroller);
    below.element.remove();
    left.push({ scroller, box: above });
  };
  const settle = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    const gliding = options.gliding();
    left = left.filter(({ scroller, box }) => {
      if (!box.element.isConnected) return false;
      if (gliding && Math.abs(box.size) >= SHIFT_PX) return true;
      const missingAbove = holding(scroller, { above: box, below: box });
      box.element.remove();
      shift(scroller, -missingAbove());
      return false;
    });
    if (left.length > 0) timer = setTimeout(settle, GLIDE_CHECK_MS);
  };

  return {
    applying(event) {
      if (isSaid(event)) return null;
      const change = mutationOf(event);
      if (change === null || (change.more === undefined && rooms.size + left.length === 0))
        return () => {};
      const known = [...rooms].map(([scroller, room]) => ({
        scroller,
        room,
        scrolled: scroller.scrollTop,
        total: scroller.scrollHeight,
        missingAbove: holding(scroller, room),
      }));
      const scrolled = new Map(
        change.more?.map(({ id }) => [id, scrollerOf(id)?.scrollTop ?? 0] as const),
      );
      return () => {
        const more = new Map(change.more?.map((at) => [scrollerOf(at.id), at] as const));
        for (const fitting of known) {
          const { scroller, room, missingAbove } = fitting;
          const at = more.get(scroller);
          more.delete(scroller);
          fit(fitting, at);
          shift(scroller, -missingAbove());
          if (at === undefined) leave(scroller, room);
        }
        for (const [scroller, at] of more)
          if (scroller !== null) enter(scroller, at, scrolled.get(at.id) ?? 0);
        settle();
      };
    },
    isOpen: () => rooms.size > 0,
    stop() {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}
