// @vitest-environment node
import { describe, expect, it } from "vitest";
import { atEnd, holdSight, scrolledInSight } from "./sight";

/** A scroller 100 px high over rows of 40 px, laid out by their order. */
function list(rows: string[], scrollTop: number, anchoring = "") {
  const scroller = {
    isConnected: true,
    clientWidth: 50,
    clientHeight: 100,
    scrollTop,
    get scrollHeight() {
      return rows.length * 40;
    },
    contains: (node: { row?: string }) => node.row !== undefined,
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
    scrollTo: ({ top }: { top: number }) => void (scroller.scrollTop = top),
    ownerDocument: {
      scrollingElement: null,
      defaultView: { getComputedStyle: () => ({ getPropertyValue: () => anchoring }) },
      elementFromPoint: (_x: number, y: number) =>
        element(rows[Math.floor((scroller.scrollTop + y) / 40)]),
    },
  };
  const element = (row: string | undefined) =>
    row === undefined
      ? null
      : {
          row,
          get isConnected() {
            return rows.includes(row);
          },
          getBoundingClientRect: () => ({
            top: rows.indexOf(row) * 40 - scroller.scrollTop,
            height: 40,
          }),
        };
  return { scroller, hold: (rest?: boolean) => holdSight(scroller as unknown as Element, rest) };
}

describe("holdSight", () => {
  const rows = () => ["a", "b", "c", "d", "e", "f"];

  it("keeps what is in sight in its place when something comes in above, or goes", () => {
    const shown = rows();
    const { scroller, hold } = list(shown, 85);
    let settle = hold();
    shown.unshift("x", "y");
    settle();
    expect(scroller.scrollTop).toBe(165);
    settle = hold();
    shown.splice(0, 1);
    settle();
    expect(scroller.scrollTop).toBe(125);
  });

  it("goes by what is left of it when the page replaced some", () => {
    const shown = rows();
    const { scroller, hold } = list(shown, 85);
    const settle = hold();
    shown.splice(2, 1, "x", "y");
    settle();
    expect(scroller.scrollTop).toBe(125);
  });

  it("keeps it for the rest of a change in parts at the end too, and in any browser", () => {
    for (const [scrollTop, anchoring] of [
      [140, ""],
      [140, "auto"],
      [85, "auto"],
    ] as const) {
      const shown = rows();
      const { scroller, hold } = list(shown, scrollTop, anchoring);
      const settle = hold(true);
      shown.unshift("x", "y");
      settle();
      // The browser itself goes no further than the end.
      expect(Math.min(scroller.scrollTop, 220)).toBe(scrollTop + 80);
    }
  });

  it("leaves alone what comes in below, the end, and a browser that anchors by itself", () => {
    for (const [scrollTop, anchoring, change] of [
      [85, "", (shown: string[]) => shown.push("x")],
      [140, "", (shown: string[]) => shown.unshift("x")],
      [85, "auto", (shown: string[]) => shown.unshift("x")],
    ] as const) {
      const shown = rows();
      const { scroller, hold } = list(shown, scrollTop, anchoring);
      const settle = hold();
      change(shown);
      settle();
      expect(scroller.scrollTop).toBe(scrollTop);
    }
  });
});

describe("another size", () => {
  const box = (scrollTop: number, scrollHeight: number, parentElement: object | null = null) =>
    ({ clientHeight: 100, scrollHeight, scrollTop, parentElement }) as Element;
  /** A page with one element under each point of its middle line. */
  const page = (...under: object[]) =>
    scrolledInSight({
      documentElement: { clientWidth: 400, clientHeight: 100 },
      elementFromPoint: (x: number) => under[x / 100 - 1] ?? null,
    } as unknown as Document);

  it("moves what is scrolled around what is in sight", () => {
    const root = box(0, 100);
    const list = box(0, 300, root);
    const chat = box(500, 1000, root);
    const message = box(0, 40, chat);
    expect(page(list, message, message)).toEqual([chat]);
    expect(page(list)).toEqual([]);
  });

  it("keeps at its end only what stands there", () => {
    expect(atEnd(box(900, 1000))).toBe(true);
    expect(atEnd(box(500, 1000))).toBe(false);
    // Nothing to scroll is no end that somebody reads at.
    expect(atEnd(box(0, 100))).toBe(false);
  });
});
