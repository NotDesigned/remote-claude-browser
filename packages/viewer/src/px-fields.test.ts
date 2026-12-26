import type { Box, ScrollArea } from "@mirror/protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createFieldHoles } from "./px-fields";

/** A page of 400 by 700 with one field, which is so high here and ends so far down; or one more `behind`. */
function setup({ glass, film, behind }: { glass?: boolean; film?: Box; behind?: Box } = {}) {
  let height = 50;
  let end = 600;
  let typing = false;
  let looks = 0;
  const edges = (box: Box) => ({
    ...{ left: box.x, top: box.y, right: box.x + box.w, bottom: box.y + box.h },
    ...{ x: box.x, y: box.y, width: box.w, height: box.h },
  });
  const whole = () => edges({ x: 0, y: 0, w: 400, h: 700 });
  const view = {
    getComputedStyle: () => ({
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
  const fieldAt = (box: () => Box) => {
    const field = {
      ...{ ownerDocument: document, parentElement: null, localName: "textarea", isConnected: true },
      getBoundingClientRect: () => edges(box()),
      contains: (other: unknown) => other === field,
    };
    return field;
  };
  const field = fieldAt(() => ({ x: 20, y: end - height, w: 360, h: height }));
  const other = behind && fieldAt(() => behind);
  const here = other ? [field, other] : [field];
  const canvas = { style: { clipPath: "" }, getBoundingClientRect: whole };
  const frame = { contentDocument: document, clientWidth: 400, getBoundingClientRect: whole };
  const all: ScrollArea[] = [{ x: 0, y: 0, w: 400, h: 700, top: 0, max: 900, still: [] }];
  const fields = createFieldHoles({
    frame: () => frame as unknown as HTMLIFrameElement,
    canvas: () => canvas as unknown as HTMLCanvasElement,
    typing: () => typing,
    calm: (work) => work(),
    onChange: () => {},
  });
  return {
    fields,
    looks: () => looks,
    seen: () => canvas.style.clipPath !== "",
    /** Whether the page is seen through the picture there. */
    open: (x: number, y: number) =>
      [...canvas.style.clipPath.matchAll(/M(\d+) (\d+)h(\d+)v(\d+)/g)].filter((part) => {
        const [left, top, w, h] = part.slice(1).map(Number) as [number, number, number, number];
        return x >= left && x < left + w && y >= top && y < top + h;
      }).length %
        2 ===
      0,
    /** The page says how high it has the field, and where it ends there. */
    says: (high: number, at = 600) => fields.told([{ x: 20, y: at - high, w: 360, h: high }], all),
    grows(to: number) {
      height = to;
      fields.update();
    },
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
