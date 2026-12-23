import { describe, expect, it } from "vitest";
import { EventType, IncrementalSource, type eventWithTime } from "@mirror/protocol";
import { inSightFirst, PART_ADDS, type SightDom } from "./in-sight";

const VIEW = 500;
const TURN = 100;
/** Nodes of one turn: itself and what is in it. */
const NODES = 20;

interface Add {
  parentId: number;
  nextId: number | null;
  node: { id: number };
}
interface Box {
  top: number;
  height: number;
  /** How far it is scrolled, and how far it could be. */
  scrollTop?: number;
  furthest?: number;
  parent?: number;
}

/**
 * A page in which node 1 gets a scroller (100) with a header (101) before `turns` turns and a
 * footer (102) after them, recorded as rrweb does: a node after what it stands in and before.
 */
function conversation(turns: number, scrolled: { scrollTop: number; furthest: number }) {
  const { scrollTop } = scrolled;
  const boxes = new Map<number, Box>([
    [100, { top: 0, height: VIEW, ...scrolled, parent: 1 }],
    [1, { top: 0, height: VIEW }],
  ]);
  const idOf = (turn: number) => 1_000 + turn * NODES;
  const adds: Add[] = [
    { parentId: 1, nextId: null, node: { id: 100 } },
    { parentId: 100, nextId: null, node: { id: 102 } },
  ];
  for (let turn = turns - 1; turn >= 0; turn--) {
    const id = idOf(turn);
    adds.push({ parentId: 100, nextId: turn === turns - 1 ? 102 : id + NODES, node: { id } });
    for (let at = 1; at < NODES; at++)
      adds.push({ parentId: id, nextId: null, node: { id: id + at } });
    boxes.set(id, { top: turn * TURN - scrollTop, height: TURN, parent: 100 });
  }
  adds.push({ parentId: 100, nextId: idOf(0), node: { id: 101 } });
  const event = {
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

  const elements = new Map(
    [...boxes.keys()].map((id) => [
      id,
      { nodeType: 1, id, ownerDocument: { scrollingElement: null } },
    ]),
  );
  const element = (id: number) => elements.get(id) ?? null;
  const box = (node: unknown) => boxes.get((node as { id: number }).id)!;
  const dom: SightDom = {
    box: (node) => ({ ...box(node), bottom: box(node).top + box(node).height }),
    viewHeight: () => VIEW,
    scrollTop: (node) => box(node).scrollTop ?? 0,
    scrollLeft: () => 0,
    scrollHeight: (node) => VIEW + (box(node).furthest ?? 0),
    clientHeight: () => VIEW,
    parent: (node) => element(box(node).parent ?? 0) as unknown as Element | null,
  };
  const parts = inSightFirst(event, {
    nodeOf: (id) => element(id) as unknown as Node | null,
    idOf: (node) => (node as unknown as { id: number }).id,
    dom,
  });
  return { event, parts, turnOf: (id: number) => Math.floor((id - 1_000) / NODES) };
}

const dataOf = (event: eventWithTime) =>
  event.data as unknown as {
    source: number;
    adds: Add[];
    texts: unknown[];
    attributes: unknown[];
    removes: unknown[];
    more?: true;
  };

/** What a replay of the events has: each node's children in their order. */
function replay(events: eventWithTime[]) {
  const children = new Map<number, number[]>([[1, []]]);
  for (const event of events) {
    if (dataOf(event).source !== IncrementalSource.Mutation) continue;
    for (const { parentId, nextId, node } of dataOf(event).adds) {
      const siblings = children.get(parentId);
      if (siblings === undefined) throw new Error(`${node.id} came before its parent ${parentId}`);
      const at = nextId === null ? siblings.length : siblings.indexOf(nextId);
      if (at < 0) throw new Error(`${node.id} came before its next one ${nextId}`);
      siblings.splice(at, 0, node.id);
      children.set(node.id, []);
    }
  }
  return children;
}

const turnsIn = (event: eventWithTime, turnOf: (id: number) => number) =>
  [...new Set(dataOf(event).adds.map(({ node }) => turnOf(node.id)))].filter((turn) => turn >= 0);

describe("inSightFirst", () => {
  it("sends the end of a conversation first, says where it is scrolled, and then the rest", () => {
    // 600 turns of 100 px, seen from 59 500 on.
    const { event, parts, turnOf } = conversation(600, { scrollTop: 59_500, furthest: 59_500 });
    const [first, scroll, ...rest] = parts;
    // One view above the one in sight comes along.
    expect(Math.min(...turnsIn(first!, turnOf))).toBe(589);
    expect(turnsIn(first!, turnOf)).toHaveLength(11);
    expect(dataOf(first!)).toMatchObject({
      texts: [{}],
      attributes: [{}],
      removes: [{}],
      more: true,
    });
    expect(scroll).toEqual({
      type: EventType.IncrementalSnapshot,
      timestamp: 7,
      data: { source: IncrementalSource.Scroll, id: 100, x: 0, y: 59_500, end: true },
    });
    expect(rest).toHaveLength(Math.ceil((589 * NODES) / PART_ADDS));
    expect(rest.map((part) => dataOf(part).more)).toEqual([true, true, undefined]);
    for (const part of rest)
      expect(dataOf(part)).toMatchObject({ texts: [], attributes: [], removes: [] });
    expect(replay(parts)).toEqual(replay([event]));
  });

  it("sends the beginning first when that is in sight", () => {
    const { event, parts, turnOf } = conversation(300, { scrollTop: 0, furthest: 29_500 });
    expect(Math.max(...turnsIn(parts[0]!, turnOf))).toBe(10);
    expect(parts.every((part) => dataOf(part).source === IncrementalSource.Mutation)).toBe(true);
    expect(replay(parts)).toEqual(replay([event]));
  });

  it("keeps what is above the view with it, unless the view is at the end", () => {
    const { event, parts, turnOf } = conversation(300, { scrollTop: 15_000, furthest: 29_500 });
    const turns = turnsIn(parts[0]!, turnOf);
    expect([Math.min(...turns), Math.max(...turns)]).toEqual([0, 160]);
    expect(dataOf(parts[1]!)).toMatchObject({ source: IncrementalSource.Scroll, y: 15_000 });
    expect(dataOf(parts[1]!)).not.toHaveProperty("end");
    expect(replay(parts)).toEqual(replay([event]));
  });

  it("leaves alone what is small, all in sight, or no change of the nodes", () => {
    for (const [turns, scrollTop] of [
      [40, 0],
      [60, 4_800],
    ] as const) {
      const { event, parts } = conversation(turns, { scrollTop, furthest: 5_500 });
      expect(parts).toHaveLength(1);
      expect(parts[0]).toBe(event);
    }
    const other = { type: EventType.Load, timestamp: 1, data: {} } as eventWithTime;
    const options = { nodeOf: () => null, idOf: () => -1 };
    expect(inSightFirst(other, options)).toEqual([other]);
  });
});
