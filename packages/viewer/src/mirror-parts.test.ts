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
/** One of those of a change that left the page's scroller 8 at 500. */
const part = (more = true) => ({
  source: IncrementalSource.Mutation,
  ...(more && { more: [{ id: 8, x: 0, y: 500, height: 9_000 }] }),
});
const scroll = (y = 500, id = 8) => ({ source: IncrementalSource.Scroll, id, x: 0, y });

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
  it("come one a frame, and all that follows in its order", () => {
    const { parts, applied, frame } = setup();
    parts.take(delta(1, part()));
    parts.take(delta(2, part()));
    parts.take(delta(3, part(false)));
    // Where the first part has it already, and another one.
    parts.take(delta(4, scroll(), scroll(70, 9)));
    expect(applied).toEqual([1]);
    frame();
    expect(applied).toEqual([1, 2]);
    frame();
    expect(applied).toEqual([1, 2, 3, 4]);
    parts.take(delta(5, part(false)));
    expect(applied).toHaveLength(5);
  });

  it("come at once when the page has scrolled on, once the first was shown", () => {
    const { parts, applied, frame } = setup();
    parts.take(delta(1, part()));
    for (const seq of [2, 3, 4]) parts.take(delta(seq, part(seq < 4)));
    parts.take(delta(5, scroll(8_000)));
    expect(applied).toEqual([1]);
    frame();
    expect(applied).toEqual([1, 2, 3, 4, 5]);
  });

  it("come at once when the page changes faster than they are shown", () => {
    const { parts, applied, frame } = setup();
    for (const seq of [1, 2, 3, 4]) parts.take(delta(seq, part(seq !== 3)));
    parts.take(delta(5, part(false)));
    frame();
    expect(applied).toEqual([1, 2, 3, 4, 5]);
  });

  it("are of the page in view", () => {
    const { parts, applied } = setup();
    parts.take(delta(100, part()));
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
    expect(applied).toEqual([1, 2, 3]);
    for (const seq of [4, 5]) parts.take(delta(seq, part()));
    parts.reset();
    parts.take(delta(6, part()));
    parts.take(delta(7, part(false)));
    expect(applied).toEqual([1, 2, 3, 4, 6]);
    frame();
    expect(applied).toEqual([1, 2, 3, 4, 6, 7]);
  });
});
