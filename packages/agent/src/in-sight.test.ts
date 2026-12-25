import { describe, expect, it } from "vitest";
import {
  EventType,
  IncrementalSource,
  type eventWithTime,
  type PartScroller,
} from "@mirror/protocol";
import { createInSightFirst, PART_ADDS, type SightDom } from "./in-sight";

const VIEW = 500;
const TURN = 100;
/** Nodes of one turn: itself and what is in it. */
const NODES = 20;
const SCROLLER = 100;
const HEADER = 101;
const FOOTER = 102;

interface Add {
  parentId: number;
  nextId: number | null;
  node: { id: number; tagName?: string };
}

const idOf = (turn: number) => 1_000 + turn * NODES;
const turnOf = (id: number) => Math.floor((id - 1_000) / NODES);

/**
 * The change that gives a scroller a header, `turns` turns and a footer, recorded as rrweb does: a
 * node after what it stands in and before, and all turns before what is in any of them. With `kept`,
 * the scroller was there before it.
 */
function opened(turns: number, { kept = false, style = -1 } = {}): eventWithTime {
  const adds: Add[] = kept ? [] : [{ parentId: 1, nextId: null, node: { id: SCROLLER } }];
  adds.push({ parentId: SCROLLER, nextId: null, node: { id: FOOTER } });
  for (let turn = turns - 1; turn >= 0; turn--) {
    const nextId = turn === turns - 1 ? FOOTER : idOf(turn + 1);
    adds.push({ parentId: SCROLLER, nextId, node: { id: idOf(turn) } });
  }
  adds.push({ parentId: SCROLLER, nextId: idOf(0), node: { id: HEADER } });
  for (let turn = 0; turn < turns; turn++)
    for (let at = 1; at < NODES; at++)
      adds.push({
        parentId: idOf(turn),
        nextId: null,
        node: { id: idOf(turn) + at, ...(at === 5 && turn === style && { tagName: "style" }) },
      });
  return {
    type: EventType.IncrementalSnapshot,
    timestamp: 7,
    data: {
      source: IncrementalSource.Mutation,
      texts: [{ id: 3, value: "x" }],
      attributes: [{ id: 4, attributes: { class: "x" } }],
      removes: [{ parentId: 1, id: 9 }],
      adds,
    },
  } as unknown as eventWithTime;
}
const scrolledTo = (y: number) =>
  ({
    type: EventType.IncrementalSnapshot,
    timestamp: 1,
    data: { source: IncrementalSource.Scroll, id: SCROLLER, x: 0, y },
  }) as eventWithTime;

/** A page that shows `scroller`, and what is sent of it. */
function page(scroller: { scrollTop: number; furthest: number }, shown = -1) {
  const elements = new Map<number, { nodeType: number; id: number }>();
  const element = (id: number) => {
    if (id !== 1 && id !== SCROLLER && (id < 1_000 || id % NODES !== 0)) return null;
    if (!elements.has(id)) elements.set(id, { nodeType: 1, id });
    return elements.get(id) as unknown as Element;
  };
  const id = (node: unknown) => (node as { id: number }).id;
  const isScroller = (node: unknown) => id(node) === SCROLLER;
  const frames: (() => void)[] = [];
  const dom: SightDom = {
    box(node) {
      const turn = id(node) >= 1_000;
      const top = turn ? turnOf(id(node)) * TURN - scroller.scrollTop : 0;
      const height = turn ? TURN : VIEW;
      return { top, height, bottom: top + height };
    },
    document: () => ({}) as Document,
    viewHeight: () => VIEW,
    rootScroller: () => null,
    scrollTop: (node) => (isScroller(node) ? scroller.scrollTop : 0),
    scrollLeft: () => 0,
    scrollHeight: (node) => VIEW + (isScroller(node) ? scroller.furthest : 0),
    clientHeight: () => VIEW,
    scrolls: isScroller,
    parent: (node) => element(id(node) >= 1_000 ? SCROLLER : id(node) === SCROLLER ? 1 : 0),
    // A dialog in the middle, that stands in the turn `shown`.
    shown: (across, down) =>
      shown >= 0 && Math.abs(across - 0.5) < 0.2 && Math.abs(down - 0.5) < 0.2
        ? element(idOf(shown))
        : null,
    nextFrame: (then) => void frames.push(then),
  };
  const sent: eventWithTime[] = [];
  let held: eventWithTime[] | null = null;
  const send = (event: eventWithTime) => void (held ?? sent).push(event);
  const take = createInSightFirst({
    nodeOf: element,
    idOf: id,
    send,
    hold() {
      const mine = (held = []) as eventWithTime[];
      return (first) => {
        held = null;
        first();
        sent.push(...mine);
      };
    },
    dom,
  });
  return {
    take,
    sent,
    /** The page has a frame. */
    frame: () => frames.splice(0).forEach((then) => then()),
  };
}

const dataOf = (event: eventWithTime) =>
  event.data as unknown as {
    source: number;
    adds: Add[];
    texts: unknown[];
    attributes: unknown[];
    removes: unknown[];
    more?: PartScroller[];
  };

/** What a replay of the events has: each node's children in their order. `after` sees it grow. */
function replay(
  events: eventWithTime[],
  after: (children: Map<number, number[]>, event: eventWithTime) => void = () => {},
) {
  const children = new Map<number, number[]>([
    [1, []],
    [SCROLLER, []],
  ]);
  for (const event of events) {
    for (const { parentId, nextId, node } of dataOf(event).adds) {
      const siblings = children.get(parentId);
      if (siblings === undefined) throw new Error(`${node.id} came before its parent ${parentId}`);
      const at = nextId === null ? siblings.length : siblings.indexOf(nextId);
      if (at < 0) throw new Error(`${node.id} came before its next one ${nextId}`);
      siblings.splice(at, 0, node.id);
      children.set(node.id, []);
    }
    after(children, event);
  }
  return children;
}

const turnsIn = (event: eventWithTime) =>
  [...new Set(dataOf(event).adds.map(({ node }) => turnOf(node.id)))].filter((turn) => turn >= 0);

describe("what is in sight first", () => {
  it("sends the end of a conversation, and then the rest from there up", () => {
    // 600 turns of 100 px, seen from 59 500 on.
    const { take, sent } = page({ scrollTop: 59_500, furthest: 59_500 });
    const event = opened(600);
    take(event);
    const [first, ...rest] = sent;
    // One view above the one in sight comes along.
    expect(Math.min(...turnsIn(first!))).toBe(589);
    expect(turnsIn(first!)).toHaveLength(11);
    expect(dataOf(first!)).toMatchObject({ texts: [{}], attributes: [{}], removes: [{}] });
    expect(dataOf(first!).more).toEqual([
      {
        id: SCROLLER,
        x: 0,
        y: 59_500,
        height: 60_000,
        end: true,
        at: { id: idOf(595), top: 0 },
        above: { parentId: SCROLLER, nextId: idOf(589) },
      },
    ]);
    expect(rest).toHaveLength(Math.ceil((589 * NODES) / PART_ADDS));
    expect(dataOf(rest.at(-1)!).more).toBeUndefined();
    for (const part of rest)
      expect(dataOf(part)).toMatchObject({ texts: [], attributes: [], removes: [] });
    expect(rest.flatMap(turnsIn)).toEqual(Array.from({ length: 589 }, (_, at) => 588 - at));
    expect(replay(sent)).toEqual(replay([event]));
  });

  it("takes no longer for a row of a long list than of a short one", () => {
    const eachRow = (turns: number) => {
      const furthest = turns * TURN - VIEW;
      const times = Array.from({ length: 3 }, () => {
        const { take } = page({ scrollTop: furthest, furthest });
        const event = opened(turns);
        const start = performance.now();
        take(event);
        return performance.now() - start;
      });
      return Math.min(...times) / turns;
    };
    expect(eachRow(4_000)).toBeLessThan(5 * eachRow(1_000));
  });

  it("says that the page is at the top of one, wherever it was before", () => {
    const { take, sent } = page({ scrollTop: 0, furthest: 29_500 });
    take(scrolledTo(12_000));
    const event = opened(300, { kept: true });
    take(event);
    const [, first, ...rest] = sent;
    expect(Math.max(...turnsIn(first!))).toBe(10);
    expect(dataOf(first!).more).toEqual([
      {
        id: SCROLLER,
        x: 0,
        y: 0,
        height: 30_000,
        below: { parentId: SCROLLER, nextId: FOOTER },
      },
    ]);
    expect(rest.flatMap(turnsIn)).toEqual(Array.from({ length: 289 }, (_, at) => 11 + at));
    expect(replay(sent.slice(1))).toEqual(replay([event]));
  });

  it("goes on from the view both ways, and says where what is missing stands", () => {
    const { take, sent } = page({ scrollTop: 15_000, furthest: 29_500 });
    const event = opened(300);
    take(event);
    const turns = turnsIn(sent[0]!);
    expect([Math.min(...turns), Math.max(...turns)]).toEqual([144, 160]);
    expect(dataOf(sent[0]!).more![0]).toMatchObject({
      y: 15_000,
      at: { id: idOf(150), top: 0 },
    });
    let some = 0;
    const whole = replay([event]);
    const all = whole.get(SCROLLER)!;
    const parts = replay(sent, (children, part) => {
      const there = children.get(SCROLLER)!;
      for (const { above, below } of dataOf(part).more ?? [])
        for (const [gap, turn] of [
          [above, Math.min(...there.map(turnOf).filter((turn) => turn >= 0)) - 1],
          [below, Math.max(...there.map(turnOf)) + 1],
        ] as const) {
          some += 1;
          // The next of the page's own that is there already.
          const next = all.slice(all.indexOf(idOf(turn))).find((id) => there.includes(id));
          expect(gap).toEqual({ parentId: SCROLLER, nextId: next });
        }
    });
    expect(some).toBeGreaterThan(2);
    expect(parts).toEqual(whole);
  });

  it("gives a page that has not scrolled yet its next frame to do so", () => {
    const scroller = { scrollTop: 0, furthest: 59_500 };
    const { take, sent, frame } = page(scroller);
    take(opened(600));
    take(scrolledTo(59_500));
    expect(sent).toEqual([]);
    scroller.scrollTop = 59_500;
    frame();
    expect(Math.min(...turnsIn(sent[0]!))).toBe(589);
    expect(sent.at(-1)).toEqual(scrolledTo(59_500));
    expect(replay(sent.slice(0, -1))).toEqual(replay([opened(600)]));
  });

  it("takes for a page's scroll neither where it was, nor the end of less than it had", () => {
    for (const [before, scrollTop, waits] of [
      [12_000, 12_000, true],
      [80_000, 59_500, true],
      [12_000, 59_500, false],
      [80_000, 12_000, false],
    ] as const) {
      const { take, sent } = page({ scrollTop, furthest: 59_500 });
      take(scrolledTo(before));
      take(opened(600, { kept: true }));
      expect(sent.length === 1).toBe(waits);
    }
  });

  it("sends one large change after another in their order", () => {
    const { take, sent, frame } = page({ scrollTop: 0, furthest: 59_500 });
    take(opened(600));
    take(opened(500));
    frame();
    frame();
    const ends = sent.flatMap((part, at) => (dataOf(part).more === undefined ? at : []));
    expect(ends).toHaveLength(2);
    expect(replay(sent.slice(0, ends[0]! + 1))).toEqual(replay([opened(600)]));
    expect(replay(sent.slice(ends[0]! + 1))).toEqual(replay([opened(500)]));
  });

  it("has with it what shows far from its place, and the styles in what is far away", () => {
    for (const [shown, style] of [
      [2, -1],
      [-1, 2],
    ]) {
      const { take, sent } = page({ scrollTop: 59_500, furthest: 59_500 }, shown);
      const event = opened(600, { style });
      take(event);
      expect(turnsIn(sent[0]!)).toContain(2);
      expect(dataOf(sent[0]!).adds.some(({ node }) => node.id === idOf(2) + 5)).toBe(true);
      expect(turnsIn(sent[0]!)).toHaveLength(12);
      expect(replay(sent)).toEqual(replay([event]));
    }
  });

  it("leaves alone what is small, all in sight, or no change of the nodes", () => {
    const other = { type: EventType.Load, timestamp: 1, data: {} } as eventWithTime;
    for (const event of [opened(40), other]) {
      const { take, sent } = page({ scrollTop: 0, furthest: 3_500 });
      take(event);
      expect(sent).toEqual([event]);
    }
  });

  it("sends a change whole that names a node twice, or two before the same one", () => {
    const turn = (adds: Add[], number: number) =>
      adds.find(({ node }) => node.id === idOf(number))!;
    for (const odd of [
      (adds: Add[]) => adds.push(turn(adds, 20)),
      (adds: Add[]) => (turn(adds, 20).nextId = idOf(22)),
    ]) {
      const { take, sent } = page({ scrollTop: 59_500, furthest: 59_500 });
      const event = opened(600);
      odd(dataOf(event).adds);
      take(event);
      expect(sent).toEqual([event]);
    }
  });

  it("sends a change whole when the page cannot be asked", () => {
    const { take, sent } = page({
      furthest: 59_500,
      get scrollTop(): number {
        throw new Error("odd");
      },
    });
    const event = opened(600);
    take(event);
    expect(sent).toEqual([event]);
  });
});
