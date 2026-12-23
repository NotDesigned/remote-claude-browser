import { describe, expect, it } from "vitest";
import { EventType, IncrementalSource, type eventWithTime } from "@mirror/protocol";
import { markScrollEnd } from "./scroll-end";

const scrolled = (id: number, y: number) =>
  ({
    type: EventType.IncrementalSnapshot,
    timestamp: 1,
    data: { source: IncrementalSource.Scroll, id, x: 0, y },
  }) as eventWithTime;

describe("markScrollEnd", () => {
  const pane = { nodeType: 1, scrollHeight: 1_000, clientHeight: 400 };
  const nodes = new Map<number, unknown>([
    [1, { nodeType: 9, scrollingElement: pane }],
    [2, pane],
    [3, { nodeType: 9, scrollingElement: null }],
  ]);
  const mark = (id: number, y: number) => {
    const event = scrolled(id, y);
    markScrollEnd(event, (at) => (nodes.get(at) as Node | undefined) ?? null);
    return (event.data as { end?: true }).end;
  };

  it("marks the end of an element and of a document, and a fraction of a pixel before it", () => {
    expect([mark(2, 600), mark(1, 600), mark(2, 599.3)]).toEqual([true, true, true]);
  });

  it("marks nothing else", () => {
    expect([mark(2, 598), mark(1, 0), mark(3, 600), mark(4, 600)]).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    const other = { type: EventType.Load, timestamp: 1, data: {} } as eventWithTime;
    markScrollEnd(other, () => null);
    expect(other.data).toEqual({});
  });
});
