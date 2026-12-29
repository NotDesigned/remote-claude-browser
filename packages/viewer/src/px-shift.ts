/**
 * How far one picture of a page has scrolled from the one before it, read off the pictures.
 *
 * The page's scroll position would have to be matched to the frame that shows it, across the
 * page's compositor, the display grab and the encoder: a frame off is a jump of a line of text. The
 * pictures themselves say it to the pixel. Each is reduced to a few columns, at its own height, and the
 * shift is the one at which the two differ least.
 *
 * In a table or a log every line looks like the others, and a guess of where the page should be is off
 * by several of them. What tells them apart is one digit, so all of each compared row counts, not
 * only whether it is about the same.
 */

/** Close enough together that a digit of small print has three of them. */
export const MARK_COLUMNS = 128;
/** Of every fourth its colour counts too: boxes and pictures may differ in nothing else. */
const COLOURED = 4;
const ROW_SAMPLES = MARK_COLUMNS + MARK_COLUMNS / COLOURED;
/** Every shift is tried with every fourth column of a few rows, and the likely ones with all. */
const ROUGH_STRIDE = 4;
const ROUGH = { edges: 20, others: 12 };
const FINE = { edges: 64, others: 32 };
/** Between two pictures' samples of the same place: the encoder's noise. */
const NOISE = 16;
/** A row that differs by more than this, over its samples, is another row and counts no further. */
const OTHER_ROW = 2_400;
/** A row differs this much from the one above it where a line, a letter or a box begins or ends. */
const EDGE = 128;
/** A row is not what it was by this much on average, or there is nothing on the page to tell by. */
const LEAST_CONTRAST = 24;
/**
 * Of the difference between unlike places, the most there may be at the right one: this where hardly any
 * row is on both pictures, as a few may be alike by chance, and so much more where all are.
 */
const SAME_ROWS = 0.3;
const SAME_PAGE = 0.25;
/** How much worse the few rows may find the right shift than another, and than they should. */
const ROUGH_MARGIN = 0.2;
/** Places that differ by no more than this are the same to look at: lines with the same text. */
const ALIKE = 6;
const ALIKE_SHARE = 0.2;
/** By such a share of the difference between unlike places one where the page should not be must be better. */
const UNLIKELY = 0.15;
/** Of the rows compared, those that must be on both pictures; one that is not says a little against it. */
const LEAST_OVERLAP = 0.1;
const UNSEEN = 0.05;
/**
 * The few rows say more against it: where hardly any is on both pictures, those may all be blank, and
 * such a place puts out none that may be the right one at all.
 */
const ROUGH_UNSEEN = SAME_ROWS + SAME_PAGE - ROUGH_MARGIN;

/** A picture's part that scrolls, as `rows` rows of samples: of brightness, and then of colour. */
export interface Marks {
  rows: number;
  samples: Uint8ClampedArray;
}

/** The samples of RGBA pixels, MARK_COLUMNS to a row. */
export function marksOf(pixels: ArrayLike<number>, rows: number): Marks {
  const samples = new Uint8ClampedArray(rows * ROW_SAMPLES);
  for (let row = 0, pixel = 0; row < rows; row++)
    for (let column = 0; column < MARK_COLUMNS; column++, pixel += 4) {
      const red = pixels[pixel]!;
      const blue = pixels[pixel + 2]!;
      samples[row * ROW_SAMPLES + column] = (red + 2 * pixels[pixel + 1]! + blue) >> 2;
      if (column % COLOURED === 0)
        samples[row * ROW_SAMPLES + MARK_COLUMNS + column / COLOURED] = 128 + red - blue;
    }
  return { rows, samples };
}

/** By how much two rows differ, up to OTHER_ROW. */
function difference(a: Marks, rowA: number, b: Marks, rowB: number, stride: number): number {
  const most = OTHER_ROW / stride;
  const to = (rowA + 1) * ROW_SAMPLES;
  let sum = 0;
  for (let atA = rowA * ROW_SAMPLES, atB = rowB * ROW_SAMPLES; atA < to;) {
    const off = Math.abs(a.samples[atA]! - b.samples[atB]!);
    if (off > NOISE && (sum += off - NOISE) >= most) return OTHER_ROW;
    atA += stride;
    atB += stride;
  }
  return sum * stride;
}

/** At most `count` of the list, from all over it. */
const spread = (list: readonly number[], count: number): number[] =>
  list.length <= count
    ? [...list]
    : Array.from({ length: count }, (_, at) => list[Math.floor((at * list.length) / count)]!);

/** 0, 1, -1, 2, -2 … from `middle`, as far as `most` both ways. */
function* outwards(middle: number, most: number): Generator<number> {
  for (let step = 0; step <= most + Math.abs(middle); step++) {
    if (Math.abs(middle + step) <= most) yield middle + step;
    if (step > 0 && Math.abs(middle - step) <= most) yield middle - step;
  }
}

export interface ShiftOptions {
  /** Leaves out rows that do not scroll. */
  usable(row: number): boolean;
  /** Where the page is thought to be: for places alike, the nearest to it is taken. */
  expected: number;
  /** Where it should be, unless the pictures say otherwise: a page does not go back by itself. */
  low: number;
  high: number;
}

/**
 * The rows by which `after` is further down than `before` (up is negative); null when it is another
 * page altogether, and "blank" when there is nothing on it to tell by.
 */
export function shiftBetween(
  before: Marks,
  after: Marks,
  { usable, expected, low, high }: ShiftOptions,
): number | "blank" | null {
  const { rows } = after;
  const scrolls = Uint8Array.from({ length: rows }, (_, row) => (usable(row) ? 1 : 0));
  const open: number[] = [];
  const edges: number[] = [];
  for (let row = 1; row < rows; row++) {
    if (!scrolls[row] || !scrolls[row - 1]) continue;
    open.push(row);
    if (difference(after, row, after, row - 1, 1) > EDGE) edges.push(row);
  }
  // Both sides of an edge say where it lies; between edges, any row says what is there.
  const compared = (count: { edges: number; others: number }) => [
    ...new Set([
      ...spread(edges, count.edges).flatMap((row) => [row, row - 1]),
      ...spread(open, count.others),
    ]),
  ];
  /** How rows are compared; `near`: with their neighbours too, as a page can stand between two rows. */
  interface Way {
    list: readonly number[];
    stride: number;
    near: boolean;
  }
  const rough: Way = {
    list: compared(ROUGH),
    stride: ROUGH_STRIDE,
    // Where edges are few, that alone would make another place look better.
    near: edges.length <= ROUGH.edges,
  };
  const fine: Way = { list: compared(FINE), stride: 1, near: true };
  /** The rows' mean difference at a shift, and how many are on both pictures; null once over `most`. */
  const compare = (shift: number, { list, stride, near }: Way, most = Infinity) => {
    let sum = 0;
    let seen = 0;
    for (const row of list) {
      const from = row + shift;
      if (from < 0 || from >= rows || !scrolls[from]) continue;
      seen++;
      let off = difference(after, row, before, from, stride);
      if (near && off > 0) {
        if (from > 0) off = Math.min(off, difference(after, row, before, from - 1, stride));
        if (from < rows - 1) off = Math.min(off, difference(after, row, before, from + 1, stride));
      }
      sum += off;
      if (sum > most * list.length) return null;
    }
    const share = seen / list.length;
    return share < LEAST_OVERLAP ? null : { off: sum / seen, share };
  };

  const most = rows - 1;
  const anywhere: number[] = [];
  for (let shift = -most; shift <= most; shift += 23) {
    const found = compare(shift, rough);
    if (found !== null) anywhere.push(found.off);
  }
  /** The difference between unlike places. */
  const contrast = anywhere.reduce((sum, off) => sum + off, 0) / Math.max(1, anywhere.length);
  if (contrast < LEAST_CONTRAST) return "blank";

  const margin = contrast * ROUGH_MARGIN;
  /** A place, by how much it differs, and how much of that page is on both pictures. */
  const place = (shift: number, way: Way, most: number) => {
    const found = compare(shift, way, most);
    if (found === null) return null;
    // A video has no odd sizes, and a row in the middle of the picture is left out for that: half of the rows
    // may be one off, which only the closer look allows for.
    const limit = contrast * (SAME_ROWS + SAME_PAGE * found.share) + (way === rough ? margin : 0);
    if (found.off > limit) return null;
    return { shift, ...found, unseen: contrast * UNSEEN * (1 - found.share) };
  };
  type Place = NonNullable<ReturnType<typeof place>>;
  const middle = Math.min(most, Math.max(-most, Math.round(expected)));
  const isLikely = (shift: number) => shift >= low && shift <= high;
  const alike = (off: number) => off * (1 + ALIKE_SHARE) + ALIKE;
  /** Of these shifts, those at which the pictures are most alike, and how much they differ there. */
  const search = (shifts: Iterable<number>) => {
    let least = contrast;
    const likely: Place[] = [];
    for (const shift of shifts) {
      const found = place(shift, rough, least + margin);
      if (found === null) continue;
      least = Math.min(least, found.off + contrast * ROUGH_UNSEEN * (1 - found.share));
      likely.push(found);
    }
    likely.sort((a, b) => a.off - b.off);
    let best: { off: number; score: number } = { off: contrast, score: contrast };
    const places: Place[] = [];
    for (const { shift, off } of likely) {
      if (off > least + margin) continue;
      const unlikely = isLikely(shift) ? 0 : contrast * UNLIKELY;
      const found = place(shift, fine, Math.max(alike(best.off), best.score) - unlikely);
      if (found === null) continue;
      found.off += unlikely;
      places.push(found);
      const score = found.off + found.unseen;
      if (score < best.score) best = { off: found.off, score };
    }
    const most = Math.max(alike(best.off), best.score);
    return { alikes: places.filter(({ off }) => off <= alike(best.off)), most };
  };
  // Where the page should be is looked at first: mostly it is there, and what is against any other place
  // makes that worse than this then, however alike it is. Looking everywhere takes several times as long.
  const near = search([...outwards(middle, most)].filter(isLikely));
  const { alikes } = near.most < contrast * UNLIKELY ? near : search(outwards(middle, most));
  if (alikes.length === 0) return null;
  const { shift } = alikes.reduce((a, b) =>
    Math.abs(b.shift - expected) < Math.abs(a.shift - expected) ? b : a,
  );
  // To the row: its neighbours are about as much like it.
  const exact = [0, -1, 1, -2, 2].map((by) => ({
    by,
    off: compare(shift + by, { ...fine, near: false })?.off ?? Infinity,
  }));
  return shift + exact.reduce((a, b) => (b.off < a.off ? b : a)).by;
}

/** A part of a picture: rows, and columns of its samples. */
export interface Part {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

/** Of a part's rows, more than this must differ: the edge of a box is never quite where it is said. */
const PART_ROWS = 0.1;
const PART_DIFFERS = 4;
const LEAST_PART_ROWS = 4;

/**
 * Whether a part of `after` came there with the shift, as the page's text does (true), or is something
 * else, which lies over it (false); null when it looks the same either way, or nothing says so.
 * `free`: that something did not lie there before. If it did, only text from beside it can tell, as a
 * header that slides in goes the way of the text itself.
 */
export function cameAlong(
  before: Marks,
  after: Marks,
  shift: number,
  part: Part,
  free: boolean,
): boolean | null {
  const most = (part.right - part.left) * PART_DIFFERS;
  const differs = (row: number, from: number) => {
    let sum = 0;
    for (let column = part.left; column < part.right; column++) {
      const off = Math.abs(
        after.samples[row * ROW_SAMPLES + column]! - before.samples[from * ROW_SAMPLES + column]!,
      );
      if (off > NOISE && (sum += off) > most) return true;
    }
    return false;
  };
  let seen = 0;
  let other = 0;
  let changed = 0;
  for (let row = part.top; row < part.bottom; row++) {
    const from = row + shift;
    if (from < 0 || from >= before.rows) continue;
    if (!free && from >= part.top && from < part.bottom) continue;
    seen++;
    if (differs(row, from)) other++;
    if (differs(row, row)) changed++;
  }
  if (seen < LEAST_PART_ROWS) return null;
  if (other > seen * PART_ROWS) return false;
  return changed > seen * PART_ROWS ? true : null;
}

/** A picture that moves is less sharp than one that stands still: a row that differs by less is the same. */
const CHANGED_ROW = 0.75 * OTHER_ROW;
/** So few rows may differ where nothing has changed: a cursor blinks, and a word or two are written. */
const CHANGED_ROWS = 0.05;
/** Whether the second picture shows what the first one did, so many rows further up, and nothing else. */
export function isUnchanged(
  before: Marks,
  after: Marks,
  shift: number,
  usable: (row: number) => boolean,
): boolean {
  let [rows, changed] = [0, 0];
  for (let row = 0; row < after.rows; row++) {
    const from = row + shift;
    if (!usable(row) || from < 0 || from >= before.rows || !usable(from)) continue;
    rows++;
    // The page may stand between two rows.
    const near = [from, from - 1, from + 1].filter((one) => one >= 0 && one < before.rows);
    if (near.every((one) => difference(before, one, after, row, 1) > CHANGED_ROW)) changed++;
  }
  return rows > 0 && changed <= rows * CHANGED_ROWS;
}

/** The colour most of a picture is, which stands for what is not known of it yet. */
export function paperColour(pixels: ArrayLike<number>): string {
  const counts = new Map<number, number>();
  let most = 0;
  let paper = 0;
  for (let at = 0; at < pixels.length; at += 4) {
    const colour = (pixels[at]! << 16) | (pixels[at + 1]! << 8) | pixels[at + 2]!;
    // Shades next to each other count as one: the encoder does not keep them apart.
    const key = colour & 0xf8f8f8;
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    if (count > most) {
      most = count;
      paper = colour;
    }
  }
  return `rgb(${paper >> 16} ${(paper >> 8) & 255} ${paper & 255})`;
}
