import { describe, expect, it } from "vitest";
import {
  decodeDown,
  encodeMsg,
  EventType,
  IncrementalSource,
  type Down,
  type eventWithTime,
} from "../src/index";

const element = (id: number, ...childNodes: object[]) => ({
  type: 2,
  tagName: "div",
  attributes: {},
  childNodes,
  id,
});
const text = (id: number) => ({ type: 3, textContent: `text ${id}`, id });

const snapshot = {
  type: EventType.FullSnapshot,
  timestamp: 1,
  data: {
    node: { type: 0, id: 1, childNodes: [element(900, text(3), element(4, text(-2))), text(12)] },
    initialOffset: { top: 0, left: 0 },
  },
} as unknown as eventWithTime;
/** `count` rows put in front of node 7, the last first as rrweb has them, and one with a document. */
const change = (count: number) =>
  ({
    type: EventType.IncrementalSnapshot,
    timestamp: 2,
    data: {
      source: IncrementalSource.Mutation,
      texts: [{ id: 5, value: "x" }],
      attributes: [],
      removes: [{ parentId: 1, id: 6 }],
      more: true,
      adds: [
        ...Array.from({ length: count }, (_, at) => ({
          parentId: 4,
          nextId: at === 0 ? 7 : 100 + at - 1,
          node: element(100 + at),
        })),
        {
          parentId: 100,
          nextId: null,
          node: element(5_000, element(5_001, text(5_002)), text(30)),
        },
      ],
    },
  }) as unknown as eventWithTime;

const sent = (...data: eventWithTime[]): Down => ({
  t: "delta",
  tab: "T1",
  epoch: 1,
  seq: 9,
  data,
});

describe("node ids on the wire", () => {
  it("come back as they were, in a snapshot, a large change and a small one", () => {
    for (const events of [[snapshot], [change(40)], [change(2)], [change(40), snapshot, change(2)]])
      expect(decodeDown(encodeMsg(sent(...events)))).toEqual(sent(...events));
  });

  it("leave the events they are written from as they are", () => {
    const events = [structuredClone(snapshot), change(40)];
    encodeMsg(sent(...events));
    expect(events).toEqual([snapshot, change(40)]);
  });

  it("are steps where there are many, and the same whatever number they start from", () => {
    const wire = JSON.parse(encodeMsg(sent(change(40)))) as {
      data: { data: { adds: unknown[] } }[];
    };
    expect(wire.data[0]!.data.adds.slice(1, 3)).toEqual([
      [97, -1, { ...element(1) }],
      [98, -1, { ...element(1) }],
    ]);
    expect(encodeMsg(sent(change(2)))).toBe(JSON.stringify(sent(change(2))));
  });
});
