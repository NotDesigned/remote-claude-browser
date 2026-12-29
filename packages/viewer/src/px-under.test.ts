import { describe, expect, it } from "vitest";
import {
  alike,
  clearlyBest,
  evenLines,
  fontOf,
  likeness,
  nearestLines,
  peak,
  pitchOf,
  spreadLines,
  textBetween,
  type Grey,
} from "./px-under";

const grey = (width: number, height: number, ink: (x: number, y: number) => number): Grey => ({
  width,
  height,
  samples: Uint8ClampedArray.from({ length: width * height }, (_, at) =>
    ink(at % width, Math.floor(at / width)),
  ),
});
/** Letters: ink of its own for each place, on paper above and below the line. */
const letters = (x: number, y: number) =>
  y < 4 || y > 13 ? 0 : (Math.imul(x * 31 + (y >> 1) * 17 + 7, 0x9e3779b1) >>> 24) % 2;
const words = grey(60, 18, (x, y) => 255 - 255 * letters(x, y));

describe("whether words of the page are in its picture", () => {
  /** A picture with the words at 20, 30, in the colours given. */
  const shows = (paper: number, ink: number, noise = 0) =>
    grey(120, 90, (x, y) => {
      const on = x >= 20 && x < 80 && y >= 30 && y < 48 && letters(x - 20, y - 30);
      return (on ? ink : paper) + ((x * 7 + y * 3) % 5) * noise;
    });

  it("is told at their place alone, on light paper and on dark, through the encoder's noise", () => {
    for (const picture of [shows(250, 20), shows(30, 230), shows(250, 120, 3)]) {
      expect(likeness(words, picture, 20, 30)).toBeGreaterThan(0.95);
      expect(likeness(words, picture, 20, 30, 3)).toBeGreaterThan(0.9);
      for (const [x, y] of [
        [20, 33],
        [22, 30],
        [20, 0],
        [50, 60],
      ] as const)
        expect(likeness(words, picture, x, y)).toBeLessThan(0.6);
    }
  });

  it("is no for blank paper, and beyond the edge of the picture", () => {
    expect(likeness(words, shows(250, 248, 1), 20, 60)).toBe(0);
    expect(likeness(words, shows(250, 20), 61, 30)).toBe(0);
    expect(likeness(words, shows(250, 20), 20, -1)).toBe(0);
  });
});

describe("which words of the page say where they are", () => {
  const inColumn = (...said: string[]) => alike(said.map((words) => ({ words, column: 30 })));

  it("are not those that differ by a digit from the next line's", () => {
    expect(inColumn("Order 10193 shippe", "Order 10194 shippe")).toEqual([true, true]);
    expect(inColumn("Paragraph 76. The", "Paragraph 77. Tab")).toEqual([true, true]);
    expect(inColumn("the page answers wh", "at a person asks of")).toEqual([false, false]);
  });

  it("are the same words where they stand elsewhere in the line", () => {
    const words = "Order 10193 shippe";
    const said = [30, 212].map((column) => ({ words, column }));
    expect(alike(said)).toEqual([false, false]);
  });

  it("are none in a table, unless they need only be where they were", () => {
    const table = Array.from({ length: 30 }, (_, nth) => ({ nth, like: true }));
    expect(nearestLines(table, true, false)).toEqual([]);
    expect(spreadLines(table)).toEqual([]);
    expect(
      nearestLines(table, true, true)
        .map(({ nth }) => nth)
        .slice(0, 3),
    ).toEqual([29, 28, 27]);
    // One line above it that is like no other says where all of them are, if it is near enough.
    const under = [{ nth: -1, like: false }, ...table.slice(0, 6)];
    expect(nearestLines(under, true, false)).toHaveLength(7);
    expect(nearestLines([under[0]!, ...table], true, false)).toEqual([]);
    expect(nearestLines([under[0]!, ...table], false, false)[0]!.nth).toBe(-1);
    expect(spreadLines([under[0]!, ...table])).toEqual([under[0]]);
  });
});

describe("where a copy of the page belongs", () => {
  /** How well the words fit at each distance, as `peaks` say, and a little everywhere. */
  const fits = (peaks: Record<number, number>) =>
    Array.from({ length: 181 }, (_, at) => ({ off: at - 90, fit: peaks[at - 90] ?? 0.15 }));

  it("is where its words are, and nowhere without them", () => {
    expect(clearlyBest(fits({ 0: 0.33, 37: 0.8 }))).toBe(37);
    expect(clearlyBest(fits({ 36: 0.7, 37: 0.8, 38: 0.75 }))).toBe(37);
    expect(clearlyBest(fits({ 12: 0.33 }))).toBeNull();
    expect(clearlyBest(fits({}).map(({ off }) => ({ off, fit: 0 })))).toBeNull();
  });

  it("is not told by a list, whose next line fits nearly as well", () => {
    // `Order 10193`, where the picture has it, and where it has `Order 10192`.
    expect(clearlyBest(fits({ 0: 0.96, 40: 0.92, 80: 0.9 }))).toBeNull();
    // The right line is further away than was looked: all of these are wrong.
    expect(clearlyBest(fits({ [-80]: 0.75, [-40]: 0.83, 0: 0.78, 40: 0.76 }))).toBeNull();
  });

  it("is told by many lines together, though each of them fits badly", () => {
    const many = { least: 0.25, clearly: 0.1 };
    expect(clearlyBest(fits({ 24: 0.31 }))).toBeNull();
    expect(clearlyBest(fits({ 24: 0.31 }), undefined, many)).toBe(24);
    expect(clearlyBest(fits({ 0: 0.31, 24: 0.27 }), undefined, many)).toBeNull();
  });

  it("is known to less than a pixel", () => {
    const fit = (off: number) => 0.9 - 0.1 * (off - 0.3) ** 2;
    expect(peak(fit(-1), fit(0), fit(1))).toBeCloseTo(0.3);
    expect(peak(0.4, 0.9, 0.4)).toBeCloseTo(0);
    expect(peak(0, 0, 0)).toBe(0);
  });

  it("stays where it was known to be, while nothing fits better", () => {
    // Another browser's letters, blurred, or the lines of a list again.
    expect(clearlyBest(fits({ 1: 0.3 }), 0.4)).toBe(0.4);
    expect(clearlyBest(fits({ 0: 0.96, 40: 0.92 }), 0)).toBe(0);
    expect(clearlyBest(fits({ 0: 0.92, 40: 0.96 }), 0)).toBeNull();
    expect(clearlyBest(fits({ 0: 0.3, 40: 0.7 }), 0)).toBe(40);
    // Nothing is there at all.
    expect(clearlyBest(fits({ 0: 0.16 }), 0)).toBeNull();
  });
});

describe("the text between two heights", () => {
  /** A box of messages, 50 high each, that lie from `top` on; some have no place, or their own. */
  const thread = (
    count: number,
    top: number,
    { upwards = false, hidden = (_: number): boolean => false, stuck = -1 } = {},
  ) => {
    let measured = 0;
    const view = {
      getComputedStyle: ({ nth }: { nth?: number }) => ({
        position: nth === stuck ? "sticky" : "static",
      }),
    };
    const childNodes = Array.from({ length: count }, (_, nth) => ({
      ...{ nth, nodeType: 1, ownerDocument: { defaultView: view } },
      childNodes: [{ nodeType: 3, data: String(nth) }],
      getBoundingClientRect() {
        measured++;
        if (hidden(nth)) return { top: 0, bottom: 0, height: 0 };
        const from = nth === stuck ? 300 : top + 50 * (upwards ? count - 1 - nth : nth);
        return { top: from, bottom: from + 50, height: 50 };
      },
    }));
    const around = { childNodes, ownerDocument: { defaultView: view } } as unknown as Element;
    return {
      between: (from: number, to: number) =>
        [...textBetween(around, from, to)].map(({ data }) => Number(data)),
      measured: () => measured,
    };
  };

  it("is found in a long conversation as fast as in a short one", () => {
    const [short, long] = [thread(100, -2_000), thread(20_000, -500_000)];
    expect(short.between(0, 700)).toEqual(Array.from({ length: 14 }, (_, at) => 40 + at));
    expect(long.between(0, 700)).toEqual(Array.from({ length: 14 }, (_, at) => 10_000 + at));
    expect(long.measured()).toBeLessThan(short.measured() + 40);
  });

  it("is found in what the whole page is wrapped in, which has no box, or a lower one", () => {
    const view = {
      getComputedStyle: ({ display = "block", overflowY = "visible" }: Record<string, string>) => ({
        ...{ display, overflowY, position: "static" },
      }),
    };
    const box = (top: number, height: number, childNodes: unknown[], more = {}) => ({
      ...{ nodeType: 1, childNodes, ownerDocument: { defaultView: view }, scrollHeight: height },
      getBoundingClientRect: () => ({ top, height, bottom: top + height }),
      ...more,
    });
    const lines = Array.from({ length: 40 }, (_, nth) =>
      box(50 * nth - 1_000, 50, [{ nodeType: 3, data: String(nth) }]),
    );
    const seen = (...around: unknown[]) =>
      [...textBetween(box(0, 700, around) as unknown as Element, 0, 100)].map(({ data }) => data);
    expect(seen(box(0, 0, lines, { display: "contents" }))).toEqual(["20", "21"]);
    // As high as the window, with the page scrolled on; and with nothing but floats in it.
    const low = { scrollHeight: 2_000 };
    expect(seen(box(-1_000, 700, lines, low))).toEqual(["20", "21"]);
    expect(seen(box(-1_000, 0, lines, low))).toEqual(["20", "21"]);
    // Not what is cut off there, nor what is not shown at all.
    expect(seen(box(-1_000, 700, lines, { ...low, overflowY: "hidden" }))).toEqual([]);
    expect(seen(box(0, 0, lines, { display: "none", scrollHeight: 0 }))).toEqual([]);
    // What the body cuts off aside is the window's to scroll, unless the root has a rule of its own.
    const bodyIn = (root: object) => {
      const body = box(-1_000, 700, lines, { ...low, overflowY: "auto", parentElement: root });
      return Object.assign(body, { ownerDocument: { defaultView: view, body } });
    };
    expect(seen(bodyIn({}))).toEqual(["20", "21"]);
    expect(seen(bodyIn({ overflowY: "auto" }))).toEqual([]);
  });

  it("is drawn in the page's font, of which the style may say more than it can in one line, or less", () => {
    const parts = { fontStyle: "italic", fontWeight: "500", fontSize: "16px", fontFamily: "Inter" };
    // It asks for other forms of some letters.
    expect(fontOf({ font: "", ...parts })).toBe("italic 500 16px Inter");
    const condensed = "italic 500 condensed 16px / 24px Inter";
    expect(fontOf({ font: condensed, ...parts })).toBe(condensed);
  });

  it("is all there where some have no place, lie over others, or go upwards", () => {
    const hidden = (nth: number) => nth % 3 !== 0 || (nth > 400 && nth < 600);
    expect(thread(1_000, -19_900, { hidden }).between(0, 700)).toEqual([399]);
    expect(thread(1_000, -29_900, { hidden }).between(0, 700)).toEqual([600, 603, 606, 609]);
    expect(thread(1_000, -10_000, { hidden }).between(0, 700)).toEqual([201, 204, 207, 210, 213]);
    expect(thread(1_000, -20_000, { upwards: true }).between(0, 100)).toEqual([598, 599]);
    expect(thread(1_000, -20_000, { stuck: 401 }).between(0, 200)).toEqual([400, 402, 403]);
    expect(thread(1_000, 0).between(-300, -100)).toEqual([]);
    expect(thread(1_000, -50_000).between(0, 300)).toEqual([]);
  });
});

describe("how far apart lines are", () => {
  it("is said by those that are one as far from the next as the other, blank ones left out", () => {
    const code = [0, 20, 40, 80, 100, 120, 140].map((y) => 300 + y);
    expect(evenLines(code)).toEqual({ from: 300, to: 440, pitch: 20 });
    // From the edge inwards: up from the lower one. A heading and a line lie before them there.
    expect(evenLines([...code, 480, 512].reverse())).toEqual({ from: 300, to: 440, pitch: 20 });
    // But what more lines are nearer to it is not said by these.
    expect(evenLines([...code, 480, 512, 536].reverse())).toBeNull();
    // Two spans of one line are not two lines.
    expect(evenLines(code.flatMap((y) => [y, y + 1]))?.pitch).toBeCloseTo(20, 0);
    expect(evenLines(code.slice(0, 5))).toBeNull();
    expect(evenLines([0, 20, 50, 70, 110, 121, 160])).toBeNull();
  });

  /** Ink of lines so far apart, each of its own length, the third of five blank. */
  const inkOf = (pitch: number, lines = 8) =>
    Array.from({ length: Math.round(pitch * lines) }, (_, row) => {
      const line = Math.floor(row / pitch);
      const isLetters = Math.abs(row / pitch - line - 0.5) < 0.2 && line % 5 !== 2;
      return isLetters ? 10 + ((line * 7) % 11) : (row * 7) % 3;
    });

  it("is read off the rows of a picture to a hundredth", () => {
    for (const pitch of [19.5, 20, 24, 30])
      for (const other of [0.9, 1 / 1.07, 1, 1.05, 1.1])
        expect(Math.abs(pitchOf(inkOf(pitch), pitch * other)! / pitch - 1)).toBeLessThan(0.0125);
  });

  it("is not known where nothing comes back with each line", () => {
    expect(pitchOf(new Array<number>(200).fill(0), 20)).toBeNull();
    expect(pitchOf(inkOf(31), 20)).toBeNull();
    const picture = Array.from(
      { length: 240 },
      (_, row) => (Math.imul(row, 0x9e3779b1) >>> 24) / 8,
    );
    expect(pitchOf(picture, 20)).toBeNull();
  });
});
