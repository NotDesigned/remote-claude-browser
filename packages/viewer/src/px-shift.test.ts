import { describe, expect, it } from "vitest";
import {
  MARK_COLUMNS,
  cameAlong,
  isUnchanged,
  marksOf,
  paperColour,
  shiftBetween,
} from "./px-shift";

/** A page as pixels: `line(y)` gives a row's brightness, or its colour, in each column. */
function picture(
  rows: number,
  line: (y: number) => (column: number) => number | number[],
  from = 0,
) {
  const pixels = new Uint8ClampedArray(rows * MARK_COLUMNS * 4);
  for (let row = 0; row < rows; row++) {
    const at = line(row + from);
    for (let column = 0; column < MARK_COLUMNS; column++) {
      const ink = at(column);
      pixels.set(
        typeof ink === "number" ? [ink, ink, ink] : ink,
        (row * MARK_COLUMNS + column) * 4,
      );
    }
  }
  return marksOf(pixels, rows);
}
/** 0 to 255, unlike for each number. */
const hash = (value: number) => {
  const mixed = Math.imul(value ^ (value >>> 15) ^ 0x5bd1e995, 0x2c1b3c6d);
  return Math.imul(mixed ^ (mixed >>> 13), 0x297a2d39) >>> 24;
};
/** Lines of text 24 rows apart, each unlike the others. */
const text = (y: number) => (column: number) => {
  const line = Math.floor(y / 24);
  const inLine = ((y % 24) + 24) % 24;
  if (inLine < 6 || inLine > 17) return 250;
  return hash(hash(line) * 4096 + column * 32 + (inLine >> 2)) < 115 ? 30 : 250;
};
/** A table: each line has its number, of three samples a digit, and the same text as all others. */
const table = (y: number) => (column: number) => {
  const line = 1000 + Math.floor(y / 39);
  const inLine = ((y % 39) + 39) % 39;
  if (inLine === 0) return 215;
  if (inLine < 12 || inLine > 25) return 250;
  const digit = Math.floor((column - 4) / 3);
  const letter = digit >= 0 && digit < 4 ? Number(String(line)[digit]) : 100 + (column >> 2);
  return hash(letter * 4096 + (column % 4) * 32 + (inLine >> 2)) < 115 ? 30 : 250;
};
/** Boxes one under the other that differ in their colour alone. */
const cards = (y: number) => () => {
  const inCard = ((y % 300) + 300) % 300;
  const tint = hash(Math.floor(y / 300)) % 90;
  return inCard < 14 ? 250 : [180 + tint - 45, 190, 180 - tint + 45];
};
const all = { usable: () => true, expected: 0, low: -Infinity, high: Infinity };

describe("how far a picture has scrolled", () => {
  it("is found to the row, up and down, and none is none", () => {
    const before = picture(600, text, 1000);
    for (const shift of [0, 1, -1, 37, -48, 240, -263])
      expect(shiftBetween(before, picture(600, text, 1000 + shift), all)).toBe(shift);
  });

  it("is found where all that another place has in common is a few rows that look blank at first", () => {
    // At its top there is what a quick look at a few columns misses, and at its end nothing.
    const dots = (y: number) => (column: number) =>
      column < 40 && column % 4 > 0 && y % 8 < 4 ? 30 : 250;
    const page = (y: number) => (y < 90 ? dots(y) : y > 510 ? () => 250 : text(y));
    // The page stands between two rows of the picture.
    const between = (y: number) => (column: number) =>
      0.8 * page(y)(column) + 0.2 * page(y + 1)(column);
    for (const shift of [0, 30, -40]) {
      const [before, after] = [picture(600, page), picture(600, between, shift)];
      expect(shiftBetween(before, after, { ...all, low: -60, high: 60 })).toBe(shift);
    }
  });

  it("is found on a video's picture, which lacks the middle row and column of an odd size", () => {
    // Signs of thin strokes, as all are that the page has no font for.
    const signs = (y: number) => (column: number) => {
      const [line, inLine] = [Math.floor(y / 24), ((y % 24) + 24) % 24];
      if (inLine < 6 || inLine > 17 || column > 40 + (hash(line) % 80)) return 250;
      const isEdge = inLine === 6 || inLine === 17;
      return (isEdge && column % 6 < 5) || column % 6 === 0 || column % 6 === 4 ? 60 : 250;
    };
    for (const shift of [0, 30, -30]) {
      // Beyond the middle all is a row further up, and by a part of a sample further left.
      const video = (row: number) => (column: number) => {
        const line = signs((row < 300 ? row : row + 1) + shift);
        return column < 64 ? line(column) : (line(column) + line(column + 1)) / 2;
      };
      const found = shiftBetween(picture(600, signs), picture(600, video), all);
      expect(typeof found === "number" ? Math.abs(found - shift) : found).toBeLessThanOrEqual(1);
    }
  });

  it("is looked for where the page should be first, which takes a part of the time", () => {
    const [before, after] = [picture(600, text, 1000), picture(600, text, 1037)];
    const looks = (options: Partial<typeof all>) => {
      let count = 0;
      const samples = new Proxy(before.samples, {
        get(target, at) {
          count++;
          return Reflect.get(target, at) as unknown;
        },
      });
      expect(shiftBetween({ ...before, samples }, after, { ...all, ...options })).toBe(37);
      return count;
    };
    const everywhere = looks({});
    expect(looks({ expected: 40, low: -24, high: 64 })).toBeLessThan(everywhere * 0.6);
    // And everywhere when it is not there.
    expect(looks({ expected: -100, low: -124, high: -76 })).toBeGreaterThan(everywhere);
  });

  it("is found under a header and a composer that stay, and an answer that grows", () => {
    const header = (y: number) => (column: number) => (y % 9 < 4 && column % 3 ? 90 : 200);
    const withHeader = (offset: number) => (y: number) =>
      y < 60 || y >= 540 ? header(y) : y > 480 ? text(y * 3) : text(y + offset);
    const before = picture(600, withHeader(0));
    const after = picture(600, withHeader(80));
    const usable = (row: number) => row >= 60 && row < 540;
    expect(shiftBetween(before, after, { ...all, usable })).toBe(80);
  });

  it("is told by one digit in a table, and by colour alone, wherever the page is thought to be", () => {
    for (const page of [table, cards]) {
      const before = picture(600, page, 5000);
      for (const shift of [0, 7, 60, -148, 222])
        for (const amiss of [0, 60, -60, 148, -148])
          expect(
            shiftBetween(before, picture(600, page, 5000 + shift), {
              ...all,
              expected: shift + amiss,
            }),
          ).toBe(shift);
    }
  });

  it("is the nearest to where the page is thought to be, and not back, where lines are all the same", () => {
    const ruled = (y: number) => () => (y % 30 < 2 ? 40 : 250);
    const before = picture(600, ruled);
    const after = picture(600, ruled, 90);
    expect(shiftBetween(before, after, { ...all, expected: 95 })).toBe(90);
    expect(shiftBetween(before, after, { ...all, expected: 25 })).toBe(30);
    expect(shiftBetween(before, after, { ...all, expected: -40, low: 0, high: 100 })).toBe(0);
  });

  it("is where the pictures say, also where the page should not be", () => {
    const back = picture(600, text, 940);
    expect(shiftBetween(picture(600, text, 1000), back, { ...all, low: 0, high: 100 })).toBe(-60);
  });

  it("cannot be told on blank paper, nor from one page to another", () => {
    const blank = picture(600, () => () => 250);
    expect(shiftBetween(blank, blank, all)).toBe("blank");
    const other = (y: number) => text(y * 5 + 77_777);
    expect(shiftBetween(picture(600, text), picture(600, other), all)).toBeNull();
  });

  it("stands the encoder's noise", () => {
    const noisy = (y: number) => (column: number) =>
      text(y)(column) + ((y * 13 + column * 7) % 15) - 7;
    expect(shiftBetween(picture(600, text), picture(600, noisy, 51), all)).toBe(51);
  });
});

describe("a part of the picture", () => {
  const header = { top: 0, bottom: 60, left: 0, right: MARK_COLUMNS };
  /** The text with a header over it as far down as it has come. */
  const page = (down: number) => (from: number) =>
    picture(600, (y) => (y - from < down ? (column) => (column % 9 ? 90 : 200) : text(y)), from);

  it("came along when it is the page's own text, and not when something lies there", () => {
    expect(cameAlong(page(0)(1000), page(0)(1080), 80, header, false)).toBe(true);
    expect(cameAlong(page(60)(1000), page(60)(1080), 80, header, false)).toBe(false);
    // One that has just left, or just come.
    expect(cameAlong(page(60)(1000), page(0)(1080), 80, header, false)).toBe(true);
    expect(cameAlong(page(0)(1000), page(60)(1080), 80, header, true)).toBe(false);
  });

  it("is not the page's for going the way of the text, as a header that slides in does", () => {
    expect(cameAlong(page(20)(1000), page(60)(960), -40, header, false)).toBeNull();
  });

  it("is not told on blank paper", () => {
    const blank = picture(600, () => () => 250);
    expect(cameAlong(blank, blank, 80, header, true)).toBeNull();
  });
});

it("takes the colour there is most of for paper", () => {
  const pixels = [250, 249, 245, 255, 30, 30, 30, 255, 251, 249, 245, 255];
  expect(paperColour(pixels)).toBe("rgb(251 249 245)");
});

describe("whether a page still shows what it did", () => {
  const before = picture(600, text, 1000);
  const usable = () => true;

  it("is so for one that is hardly further, less sharp, or has a word more", () => {
    expect(isUnchanged(before, picture(600, text, 1012), 12, usable)).toBe(true);
    const blurred = (y: number) => (column: number) =>
      0.86 * text(y)(column) + 0.07 * (text(y)(column - 1) + text(y)(column + 1));
    expect(isUnchanged(before, picture(600, blurred, 1000), 0, usable)).toBe(true);
    const more = (y: number) => (Math.floor(y / 24) === 50 ? () => 250 : text(y));
    expect(isUnchanged(before, picture(600, more, 1000), 0, usable)).toBe(true);
  });

  it("is not where something has opened or closed in it", () => {
    for (const by of [-72, 72]) {
      const opened = (y: number) => text(y < 1400 ? y : y - by);
      expect(isUnchanged(before, picture(600, opened, 1000), 0, usable)).toBe(false);
    }
  });
});
