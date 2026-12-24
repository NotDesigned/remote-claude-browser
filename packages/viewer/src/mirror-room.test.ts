// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  IncrementalSource,
  EventType,
  type eventWithTime,
  type PartScroller,
} from "@mirror/protocol";
import { createPartRoom } from "./mirror-room";

const VIEW = 400;
/** Where the scroller is in its window. */
const FROM = 50;
const ROW = 40;
const ROWS = 200;

/** Elements one below the other, or side by side, in a document of their own. */
class Box {
  readonly nodeType = 1;
  readonly children: Box[] = [];
  parentNode: Box | null = null;
  readonly style = {
    set: (_css: string) => {},
    set cssText(css: string) {
      this.set(css);
    },
  };
  /** A box that the room made. */
  room = false;
  margin = 0;

  constructor(
    readonly page: Page,
    readonly id: number,
    public own = 0,
    readonly sideBySide = false,
  ) {
    this.style.set = (css) => {
      this.room = true;
      this.own = Number(/ height: ([\d.]+)px|;height: ([\d.]+)px/.exec(css)!.slice(1).join(""));
      this.margin = Number(/margin-top: (-?[\d.]+)px/.exec(css)![1]);
    };
  }
  get ownerDocument() {
    return this.page;
  }
  get isConnected(): boolean {
    return this.id === this.page.scroller.id || this.parentNode?.isConnected === true;
  }
  get height(): number {
    const heights = this.children.map(({ height, margin }) => height + margin);
    if (heights.length === 0) return this.own;
    return this.sideBySide ? Math.max(...heights) : heights.reduce((sum, each) => sum + each);
  }
  /** From the top of all that scrolls. */
  get place(): number {
    const { parentNode } = this;
    if (parentNode === null) return 0;
    const before = parentNode.sideBySide
      ? []
      : parentNode.children.slice(0, parentNode.children.indexOf(this));
    return (
      before.reduce((sum, each) => sum + each.height + each.margin, parentNode.place) + this.margin
    );
  }
  get nextSibling(): Box | null {
    return this.parentNode?.children[this.parentNode.children.indexOf(this) + 1] ?? null;
  }
  get nextElementSibling() {
    return this.nextSibling;
  }
  getBoundingClientRect() {
    const { scroller } = this.page;
    const whole = this.id === scroller.id;
    const top = whole ? FROM : FROM + this.place - scroller.scrollTop;
    const height = whole ? VIEW : this.height;
    return { top, left: 0, height, bottom: top + height };
  }
  contains(other: Box | null): boolean {
    return other !== null && (other === this || this.contains(other.parentNode));
  }
  insertBefore(child: Box, next: Box | null) {
    child.remove();
    this.children.splice(
      next === null ? this.children.length : this.children.indexOf(next),
      0,
      child,
    );
    child.parentNode = this;
  }
  remove() {
    this.parentNode?.children.splice(this.parentNode.children.indexOf(this), 1);
    this.parentNode = null;
  }
}

class Scroller extends Box {
  readonly clientHeight = VIEW;
  readonly clientWidth = 300;
  /** Every position that was written. */
  readonly written: number[] = [];
  private at = 0;
  get scrollHeight() {
    return Math.max(VIEW, this.height);
  }
  /** The browser stops it at its end whenever it lays the page out. */
  get scrollTop() {
    return (this.at = Math.min(this.at, this.scrollHeight - VIEW));
  }
  set scrollTop(top: number) {
    this.at = Math.max(0, top);
    this.written.push(this.scrollTop);
  }
  scrollTo({ top }: { top: number }) {
    this.scrollTop = top;
  }
}

class Page {
  readonly scroller = new Scroller(this, 1);
  readonly thread = new Box(this, 2);
  readonly scrollingElement = null;
  constructor() {
    this.scroller.insertBefore(this.thread, null);
  }
  createElement() {
    return new Box(this, -1);
  }
  elementFromPoint(_x: number, y: number) {
    const at = y - FROM + this.scroller.scrollTop;
    const hit = (box: Box): Box => {
      const inner = box.children.find(
        (child) => !child.room && at >= child.place && at < child.place + child.height,
      );
      return inner === undefined ? box : hit(inner);
    };
    return hit(this.scroller);
  }
}

const event = (data: object) =>
  ({ type: EventType.IncrementalSnapshot, timestamp: 1, data }) as unknown as eventWithTime;

/** The page's scroller at `y`, of `ROWS` rows. Here each row that comes later has `later` pixels. */
function setup(y: number, { later = ROW, columns = false } = {}) {
  const page = new Page();
  const { scroller, thread } = page;
  const rows = new Map<number, Box>();
  // The rest is said to stand beside the list, where an empty box pushes nothing down.
  const both = new Box(page, 4, 0, true);
  const list = columns ? new Box(page, 3) : thread;
  if (columns) {
    both.insertBefore(list, null);
    thread.insertBefore(both, null);
  }
  const nodes = new Map<number, Box>([
    [1, scroller],
    [2, thread],
    [3, list],
    [4, both],
  ]);
  let gliding = false;
  const add = (row: number, height: number) => {
    const next = [...rows.keys()].filter((other) => other > row).sort((a, b) => a - b)[0];
    const box = new Box(page, 100 + row, height);
    list.insertBefore(box, next === undefined ? null : rows.get(next)!);
    rows.set(row, box);
    nodes.set(100 + row, box);
  };
  const shifted = vi.fn();
  const room = createPartRoom({
    node: (id) => (nodes.get(id) ?? null) as unknown as Node | null,
    gliding: () => gliding,
    place: (at) => void (scroller.scrollTop = at.y),
    expected: () => {},
    shifted,
  });
  const seen = Math.floor(y / ROW);
  const gap = (row: number | undefined) => ({
    parentId: list.id,
    nextId: row === undefined ? null : 100 + row,
  });
  /** The change that adds the rows from `from` up to `to`, those of the first part in the view. */
  const part = (from: number, to: number, height = later) => {
    const last = rows.size + to - from === ROWS;
    const there = [...rows.keys(), from, to - 1];
    const [first, end] = [Math.min(...there), Math.max(...there)];
    const more: PartScroller[] = [
      {
        id: 1,
        x: 0,
        y,
        height: ROWS * ROW,
        at: { id: 100 + seen, top: seen * ROW - y },
        ...(first > 0 && { above: columns ? { parentId: 4, nextId: 3 } : gap(first) }),
        ...(end < ROWS - 1 && { below: gap(undefined) }),
      },
    ];
    const after = room.applying(
      event({ source: IncrementalSource.Mutation, adds: [], ...(!last && { more }) }),
    );
    for (let row = to - 1; row >= from; row--) add(row, height);
    after!();
  };
  part(Math.max(0, seen - 10), Math.min(ROWS, seen + 30), ROW);
  scroller.written.length = 0;
  return {
    scroller,
    part,
    room,
    shifted,
    /** Where a row is in what is shown. */
    top: (row: number) => rows.get(row)!.getBoundingClientRect().top - FROM,
    boxes: () =>
      [...new Set([scroller, thread, both, list])].filter(({ children }) =>
        children.some(({ room }) => room),
      ),
    glides: (is: boolean) => (gliding = is),
  };
}

describe("the room for the rest of a change", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("has the scroller as the page's from the first part on, and nothing scrolls after it", () => {
    const { scroller, part, top, boxes, room } = setup(4_010);
    expect([scroller.scrollHeight, scroller.scrollTop, top(100)]).toEqual([8_000, 4_010, -10]);
    for (const [from, to] of [
      [50, 90],
      [130, 170],
      [0, 50],
    ] as const) {
      part(from, to);
      expect([scroller.scrollHeight, scroller.scrollTop, top(100)]).toEqual([8_000, 4_010, -10]);
      expect(room.isOpen()).toBe(true);
    }
    part(170, 200);
    expect([scroller.scrollHeight, scroller.scrollTop, top(100)]).toEqual([8_000, 4_010, -10]);
    expect([boxes(), room.isOpen(), scroller.written]).toEqual([[], false, []]);
  });

  it("lets the person go on into what is still to come", () => {
    const { scroller, part, top } = setup(4_010);
    for (const [to, from] of [
      [1_000, 0],
      [7_000, 130],
    ] as const) {
      scroller.scrollTop = to;
      scroller.written.length = 0;
      part(from, from === 0 ? 90 : 200);
      expect([scroller.scrollTop, top(to / ROW), scroller.written]).toEqual([to, 0, []]);
    }
  });

  it("puts what is left of it into the scroll position, once nothing glides", () => {
    for (const later of [ROW + 4, ROW - 4]) {
      const { scroller, part, top, boxes, glides, shifted } = setup(4_010, { later });
      shifted.mockClear();
      glides(true);
      part(130, 200);
      part(0, 90);
      vi.advanceTimersByTime(1_000);
      expect([scroller.scrollTop, top(100), scroller.written]).toEqual([4_010, -10, []]);
      expect(boxes()).toHaveLength(1);
      glides(false);
      vi.advanceTimersByTime(1_000);
      const moved = 4_010 + 90 * (later - ROW);
      expect([scroller.scrollTop, top(100), boxes()]).toEqual([moved, -10, []]);
      expect(shifted).toHaveBeenCalledTimes(1);
    }
  });

  it("knows of the page's scroll before its event says so, which has the page's own number", () => {
    const { room } = setup(4_010);
    const scroll = (y: number) =>
      room.applying(event({ source: IncrementalSource.Scroll, id: 1, y }));
    expect(scroll(4_010)).toBeNull();
    expect(scroll(4_010)).not.toBeNull();
    expect(
      setup(4_010).room.applying(event({ source: IncrementalSource.Scroll, id: 1, y: 7 })),
    ).not.toBeNull();
  });

  it("goes out of what stands side by side, where it moves nothing", () => {
    const { scroller, part, top, boxes } = setup(4_010, { columns: true });
    expect([scroller.scrollTop, top(100)]).toEqual([4_010, -10]);
    expect(boxes().map(({ id }) => id)).toEqual([2, 3]);
    part(0, 90);
    part(130, 200);
    expect([scroller.scrollTop, top(100), boxes()]).toEqual([4_010, -10, []]);
  });
});
