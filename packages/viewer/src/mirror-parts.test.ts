// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventType, IncrementalSource, type Down, type eventWithTime } from "@mirror/protocol";
import { changedIn, createChangeParts, TOGETHER_MS } from "./mirror-parts";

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
  ...{ adds: [], removes: [], texts: [], attributes: [] },
  ...(more && { more: [{ id: 8, x: 0, y: 500, height: 9_000 }] }),
});
const scroll = (y = 500, id = 8) => ({ source: IncrementalSource.Scroll, id, x: 0, y });

function setup() {
  const applied: number[] = [];
  let frames: (() => void)[] = [];
  const page = { rests: false };
  const parts = createChangeParts({
    rests: () => page.rests,
    // Those from 100 on are for another tab.
    apply: ({ seq }) => seq < 100 && applied.push(seq) > 0,
    nextFrame: (shown) => void frames.push(shown),
  });
  return {
    ...{ page, parts, applied },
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

describe("the changes of a page that nobody sees", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  const texts = (count: number, value = "a word") => ({
    source: IncrementalSource.Mutation,
    ...{ adds: [], removes: [], attributes: [] },
    texts: Array.from({ length: count }, (_, id) => ({ id, value })),
  });
  /** Of a page at rest that has taken the first three. */
  const resting = () => {
    const all = setup();
    all.page.rests = true;
    for (const seq of [1, 2, 3]) all.parts.take(delta(seq, texts(1)));
    expect(all.applied).toEqual([]);
    return all;
  };

  it("are applied together after a while, in their order", () => {
    const { parts, applied } = resting();
    vi.advanceTimersByTime(TOGETHER_MS - 1);
    expect(applied).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(applied).toEqual([1, 2, 3]);
    parts.take(delta(4, texts(1)));
    vi.advanceTimersByTime(TOGETHER_MS);
    expect(applied).toEqual([1, 2, 3, 4]);
  });

  it("are there at once when somebody does something, or something else comes that is seen", () => {
    const woken = resting();
    woken.parts.wake();
    expect(woken.applied).toEqual([1, 2, 3]);
    const { page, parts, applied } = resting();
    page.rests = false;
    parts.take(delta(4, texts(1)));
    expect(applied).toEqual([1, 2, 3, 4]);
    vi.advanceTimersByTime(TOGETHER_MS);
    expect(applied).toHaveLength(4);
  });

  it("do not wait when there are many of them, or much text", () => {
    for (const much of [texts(400), texts(1, "a".repeat(100_000))]) {
      const { parts, applied } = resting();
      parts.take(delta(4, much));
      expect(applied).toEqual([1, 2, 3, 4]);
    }
    // Counted anew then.
    const { parts, applied } = resting();
    parts.wake();
    parts.take(delta(4, texts(399)));
    expect(applied).toEqual([1, 2, 3]);
  });

  it("are applied when something asks where the page stands, given up once, and forgotten with it", () => {
    const settled = resting();
    settled.parts.settle();
    expect(settled.applied).toEqual([1, 2, 3]);
    const drained = resting();
    expect(drained.parts.drain().map(({ seq }) => seq)).toEqual([1, 2, 3]);
    const forgotten = resting();
    forgotten.parts.reset();
    vi.advanceTimersByTime(2 * TOGETHER_MS);
    expect([drained.applied, forgotten.applied]).toEqual([[], []]);
  });

  it("show the parts of a large change a frame each all the same", () => {
    const { parts, applied, frame } = resting();
    parts.take(delta(4, part()));
    parts.take(delta(5, part(false)));
    parts.wake();
    expect(applied).toEqual([1, 2, 3, 4]);
    frame();
    expect(applied).toEqual([1, 2, 3, 4, 5]);
  });

  it("say what they change something of, or in", () => {
    const mutation = {
      source: IncrementalSource.Mutation,
      adds: [{ parentId: 1, nextId: null, node: { id: 9 } }],
      removes: [{ parentId: 2, id: 8 }],
      texts: [{ id: 3, value: "" }],
      attributes: [{ id: 4, attributes: {} }],
    };
    const [first, second] = delta(1, mutation, { source: IncrementalSource.Input, id: 5 }).data;
    expect([changedIn(first!), changedIn(second!)]).toEqual([[1, 2, 3, 4], [5]]);
  });
});
