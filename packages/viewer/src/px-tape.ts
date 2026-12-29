/**
 * What the pictures of a page have shown of its text, one screen under the other, for a hand that goes
 * back over it: there at once then, as the page's own browser drew it, whether the copy under the picture
 * can be placed (px-under.ts) or not.
 *
 * It is one canvas of a few screens, that goes on at its top where its bottom is reached. Each picture is
 * written over what was there before, so the newest of every place is kept. What lies further away than
 * the canvas is high is given up, and so is what lies beyond a place where a picture shows something else.
 *
 * Positions are the page's CSS pixels, down being positive, from where the scroll under way began.
 */
import { MARK_COLUMNS, marksOf, shiftBetween } from "./px-shift";
import type { Rect } from "./px-under";

/** So many times the page's height, and no more than this: a phone allows a page only so much. */
const SCREENS = 4;
const MOST_PIXELS = 10_000_000;
/** What lies beside the text, and the browser's own bar, shade so many pixels of it. */
const SHADED_PX = 3;
/** A page may have moved by so much at rest without one looking for it all over. */
const AMISS_PX = 24;
/** Less than that in common with a picture says nothing. */
const LEAST_COMMON_PX = 60;
/** Text that a picture has further off than this is not where it was. */
const SAME_PX = 1.5;

interface Size {
  width: number;
  height: number;
}
/** Rows of the page from the first to after the last, in the canvas's pixels. */
type Rows = readonly [number, number];

export interface Tape {
  /**
   * A scroll begins, with this picture, which is at 0. Gives up what was kept where that does not go on in
   * the box of it.
   */
  begin(picture: HTMLCanvasElement, page: Size, box: Rect): void;
  /** Keeps what a picture that is at `at` shows in a box, which is text alone. */
  add(picture: HTMLCanvasElement, page: Size, at: number, box: Rect): void;
  /**
   * Draws what it has of the page at `shown` in these boxes of the target, in its own pixels. `cut`: so much
   * of its ends is left out, as a line may be cut there.
   */
  draw(
    target: HTMLCanvasElement,
    page: Size,
    shown: number,
    boxes: readonly Rect[],
    cut: number,
  ): void;
  /** What is at `at` is at 0 from now on, as the scroll ends there and the next one begins. */
  rebase(at: number): void;
  /** Gives up all of it. */
  clear(): void;
}

/** Both and what is between them, where they meet; else the second alone. */
const joined = (a: Rows | null, b: Rows): Rows =>
  a === null || b[0] > a[1] || b[1] < a[0] ? b : [Math.min(a[0], b[0]), Math.max(a[1], b[1])];

export function createTape(createCanvas: () => HTMLCanvasElement): Tape {
  let canvas: HTMLCanvasElement | null = null;
  let sampler: HTMLCanvasElement | null = null;
  /** Its rows for each pixel of the page. */
  let scale = 1;
  /** What of the page's width it has. */
  let column = { x: 0, w: 0 };
  /** Where the scroll began, as the tape counts. */
  let origin = 0;
  let kept: Rows | null = null;
  /** What of that this scroll has seen itself, and whether what lies on either side of it is so still. */
  let seen: Rows | null = null;
  let checked = [false, false];

  const clear = () => {
    if (canvas !== null) canvas.width = canvas.height = 0;
    canvas = kept = seen = null;
    origin = 0;
  };
  /** The rows of a box of a picture at `at`, given in the picture's pixels, `per` of them to one of the page. */
  const rowsAt = (at: number, y: number, h: number, per: number): Rows => {
    const from = Math.round((origin + at) * scale);
    return [from + Math.round((y * scale) / per), from + Math.round(((y + h) * scale) / per)];
  };
  /** Rows as they lie on the canvas: in one piece, or in two. */
  function* pieces([from, to]: Rows) {
    const { height } = canvas!;
    for (let row = from; row < to;) {
      const y = ((row % height) + height) % height;
      const count = Math.min(to - row, height - y);
      yield { row, y, count };
      row += count;
    }
  }
  const pixelsOf = ({ x, y, w, h }: Rect, picture: HTMLCanvasElement, page: Size): Rect => {
    const [across, down] = [picture.width / page.width, picture.height / page.height];
    const [left, top] = [Math.round(x * across), Math.round(y * down)];
    return {
      x: left,
      y: top,
      w: Math.round((x + w) * across) - left,
      h: Math.round((y + h) * down) - top,
    };
  };

  /**
   * How much further down than on the tape the text of a picture is, as those rows say; null when it is not
   * on it.
   */
  const offBy = (
    picture: HTMLCanvasElement,
    page: Size,
    at: number,
    box: Rect,
    within: Rows,
  ): number | "blank" | null => {
    const { x, y, w, h } = pixelsOf(box, picture, page);
    const all = rowsAt(at, y, h, picture.height / page.height);
    const rows = all[1] - all[0];
    const has: Rows = [Math.max(all[0], within[0]), Math.min(all[1], within[1])];
    if (has[1] - has[0] < LEAST_COMMON_PX * scale) return "blank";
    sampler ??= createCanvas();
    if (sampler.width !== MARK_COLUMNS) sampler.width = MARK_COLUMNS;
    if (sampler.height !== rows) sampler.height = rows;
    const context = sampler.getContext("2d", { willReadFrequently: true })!;
    const marks = () => marksOf(context.getImageData(0, 0, MARK_COLUMNS, rows).data, rows);
    for (const { row, y: from, count } of pieces(has)) {
      const source = [0, from, canvas!.width, count] as const;
      context.drawImage(canvas!, ...source, 0, row - all[0], MARK_COLUMNS, count);
    }
    const before = marks();
    context.drawImage(picture, x, y, w, h, 0, 0, MARK_COLUMNS, rows);
    const shift = shiftBetween(before, marks(), {
      usable: (row) => row > has[0] - all[0] && row < has[1] - all[0] - 1,
      expected: 0,
      low: -AMISS_PX * scale,
      high: AMISS_PX * scale,
    });
    return typeof shift === "number" ? shift / scale : shift;
  };

  return {
    begin(picture, page, box) {
      seen = null;
      checked = [false, false];
      if (canvas === null || kept === null) return;
      const isSame = column.x === box.x && column.w === box.w;
      const off = isSame ? offBy(picture, page, 0, box, kept) : null;
      if (off === null) clear();
      else if (off !== "blank") origin += Math.round(off * scale) / scale;
    },
    add(picture, page, at, { x, y, w, h }) {
      const box = { x, y: y + SHADED_PX, w, h: h - 2 * SHADED_PX };
      if (box.h <= 0) return;
      if (canvas !== null && (column.x !== x || column.w !== w)) clear();
      const from = pixelsOf(box, picture, page);
      const per = picture.height / page.height;
      if (canvas === null) {
        scale = per;
        canvas = createCanvas();
        canvas.width = from.w;
        canvas.height = Math.min(
          Math.floor(MOST_PIXELS / from.w),
          Math.round(picture.height * SCREENS),
        );
        column = { x, w };
      }
      const rows = rowsAt(at, from.y, from.h, per);
      if (rows[1] - rows[0] > canvas.height) return clear();
      const now = joined(seen, rows);
      // It has come to what a scroll before this one has seen: the page may have changed since.
      if (kept !== null && seen !== null) {
        const old: Rows[] = [
          [Math.max(now[0], kept[0]), seen[0]],
          [seen[1], Math.min(now[1], kept[1])],
        ];
        for (const [side, part] of old.entries()) {
          if (checked[side]) continue;
          const off = offBy(picture, page, at, box, part);
          if (off === null || (off !== "blank" && Math.abs(off) > SAME_PX)) kept = seen;
          checked[side] = off !== "blank";
        }
      }
      const context = canvas.getContext("2d");
      // Only what this scroll has not seen: each picture is about the one before, a little further on.
      const isMore = seen !== null && now[1] - now[0] > rows[1] - rows[0];
      const more: Rows[] = !isMore
        ? [rows]
        : [
            [rows[0], Math.min(rows[1], seen![0])],
            [Math.max(rows[0], seen![1]), rows[1]],
          ];
      for (const { row, y: to, count } of more.flatMap((some) => [...pieces(some)])) {
        const top = from.y + ((row - rows[0]) * per) / scale;
        const source = [from.x, top, from.w, (count * per) / scale] as const;
        context?.drawImage(picture, ...source, 0, to, canvas.width, count);
      }
      seen = now;
      const [first, last] = joined(kept, rows);
      // What is furthest from this picture has been written over.
      const { height } = canvas;
      kept =
        rows[1] === last
          ? [Math.max(first, last - height), last]
          : [first, Math.min(last, first + height)];
      seen = [Math.max(seen[0], kept[0]), Math.min(seen[1], kept[1])];
    },
    draw(target, page, shown, boxes, cut) {
      const context = target.getContext("2d");
      if (context === null || canvas === null || kept === null) return;
      const per = target.height / page.height;
      const across = target.width / page.width;
      const [left, right] = [
        Math.round(column.x * across),
        Math.round((column.x + column.w) * across),
      ];
      const wide = canvas.width / (right - left);
      const less = Math.ceil(cut * scale);
      for (const box of boxes) {
        const [x, end] = [Math.max(box.x, left), Math.min(box.x + box.w, right)];
        const [top, bottom] = rowsAt(shown, box.y, box.h, per);
        const rows: Rows = [Math.max(top, kept[0] + less), Math.min(bottom, kept[1] - less)];
        if (end <= x || rows[1] <= rows[0]) continue;
        for (const { row, y, count } of pieces(rows)) {
          const source = [(x - left) * wide, y, (end - x) * wide, count] as const;
          const to = box.y + ((row - top) * per) / scale;
          context.drawImage(canvas, ...source, x, to, end - x, (count * per) / scale);
        }
      }
    },
    rebase(at) {
      origin += Math.round(at * scale) / scale;
    },
    clear,
  };
}
