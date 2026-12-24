// @vitest-environment node
import { describe, expect, it } from "vitest";
import { EventType, IncrementalSource, type eventWithTime, type Up } from "@mirror/protocol";
import {
  EDIT_REVEAL_MS,
  attachScrollSync,
  createScrollFilter,
  watchReplayScrollRestores,
} from "./scroll";

function scrollEvent(id: number, x: number, y: number): eventWithTime {
  return {
    type: EventType.IncrementalSnapshot,
    timestamp: 1,
    data: { source: IncrementalSource.Scroll, id, x, y },
  } as eventWithTime;
}

/** A filter with a clock, its timers, and scrollers that stand where they were put last. */
function setup(at: Record<number, number> = {}, heights: Record<number, number> = {}) {
  const clock = { now: 1_000 };
  /** Some of the page is still to come. */
  const coming = { partial: false };
  const sent: { nodeId: number; y: number }[] = [];
  const timers = new Map<number, { due: number; run: () => void }>();
  let ids = 0;
  const where = new Map(Object.entries(at).map(([id, y]) => [Number(id), y]));
  const filter = createScrollFilter({
    send: ({ nodeId, y }) => sent.push({ nodeId, y }),
    now: () => clock.now,
    setTimer: ((run: () => void, ms: number) => {
      timers.set(++ids, { due: clock.now + ms, run });
      return ids;
    }) as unknown as typeof setTimeout,
    clearTimer: ((id: number) => timers.delete(id)) as unknown as typeof clearTimeout,
    position: (nodeId) => (where.has(nodeId) ? { x: 0, y: where.get(nodeId)! } : null),
    end: (nodeId) => heights[nodeId] ?? null,
    partial: () => coming.partial,
    // Each of these nodes' tops is at 10 times its id.
    showing: (_nodeId, at) => at.id * 10 - at.top,
    place(nodeId, _x, y) {
      where.set(nodeId, Math.min(y, heights[nodeId] ?? y));
      return true;
    },
  });
  return {
    filter,
    coming,
    sent,
    where,
    /** Time goes by, and the timers that are due run. */
    wait(ms: number) {
      for (const until = clock.now + ms; ;) {
        const next = [...timers].sort(([, a], [, b]) => a.due - b.due)[0];
        if (next === undefined || next[1].due > until) {
          clock.now = until;
          return;
        }
        timers.delete(next[0]);
        clock.now = next[1].due;
        next[1].run();
      }
    },
    /** The person scrolls. */
    scroll(nodeId: number, y: number) {
      where.set(nodeId, y);
      filter.localScroll("T1", nodeId, 0, y);
    },
    /** The page reports a position; what the replay is left to do. */
    page(id: number, y: number, end?: true) {
      const event = scrollEvent(id, 0, y);
      if (end) Object.assign((event as { data: object }).data, { end });
      return filter(event, { tab: "T1", nowMs: clock.now });
    },
  };
}

describe("the person's scroll", () => {
  it("goes up at no more than 10 Hz per scroller, and its last position always", () => {
    const { sent, scroll, wait } = setup();
    scroll(4, 100);
    wait(20);
    scroll(4, 140);
    scroll(12, 75);
    wait(50);
    scroll(4, 220);
    expect(sent).toEqual([
      { nodeId: 4, y: 100 },
      { nodeId: 12, y: 75 },
    ]);
    wait(30);
    expect(sent.at(-1)).toEqual({ nodeId: 4, y: 220 });
    wait(1_000);
    expect(sent).toHaveLength(3);
  });

  it("is not undone by the page's reports of it, however late they are", () => {
    const { where, scroll, wait, page } = setup({ 8: 2_000 });
    page(8, 2_000);
    for (const y of [1_900, 1_800, 1_700, 1_600]) {
      scroll(8, y);
      wait(100);
    }
    // Over a slow link, long after the finger was lifted.
    wait(700);
    for (const y of [1_900, 1_850, 1_700]) {
      page(8, y);
      expect(where.get(8)).toBe(1_600);
      wait(200);
    }
    page(8, 1_600);
    expect(where.get(8)).toBe(1_600);
    wait(5_000);
    expect(where.get(8)).toBe(1_600);
  });

  it("is not undone by where the page was before, which is not known at first", () => {
    const { where, scroll, wait, page } = setup({ 8: 1_000 });
    scroll(8, 1_200);
    wait(700);
    page(8, 1_000);
    wait(5_000);
    expect(where.get(8)).toBe(1_200);
  });

  it("is what the page comes to, wherever it was going when it had not heard of it", () => {
    const { where, scroll, wait, page } = setup({ 8: 5_000 });
    page(8, 5_000);
    scroll(8, 4_900);
    wait(50);
    // A page that follows its end goes on until it gets the position.
    page(8, 5_024);
    wait(700);
    page(8, 5_048);
    expect(where.get(8)).toBe(4_900);
    page(8, 4_900);
    wait(5_000);
    expect(where.get(8)).toBe(4_900);
  });

  it("gives way to the page's own scroll once the page has heard of it", () => {
    const { where, scroll, wait, page, sent } = setup({ 8: 900 });
    scroll(8, 1_000);
    wait(300);
    page(8, 1_000);
    wait(100);
    page(8, 40);
    expect(where.get(8)).toBe(1_000);
    wait(200);
    expect(where.get(8)).toBe(40);
    expect(sent).toHaveLength(1);
  });

  it("waits for no report where the page is already", () => {
    const { where, scroll, wait, page } = setup({ 8: 300 });
    page(8, 500);
    scroll(8, 500);
    wait(600);
    page(8, 540);
    expect(where.get(8)).toBe(540);
  });

  it("does not wait for a report that never comes", () => {
    const { where, scroll, wait, page } = setup({ 8: 300 });
    scroll(8, 500);
    wait(3_100);
    page(8, 540);
    expect(where.get(8)).toBe(540);
  });

  it("goes on in the same page built anew, and not in another", () => {
    const { filter, where, scroll, wait, page } = setup({ 8: 900 });
    scroll(8, 1_200);
    wait(100);
    scroll(8, 1_500);
    filter.reset(true);
    wait(600);
    page(8, 1_200);
    expect(where.get(8)).toBe(1_500);
    filter.reset();
    page(8, 1_200);
    expect(where.get(8)).toBe(1_200);
  });

  it("knows a glide from a rest", () => {
    const { filter, scroll, wait } = setup();
    expect(filter.gliding("T1")).toBe(false);
    scroll(8, 100);
    wait(16);
    expect(filter.gliding("T1")).toBe(true);
    expect(filter.gliding("T2")).toBe(false);
    wait(100);
    expect(filter.gliding("T1")).toBe(false);
  });
});

describe("the page's scroll", () => {
  it("is put in place at once, and its scroll event is not the person's", () => {
    const { filter, where, sent, page } = setup({ 8: 0 });
    expect(page(8, 4_000)).toBeNull();
    expect(where.get(8)).toBe(4_000);
    filter.localScroll("T1", 8, 0, 4_000);
    expect(sent).toEqual([]);
    filter.localScroll("T1", 8, 0, 3_990);
    expect(sent).toEqual([{ nodeId: 8, y: 3_990 }]);
  });

  it("ends where a shorter scroller here ends, which is not the person's either", () => {
    const { filter, where, sent, page } = setup({ 8: 0 }, { 8: 4_000 });
    page(8, 5_000);
    expect(where.get(8)).toBe(4_000);
    filter.localScroll("T1", 8, 0, 4_000);
    expect(sent).toEqual([]);
    filter.localScroll("T1", 8, 0, 3_800);
    expect(sent).toEqual([{ nodeId: 8, y: 3_800 }]);
  });

  it("goes to the end here when the page is at its end", () => {
    const { where, scroll, wait, page } = setup({ 8: 0 }, { 8: 1_200 });
    page(8, 1_000, true);
    expect(where.get(8)).toBe(1_200);
    // The person goes up, and back to the end: the page gets there at a smaller number.
    scroll(8, 900);
    wait(300);
    page(8, 900);
    scroll(8, 1_200);
    wait(300);
    page(8, 1_000, true);
    wait(5_000);
    expect(where.get(8)).toBe(1_200);
    page(8, 1_024, true);
    expect(where.get(8)).toBe(1_200);
  });

  it("holds back nothing of the person's where it moved nothing", () => {
    const { filter, sent, page } = setup({ 8: 300 });
    page(8, 300);
    filter.localScroll("T1", 8, 0, 420);
    expect(sent).toEqual([{ nodeId: 8, y: 420 }]);
  });

  it("names a document's own scroller by the document, as rrweb does", () => {
    const { filter, where, page } = setup({ 0: 0, 10: 0 });
    filter.registerDocumentScroll(1, 0);
    const leave = filter.registerDocumentScroll(20, 10);
    page(1, 80);
    page(20, 90);
    expect([where.get(0), where.get(10)]).toEqual([80, 90]);
    leave();
    page(20, 100);
    expect(where.get(10)).toBe(90);
  });

  it("is left to the replay when there is no such scroller yet", () => {
    const filter = createScrollFilter({ send: () => {}, place: () => false });
    const event = scrollEvent(8, 0, 40);
    expect(filter(event, { tab: "T1", nowMs: 0 })).toBe(event);
  });
});

describe("a page that changes above what is in sight", () => {
  it("shows of a part of it what the page has in sight, unless the person is scrolling there", () => {
    const { filter, where, coming, scroll, wait } = setup({ 8: 0 });
    coming.partial = true;
    const event = scrollEvent(8, 0, 9_000);
    Object.assign(event.data as object, { at: { id: 60, top: 25 } });
    filter(event, { tab: "T1", nowMs: 0 });
    expect(where.get(8)).toBe(575);
    scroll(8, 500);
    filter(event, { tab: "T1", nowMs: 0 });
    coming.partial = false;
    wait(5_000);
    expect(where.get(8)).toBe(500);
  });

  it("hears nothing of a place in a part of it, and then where that is in all of it", () => {
    const { filter, where, sent, coming, scroll, wait } = setup({ 8: 900 });
    coming.partial = true;
    scroll(8, 700);
    wait(250);
    expect(sent).toEqual([]);
    // The rest of it came in above, and what is in sight was held in place.
    where.set(8, 9_700);
    coming.partial = false;
    filter.kept("T1", 8, 0, 9_700);
    wait(100);
    expect(sent).toEqual([{ nodeId: 8, y: 9_700 }]);
  });

  it("is told the new number of the place, while the person scrolls", () => {
    const { filter, where, sent, scroll, wait, page } = setup({ 8: 900 });
    scroll(8, 700);
    wait(50);
    // Older messages came in above, and what is in sight was held in place.
    where.set(8, 1_100);
    filter.kept("T1", 8, 0, 1_100);
    filter.localScroll("T1", 8, 0, 1_100);
    wait(100);
    expect(sent).toEqual([
      { nodeId: 8, y: 700 },
      { nodeId: 8, y: 1_100 },
    ]);
    // The page got the old number first, corrected its place, and got the new one.
    wait(600);
    for (const y of [700, 1_100]) page(8, y);
    wait(5_000);
    expect(where.get(8)).toBe(1_100);
  });

  it("is told nothing while nobody scrolls", () => {
    const { filter, sent, page } = setup({ 8: 0 });
    page(8, 900);
    filter.kept("T1", 8, 0, 860);
    filter.localScroll("T1", 8, 0, 860);
    expect(sent).toEqual([]);
    expect(filter.scrollers("T1")).toEqual([8]);
    expect(filter.scrolled("T1")).toBeNull();
  });
});

describe("a new size that the replay has before the page", () => {
  /** The bars come back over a page at its end, which is kept there: 85 px further down now. */
  const barsBack = () => {
    const setUp = setup({ 8: 0 }, { 8: 4_385 });
    setUp.page(8, 4_300);
    setUp.where.set(8, 4_385);
    setUp.filter.kept("T1", 8, 0, 4_385);
    setUp.filter.keptEnd("T1", 8);
    setUp.filter.localScroll("T1", 8, 0, 4_385);
    expect(setUp.sent).toEqual([]);
    return setUp;
  };

  it("sends the page to its own end once it has the size, wherever that is", () => {
    const { filter, sent, where, page, wait } = barsBack();
    filter.pageResized("T1");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.y).toBeGreaterThan(1_000_000);
    // It gets there, and goes on from there by itself.
    page(8, 4_390, true);
    expect(where.get(8)).toBe(4_385);
    page(8, 40);
    expect(where.get(8)).toBe(40);
    wait(5_000);
    filter.pageResized("T1");
    expect(sent).toHaveLength(1);
  });

  it("sends where the person has scrolled meanwhile, which the page could not go to", () => {
    const { filter, sent, scroll, wait } = barsBack();
    scroll(8, 4_350);
    wait(200);
    filter.pageResized("T1");
    expect(sent).toEqual([
      { nodeId: 8, y: 4_350 },
      { nodeId: 8, y: 4_350 },
    ]);
  });

  it("says nothing to another page", () => {
    for (const forget of [false, true]) {
      const { filter, sent } = barsBack();
      if (forget) filter.reset();
      filter.pageResized(forget ? "T1" : "T2");
      expect(sent).toEqual([]);
    }
  });
});

describe("scrolls replay makes itself", () => {
  it("does not send upstream where replay put a rebuilt frame's document back", async () => {
    let now = 1_000;
    const sent: Up[] = [];
    const filter = createScrollFilter({
      send: (message) => sent.push(message),
      now: () => now,
      place: () => false,
    });
    const handlers = new Map<string, (payload: unknown) => void>();
    const view = { scrollX: 0, scrollY: 800 };
    const root = { nodeType: 1, tagName: "HTML" } as unknown as HTMLElement;
    const frameDoc = {
      documentElement: root,
      body: null,
      scrollingElement: root,
      defaultView: view,
    };
    Object.assign(root, { ownerDocument: frameDoc });
    const replayer = {
      iframe: { contentDocument: {} },
      getMirror: () => ({ getId: (node: unknown) => (node === root ? 41 : -1) }),
      on: (event: string, handler: (payload: unknown) => void) => handlers.set(event, handler),
      off: (event: string) => handlers.delete(event),
    };
    const unwatch = watchReplayScrollRestores(
      replayer as unknown as Parameters<typeof watchReplayScrollRestores>[0],
      filter,
    );

    // The frame's document is rebuilt while the page is at 800, and replay writes the 0 it has.
    handlers.get("scroll-restore")?.(root);
    view.scrollY = 0;
    await Promise.resolve();
    now = 1_016;
    filter.localScroll("T1", 41, 0, 0);
    expect(sent).toEqual([]);

    // Unchanged positions fire no event, and are not waited for.
    handlers.get("scroll-restore")?.(root);
    await Promise.resolve();
    now = 1_400;
    filter.localScroll("T1", 41, 0, 260);
    expect(sent).toEqual([{ t: "scroll", tab: "T1", nodeId: 41, x: 0, y: 260 }]);

    unwatch();
    expect(handlers.size).toBe(0);
    filter.reset();
  });
});

describe("scrolls the browser makes for an edit in the replay", () => {
  /** A document with a composer box around an editor, and the listeners attached to it. */
  function composerPage() {
    const listeners = new Map<string, Array<(event: Event) => void>>();
    const doc = {
      nodeType: 9,
      defaultView: null,
      documentElement: { nodeType: 1 },
      body: { nodeType: 1 },
      scrollingElement: null,
      addEventListener: (type: string, listener: (event: Event) => void) =>
        listeners.set(type, [...(listeners.get(type) ?? []), listener]),
      removeEventListener: (type: string, listener: (event: Event) => void) =>
        listeners.set(
          type,
          (listeners.get(type) ?? []).filter((entry) => entry !== listener),
        ),
    };
    const editor = { nodeType: 1, parentElement: null as unknown };
    const box = {
      nodeType: 1,
      scrollLeft: 0,
      scrollTop: 0,
      parentElement: null,
      contains: (node: unknown) => node === editor || node === box,
    };
    const other = { nodeType: 1, scrollLeft: 0, scrollTop: 0, contains: () => false };
    editor.parentElement = box;
    const ids = new Map<unknown, number>([
      [doc, 1],
      [box, 30],
      [editor, 31],
      [other, 40],
    ]);
    const fire = (type: string, target: unknown, isTrusted = true) => {
      for (const listener of listeners.get(type) ?? [])
        listener({ type, target, isTrusted } as unknown as Event);
    };
    return { doc, editor, box, other, ids, fire, listeners };
  }

  function attach(page: ReturnType<typeof composerPage>, clock: { now: number }) {
    const sent: Up[] = [];
    const filter = createScrollFilter({
      send: (message) => sent.push(message),
      now: () => clock.now,
      place: () => false,
    });
    const detach = attachScrollSync({
      doc: page.doc as unknown as Document,
      tab: "T1",
      getNodeId: (node) => page.ids.get(node) ?? -1,
      filter,
      now: () => clock.now,
    });
    return { sent, filter, detach };
  }

  it("keeps the replay's own caret reveal after typing or a paste from the page", () => {
    const clock = { now: 1_000 };
    const page = composerPage();
    const { sent, filter, detach } = attach(page, clock);
    page.fire("input", page.editor);
    page.box.scrollTop = 966;
    clock.now += 16;
    page.fire("scroll", page.box);
    expect(sent).toEqual([]);
    // The page's own scroll to its caret is not held back as an echo of the person's.
    const server = scrollEvent(30, 0, 970);
    expect(filter(server, { tab: "T1", nowMs: clock.now })).toBe(server);
    detach();
    expect([...page.listeners.values()].every((list) => list.length === 0)).toBe(true);
    filter.reset();
  });

  it("still sends the person's scroll of that box, after the edit or with a finger or wheel", () => {
    const clock = { now: 1_000 };
    const page = composerPage();
    const { sent, filter } = attach(page, clock);
    page.fire("input", page.editor);
    clock.now += EDIT_REVEAL_MS + 1;
    page.box.scrollTop = 300;
    page.fire("scroll", page.box);
    expect(sent).toEqual([{ t: "scroll", tab: "T1", nodeId: 30, x: 0, y: 300 }]);

    clock.now += 1_000;
    page.fire("input", page.editor);
    page.fire("touchmove", page.box);
    page.box.scrollTop = 200;
    page.fire("scroll", page.box);
    expect(sent.at(-1)).toEqual({ t: "scroll", tab: "T1", nodeId: 30, x: 0, y: 200 });

    clock.now += 1_000;
    page.fire("input", page.editor);
    page.fire("wheel", page.box);
    page.box.scrollTop = 100;
    page.fire("scroll", page.box);
    expect(sent.at(-1)).toEqual({ t: "scroll", tab: "T1", nodeId: 30, x: 0, y: 100 });
    filter.reset();
  });

  it("sends a scroll of a box the edited field is not in, and ignores untrusted input", () => {
    const clock = { now: 1_000 };
    const page = composerPage();
    const { sent, filter } = attach(page, clock);
    page.fire("input", page.editor);
    page.other.scrollTop = 50;
    page.fire("scroll", page.other);
    expect(sent).toEqual([{ t: "scroll", tab: "T1", nodeId: 40, x: 0, y: 50 }]);

    clock.now += 1_000;
    page.fire("input", page.editor, false);
    page.box.scrollTop = 120;
    page.fire("scroll", page.box);
    expect(sent.at(-1)).toEqual({ t: "scroll", tab: "T1", nodeId: 30, x: 0, y: 120 });
    filter.reset();
  });
});
