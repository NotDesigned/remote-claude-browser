import type { Box, ScrollArea } from "@mirror/protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createFieldHoles } from "./px-fields";

/** A page of 400 by 700 with one field, which is so high here and ends so far down; or one more `behind`. */
function setup({ glass, film, behind }: { glass?: boolean; film?: Box; behind?: Box } = {}) {
  let height = 50;
  let end = 600;
  let typing = false;
  /** How much was typed, and what of it the page has. */
  let typed = 0;
  let taken = 0;
  let resized = () => {};
  let looks = 0;
  const edges = (box: Box) => ({
    ...{ left: box.x, top: box.y, right: box.x + box.w, bottom: box.y + box.h },
    ...{ x: box.x, y: box.y, width: box.w, height: box.h },
  });
  const whole = () => edges({ x: 0, y: 0, w: 400, h: 700 });
  const view = {
    ResizeObserver: class {
      constructor(callback: () => void) {
        resized = callback;
      }
      observe() {}
      disconnect() {}
    },
    getComputedStyle: () => ({
      boxSizing: "border-box",
      ...{ overflowX: "visible", overflowY: "visible", opacity: "1" },
      backgroundColor: glass ? "rgba(255, 255, 255, 0.2)" : "rgb(255, 255, 255)",
    }),
  };
  const films = film ? [{ getBoundingClientRect: () => edges(film) }] : [];
  const document: Record<string, unknown> = {
    documentElement: { clientWidth: 400, clientHeight: 700 },
    defaultView: view,
    querySelectorAll(selectors: string) {
      looks++;
      return selectors === "iframe" ? [] : /video/.test(selectors) ? films : here;
    },
    elementFromPoint: (_x: number, y: number) =>
      other && (y < end - height || y >= end) ? other : field,
  };
  const fieldAt = (box: (least: number) => Box) => {
    let least = 0;
    const field = {
      ...{ ownerDocument: document, parentElement: null, localName: "textarea", isConnected: true },
      setAttribute: (_name: string, height: string) => (least = Number(height)),
      removeAttribute: () => (least = 0),
      getBoundingClientRect: () => edges(box(least)),
      contains: (other: unknown) => other === field,
    };
    return field;
  };
  const field = fieldAt((least) => {
    const h = Math.max(height, least);
    return { x: 20, y: end - h, w: 360, h };
  });
  const other = behind && fieldAt(() => behind);
  const here = other ? [field, other] : [field];
  const canvas = {
    dataset: {} as Record<string, string>,
    getBoundingClientRect: whole,
  };
  let holes: readonly Box[] = [];
  const moved: number[] = [];
  const frame = { contentDocument: document, clientWidth: 400, getBoundingClientRect: whole };
  const all: ScrollArea[] = [{ x: 0, y: 0, w: 400, h: 700, top: 0, max: 900, still: [] }];
  const fields = createFieldHoles({
    frame: () => frame as unknown as HTMLIFrameElement,
    canvas: () => canvas as unknown as HTMLCanvasElement,
    cut: (now) => (holes = now),
    typing: () => typing,
    typed() {
      const last = typed;
      return () => taken >= last;
    },
    calm: (work) => work(),
    onChange: () => {},
    onMoved: () => void moved.push(typed),
  });
  return {
    ...{ fields, field, canvas, moved },
    looks: () => looks,
    seen: () => holes.length > 0,
    /** Whether the page is seen through the picture there. */
    open: (x: number, y: number) =>
      holes.filter(
        (hole) => x >= hole.x && x < hole.x + hole.w && y >= hole.y && y < hole.y + hole.h,
      ).length === 1,
    /** The page says how high it has the field, and where it ends there. */
    says: (high: number, at = 600) => fields.told([{ x: 20, y: at - high, w: 360, h: high }], all),
    grows(to: number) {
      height = to;
      fields.update();
      resized();
    },
    /** One types or deletes something, and the page has it later. */
    edits(to: number) {
      typed++;
      height = to;
      resized();
    },
    pageTakes: (count = 1) => (taken += count),
    moves(to: number) {
      end = to;
      fields.update();
    },
    types: (on: boolean) => (typing = on),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => setTimeout(callback, 16));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("sees a field that the page has here too, and one that is laid out otherwise no more", () => {
  const { seen, says, grows } = setup();
  says(50);
  expect(seen()).toBe(true);
  grows(90);
  vi.advanceTimersByTime(1_000);
  expect(seen()).toBe(true);
  vi.advanceTimersByTime(2_000);
  expect(seen()).toBe(false);
  // Its style has come, and nobody waits for that.
  grows(50);
  vi.advanceTimersByTime(300);
  expect(seen()).toBe(true);
});

it("goes on seeing a field that grows faster than the page says so", () => {
  const { seen, says, grows, types } = setup();
  says(50);
  for (let height = 70; height < 270; height += 20) {
    grows(height);
    vi.advanceTimersByTime(500);
    says(height - 20);
    vi.advanceTimersByTime(500);
    expect(seen()).toBe(true);
  }
  // What was typed waits for the connection to be back.
  types(true);
  grows(300);
  vi.advanceTimersByTime(10_000);
  expect(seen()).toBe(true);
  types(false);
  says(300);
  vi.advanceTimersByTime(10_000);
  expect(seen()).toBe(true);
});

it("does not see a field that has moved before its picture shows it there", () => {
  const { fields, seen, says, moves } = setup();
  says(50);
  // The composer of a new conversation goes to the end of the page with the first message.
  moves(690);
  vi.advanceTimersByTime(16);
  expect(seen()).toBe(false);
  vi.advanceTimersByTime(1_000);
  expect(seen()).toBe(false);
  fields.painted();
  says(50, 690);
  expect(seen()).toBe(true);
  // The page says so before a picture shows it.
  moves(400);
  vi.advanceTimersByTime(16);
  says(50, 400);
  expect(seen()).toBe(false);
  fields.painted();
  vi.advanceTimersByTime(16);
  expect(seen()).toBe(true);
  // Or none comes: the last one had it there already.
  moves(690);
  vi.advanceTimersByTime(16);
  says(50, 690);
  vi.advanceTimersByTime(500);
  expect(seen()).toBe(true);
  // With a scroll it has gone in the picture.
  fields.scrolling(true);
  says(50, 690);
  moves(500);
  vi.advanceTimersByTime(16);
  expect(seen()).toBe(false);
  says(50, 500);
  fields.scrolling(false);
  expect(seen()).toBe(true);
});

it("sees no field while the page may open a list over it", () => {
  const { fields, seen, says } = setup();
  says(50);
  fields.stepAside();
  expect(seen()).toBe(false);
  // Until the page says where its fields are, or none has opened.
  says(50);
  expect(seen()).toBe(true);
  fields.stepAside();
  vi.advanceTimersByTime(1_100);
  expect(seen()).toBe(true);
});

it("sees no field with something in it, or behind it, that is not here", () => {
  const behind = { x: 0, y: 500, w: 400, h: 200 };
  const seen = (page: Parameters<typeof setup>[0]) => {
    const { seen, says } = setup(page);
    says(50);
    return seen();
  };
  expect(seen({ glass: true, film: behind })).toBe(false);
  expect(seen({ glass: true, film: { ...behind, y: 0 } })).toBe(true);
  expect(seen({ glass: true })).toBe(true);
  expect(seen({ film: behind })).toBe(true);
});

it("sees a field that comes to lie over another one, and not the other any more", () => {
  const behind = { x: 20, y: 415, w: 360, h: 50 };
  const { fields, open, grows } = setup({ behind });
  fields.told([{ x: 20, y: 550, w: 360, h: 50 }, behind]);
  expect([420, 460, 500, 560].map((y) => open(200, y))).toEqual([true, true, false, true]);
  // Both are there at 440 and below.
  grows(160);
  vi.advanceTimersByTime(16);
  expect([420, 460, 500, 560].map((y) => open(200, y))).toEqual([true, true, true, true]);
  fields.told([{ x: 20, y: 440, w: 360, h: 160 }]);
  expect([420, 460, 500, 560].map((y) => open(200, y))).toEqual([false, true, true, true]);
});

it("is not looked for in a page that is left without having had one", () => {
  const { fields, looks } = setup();
  fields.told([]);
  expect(looks()).toBe(0);
});

it("gets lower here only when the page has the text and its picture shows it", () => {
  const { fields, open, says, grows, edits, pageTakes } = setup();
  grows(200);
  says(200);
  /** The field is seen over all it covers, without the page above it. */
  const isAsHighAs = (high: number) => open(200, 605 - high) && !open(200, 595 - high);
  const tick = (ms = 16) => vi.advanceTimersByTime(ms);
  expect(isAsHighAs(200)).toBe(true);
  // A message is sent. Its text is gone at once, and the box around that not yet.
  edits(20);
  expect(isAsHighAs(200)).toBe(true);
  // An answer streams: pictures from before that come all the time.
  fields.painted();
  tick(100);
  expect(isAsHighAs(200)).toBe(true);
  pageTakes();
  tick();
  expect(isAsHighAs(200)).toBe(true);
  fields.painted();
  tick(32);
  expect(isAsHighAs(20)).toBe(true);
  // The next message grows meanwhile, and then line after line of it is deleted.
  edits(80);
  tick();
  expect(isAsHighAs(80)).toBe(true);
  for (const height of [60, 40, 20]) edits(height);
  pageTakes(2);
  tick();
  fields.painted();
  tick(32);
  // Of the lines, the first: what grew is at once as high as it is here.
  expect(isAsHighAs(60)).toBe(true);
  // The picture of the others is here a moment before the page's word.
  fields.painted();
  tick(20);
  pageTakes(2);
  tick(32);
  expect(isAsHighAs(20)).toBe(true);
});

it("is not seen through a picture from before the phone was turned", () => {
  const { fields, canvas, seen, says } = setup();
  says(50);
  canvas.dataset.otherWidth = "";
  fields.update();
  vi.advanceTimersByTime(16);
  expect(seen()).toBe(false);
  delete canvas.dataset.otherWidth;
  fields.painted();
  vi.advanceTimersByTime(16);
  expect(seen()).toBe(true);
});

it("knows a change in one of its fields, around it or beside it, from any other", () => {
  const { fields, says, field } = setup();
  type Fake = { nodeType: number; parentNode: Fake | null; contains(other: unknown): boolean };
  const under = (parentNode: Fake | null, nodeType = 1): Fake => {
    const node: Fake = {
      ...{ nodeType, parentNode },
      contains: (other) => {
        for (let at = other as Fake | null; at; at = at.parentNode) if (at === node) return true;
        return false;
      },
    };
    return node;
  };
  const body = under(null);
  const card = under(body);
  const row = under(card);
  const own = Object.assign(field, under(row)) as unknown as Fake;
  own.contains = (other) => other === own || (other as Fake | null)?.parentNode === own;
  const note = under(card);
  const menu = under(body);
  const thread = under(body);
  const message = under(thread);
  const touched = (node: Fake | null) => fields.touches(node as unknown as Node | null);
  says(50);
  const seen = { own, line: under(own), row, card, note, words: under(note, 3), menu, thread };
  for (const [name, node] of Object.entries(seen))
    expect([name, touched(node)]).toEqual([name, true]);
  const others = { message, text: under(message, 3), item: under(menu), none: null };
  for (const [name, node] of Object.entries(others))
    expect([name, touched(node)]).toEqual([name, false]);
  fields.told([]);
  expect(touched(own)).toBe(false);
});

it("asks for what has moved the page's fields, as often as they have moved", () => {
  const { says, moved } = setup();
  says(50);
  says(50);
  expect(moved).toHaveLength(1);
  says(50, 578);
  expect(moved).toHaveLength(2);
});

it("shows a password that the page shows as the picture has it, and hides it again", () => {
  const { fields, says, field, seen } = setup();
  const password = Object.assign(field, {
    ...{ localName: "input", tagName: "INPUT", type: "password" },
    getAttribute: () => null,
  });
  const has = () => fields.has(password as unknown as Element);
  const becomes = (type: string) => {
    password.type = type;
    fields.update();
    vi.advanceTimersByTime(16);
    return [seen(), has()];
  };
  says(50);
  expect([seen(), has()]).toEqual([true, true]);
  expect(becomes("text")).toEqual([false, false]);
  expect(becomes("password")).toEqual([true, true]);
});
