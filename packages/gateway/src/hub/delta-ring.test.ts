import { EventType, type eventWithTime } from "@mirror/protocol";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { DeltaRing } from "./delta-ring";

const event = (seq: number) =>
  ({ type: EventType.Custom, timestamp: seq, data: { tag: "t", payload: seq } }) as eventWithTime;
const entry = (seq: number, bytes = 10) => ({ seq, event: event(seq), bytes });
const seqs = (events: eventWithTime[]) => events.map((e) => e.timestamp);

const collectGarbage = () => {
  setFlagsFromString("--expose-gc");
  (runInNewContext("gc") as () => void)();
};

describe("DeltaRing", () => {
  it("starts at the first seq pushed into it and slices from any seq it holds", () => {
    const ring = new DeltaRing(10, 1_000);
    expect(ring.startSeq).toBe(1);
    for (const seq of [5, 6, 7]) ring.push(entry(seq));
    expect(ring.startSeq).toBe(5);
    expect(ring.size).toBe(3);
    expect(ring.bytes).toBe(30);
    expect(seqs(ring.from(5))).toEqual([5, 6, 7]);
    expect(seqs(ring.from(7))).toEqual([7]);
    expect(ring.from(8)).toEqual([]);
  });

  it("lets the oldest go past its count", () => {
    const ring = new DeltaRing(3, 1_000);
    for (let seq = 1; seq <= 5; seq++) ring.push(entry(seq));
    expect(ring.size).toBe(3);
    expect(ring.startSeq).toBe(3);
    expect(ring.bytes).toBe(30);
    expect(seqs(ring.from(3))).toEqual([3, 4, 5]);
  });

  it("lets the oldest go past its bytes, but keeps one delta larger than them", () => {
    const ring = new DeltaRing(100, 25);
    ring.push(entry(1));
    ring.push(entry(2));
    ring.push(entry(3));
    expect(seqs(ring.from(ring.startSeq))).toEqual([2, 3]);
    expect(ring.bytes).toBe(20);
    ring.push(entry(4, 50));
    expect(ring.size).toBe(1);
    expect(ring.startSeq).toBe(4);
    expect(ring.bytes).toBe(50);
  });

  it("compacts its storage without changing what it holds", () => {
    const ring = new DeltaRing(10, Number.MAX_SAFE_INTEGER);
    for (let seq = 1; seq <= 5_000; seq++) ring.push(entry(seq));
    expect(ring.size).toBe(10);
    expect(ring.startSeq).toBe(4_991);
    expect(seqs(ring.from(4_995))).toEqual([4_995, 4_996, 4_997, 4_998, 4_999, 5_000]);
  });

  it("keeps no event it let go in memory", () => {
    const ring = new DeltaRing(2, Number.MAX_SAFE_INTEGER);
    const events: WeakRef<eventWithTime>[] = [];
    for (let seq = 1; seq <= 6; seq++) {
      const added = entry(seq);
      events.push(new WeakRef(added.event));
      ring.push(added);
    }
    // A WeakRef holds its target until the task that made it ends.
    return new Promise((resolve) => setTimeout(resolve, 0)).then(() => {
      collectGarbage();
      expect(events.map((ref) => ref.deref()?.timestamp)).toEqual([
        ...Array(4).fill(undefined),
        5,
        6,
      ]);
      expect(ring.size).toBe(2);
    });
  });

  it("empties on clear and starts again at the seq it is given", () => {
    const ring = new DeltaRing(10, 1_000);
    ring.push(entry(1));
    ring.clear(9);
    expect(ring.size).toBe(0);
    expect(ring.bytes).toBe(0);
    expect(ring.startSeq).toBe(9);
    ring.push(entry(12));
    expect(ring.startSeq).toBe(12);
  });
});
