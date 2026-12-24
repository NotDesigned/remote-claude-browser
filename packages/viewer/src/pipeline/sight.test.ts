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
    get children() {
      return rows.map(element);
    },
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
    scrollTo: ({ top }: { top: number }) => void (scroller.scrollTop = top),
    ownerDocument: {
      scrollingElement: null,
      defaultView: {
        getComputedStyle: () => ({ getPropertyValue: () => anchoring, position: "static" }),
      },
      elementFromPoint: (_x: number, y: number) =>
        element(rows[Math.floor((scroller.scrollTop + y - topOf()) / 40)]),
    },
  };
  const topOf = () => scroller.getBoundingClientRect().top;
  const element = (row: string | undefined) =>
    row === undefined
      ? null
      : {
          row,
          get isConnected() {
            return rows.includes(row);
          },
          children: [],
          getBoundingClientRect: () => {
            const top = topOf() + rows.indexOf(row) * 40 - scroller.scrollTop;
            return { top, bottom: top + 40, height: 40 };
          },
        };
  return {
    scroller,
    hold: (asThePage?: boolean) => holdSight(scroller as unknown as Element, asThePage),
  };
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

  it("leaves a scroller where it is when what is around it moves", () => {
    // A picture above both gets its room, and the page around them scrolls down by as much.
    const { scroller, hold } = list(rows(), 85);
    let top = 60;
    scroller.getBoundingClientRect = () => ({ left: 0, top });
    const settle = hold();
    top = 260;
    settle();
    expect(scroller.scrollTop).toBe(85);
  });

  it("holds the end as well over what the page keeps in place there too", () => {
    const shown = rows();
    const { scroller, hold } = list(shown, 140);
    const settle = hold(true);
    shown.unshift("x");
    settle();
    expect(scroller.scrollTop).toBe(180);
  });

  it("holds the same thing as the page's browser: a turn whose last lines are out of sight stays", () => {
    // A picture in it takes its room: the turn's own top does not move, and all below it does.
    let picture = 0;
    const box = (top: () => number, height: () => number, children: object[] = []) => ({
      isConnected: true,
      children,
      getBoundingClientRect: () => ({
        top: top() - scroller.scrollTop,
        bottom: top() + height() - scroller.scrollTop,
        height: height(),
      }),
    });
    const turn = box(
      () => 0,
      () => 300 + picture,
      [
        box(
          () => picture,
          () => 292,
        ),
      ],
    );
    const next = box(
      () => 300 + picture,
      () => 60,
    );
    const { scroller, hold } = list([], 295);
    Object.defineProperty(scroller, "children", { value: [turn, next] });
    scroller.contains = () => true;
    Object.assign(scroller.ownerDocument, { elementFromPoint: () => next });
    const settle = hold(true);
    picture = 200;
    settle();
    expect(scroller.scrollTop).toBe(295);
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
