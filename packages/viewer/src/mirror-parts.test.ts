// @vitest-environment node
import { describe, expect, it } from "vitest";
import { EventType, IncrementalSource, type Down, type eventWithTime } from "@mirror/protocol";
import { createChangeParts } from "./mirror-parts";

type Delta = Extract<Down, { t: "delta" }>;

const delta = (seq: number, ...data: object[]): Delta => ({
  t: "delta",
  tab: "T1",
  epoch: 1,
  seq,
  data: data.map(
    (each) =>
      ({ type: EventType.IncrementalSnapshot, timestamp: seq, data: each }) as eventWithTime,
  ),
});
const part = (more = true) => ({ source: IncrementalSource.Mutation, ...(more && { more }) });
const scroll = { source: IncrementalSource.Scroll };

function setup() {
  const applied: number[] = [];
  let frames: (() => void)[] = [];
  const parts = createChangeParts({
    // Those from 100 on are for another tab.
    apply: ({ seq }) => seq < 100 && applied.push(seq) > 0,
    nextFrame: (shown) => void frames.push(shown),
  });
  return {
    parts,
    applied,
    /** The browser shows what is there. */
    frame() {
      const due = frames;
      frames = [];
      for (const shown of due) shown();
    },
  };
}

describe("the parts of a large change", () => {
  it("come one a frame, with the scroll of the first and all that follows in its order", () => {
    const { parts, applied, frame } = setup();
    parts.take(delta(1, part()));
    parts.take(delta(2, scroll));
    parts.take(delta(3, part()));
    parts.take(delta(4, part(false)));
    parts.take(delta(5, scroll));
    expect([applied, parts.unfinished()]).toEqual([[1, 2], true]);
    frame();
    expect(applied).toEqual([1, 2, 3]);
    frame();
    expect([applied, parts.unfinished()]).toEqual([[1, 2, 3, 4, 5], false]);
    parts.take(delta(6, part(false)));
    expect(applied).toHaveLength(6);
  });

  it("are of the page in view", () => {
    const { parts, applied } = setup();
    parts.take(delta(100, part()));
    expect(parts.unfinished()).toBe(false);
    parts.take(delta(1, part(false)));
    expect(applied).toEqual([1]);
  });

  it("wait for no frame that was already shown", () => {
    const { parts, applied, frame } = setup();
    parts.take(delta(1, part()));
    frame();
    parts.take(delta(2, part()));
    expect(applied).toEqual([1, 2]);
  });

  it("are all applied when something asks where the page stands, and forgotten with the page", () => {
    const { parts, applied, frame } = setup();
    for (const seq of [1, 2, 3]) parts.take(delta(seq, part(seq < 3)));
    parts.settle();
    expect([applied, parts.unfinished()]).toEqual([[1, 2, 3], false]);
    for (const seq of [4, 5]) parts.take(delta(seq, part()));
    parts.reset();
    expect(parts.unfinished()).toBe(false);
    parts.take(delta(6, part()));
    parts.take(delta(7, part(false)));
    expect(applied).toEqual([1, 2, 3, 4, 6]);
    frame();
    expect(applied).toEqual([1, 2, 3, 4, 6, 7]);
  });
});
