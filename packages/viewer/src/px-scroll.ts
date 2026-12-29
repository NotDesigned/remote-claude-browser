/**
 * Scrolls the last picture with the hand, before the page has answered.
 *
 * A wheel or a finger moves what scrolls of the picture (`px-areas`) at once, in this frame of the
 * screen, while its message is still on the way. What comes into view that way and is not on the
 * picture is left open, for page mode's copy of the page under it (px-under.ts); where that cannot
 * say what is there, it is blank paper, never a guess. Each picture that comes back says by itself how
 * far it has scrolled from the one before (px-shift.ts), and is drawn where it belongs: exactly under
 * what was moved ahead of it. Once the page has taken every wheel, both show the same place, and the
 * picture is drawn plainly again.
 *
 * Headers and composers over the area stay where they are, and nothing that lay under one is taken
 * for text. Some are there only while it scrolls, such as a button to the end or a header on the way
 * up, so the page is asked again and again meanwhile. A picture shows such a thing before the page has
 * said so, and moved with the text it would be seen where it is not. So only a picture that came before
 * the page was asked is moved, once it has answered (`asked`, `answered`): all that stays over that one
 * is known then. Until then the one before it is, a little further.
 *
 * What the page names may not be on a picture yet, or not any more: where moved text goes, each picture
 * says whether it is on that one.
 *
 * A page that does not scroll as it was told (it takes wheels itself, its end came sooner) brings the
 * picture back to where the page is, and is not run ahead of again for a while.
 *
 * All positions are the page's CSS pixels from where the scroll began, down being positive.
 */
import type { ScrollArea } from "@mirror/protocol";
import {
  MARK_COLUMNS,
  cameAlong,
  isUnchanged,
  marksOf,
  paperColour,
  shiftBetween,
  type Marks,
  type Part,
} from "./px-shift";
import type { Rect, Under } from "./px-under";

/** No word from the page this long after a wheel: the link, or the page, is gone. */
const LOST_MS = 5_000;
/** A page that took wheels this far and shows no scroll does not scroll by them. */
const REFUSED_PX = 30;
/** So many times in a row: once, it may only have been slow. */
const DISTRUST_TIMES = 2;
const DISTRUST_MS = 30_000;
/** What takes the wheels itself, such as a map, reaches this far around where it did, and in between. */
const DISTRUST_PX = 100;
/** The page rounds each step for itself: a place found is off from what it was told by up to this. */
const AMISS_PX = 24;
/** So much of the copy at the other end of the picture is hardly seen. */
const TURN_PX = 4;
/** Two pictures with less of their text in common than this do not say how far they are apart. */
const LEAST_COMMON = 0.15;
/** The browser's own bar shades the first rows of a picture, as what lies over it does those beside. */
const EDGE_ROWS = 3;
/** The way back from where the page did not go. */
const RETURN_MS = 120;
/** How many canvases are kept to draw into again: a phone allows a page only so much of them. */
const SPARE = 1;
/** Until a wheel has been timed, how long one takes to its picture. */
const FIRST_DELAY_MS = 200;
const MOST_DELAY_MS = 600;

interface Size {
  width: number;
  height: number;
}

const contains = (box: Rect, x: number, y: number) =>
  x >= box.x && x < box.x + box.w && y >= box.y && y < box.y + box.h;

const intersection = (a: Rect, b: Rect): Rect | null => {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const w = Math.min(a.x + a.w, b.x + b.w) - x;
  const h = Math.min(a.y + a.h, b.y + b.h) - y;
  return w > 0 && h > 0 ? { x, y, w, h } : null;
};

const around = (a: Rect, b: Rect): Rect => {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
};

const sameBox = (a: Rect, b: Rect) => a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;

/** What is left of `box` without `holes`, as boxes that do not overlap. */
export function without(box: Rect, holes: readonly Rect[]): Rect[] {
  let left = [box];
  for (const hole of holes)
    left = left.flatMap((part) => {
      const cut = intersection(part, hole);
      if (cut === null) return [part];
      const bottom = part.y + part.h;
      const right = part.x + part.w;
      return [
        { x: part.x, y: part.y, w: part.w, h: cut.y - part.y },
        { x: part.x, y: cut.y + cut.h, w: part.w, h: bottom - cut.y - cut.h },
        { x: part.x, y: cut.y, w: cut.x - part.x, h: cut.h },
        { x: cut.x + cut.w, y: cut.y, w: right - cut.x - cut.w, h: cut.h },
      ].filter(({ w, h }) => w > 0 && h > 0);
    });
  return left;
}

/** The area a wheel at the point scrolls that way, or null when it is not known to scroll any. */
export function areaAt(
  areas: readonly ScrollArea[],
  x: number,
  y: number,
  dy: number,
): ScrollArea | null {
  for (const area of areas) {
    if (!contains(area, x, y)) continue;
    if (area.blind) return null;
    if (area.still.some((box) => !box.inside && !box.gone && contains(box, x, y))) continue;
    if (dy < 0 ? area.top > 0 : area.top < area.max) return area;
  }
  return null;
}

export interface PictureScrollOptions {
  canvas: HTMLCanvasElement;
  /** What it would show without holes (px-holes.ts), while no scroll is on. */
  whole?(): HTMLCanvasElement;
  /** It has been drawn on. */
  drawn?(): void;
  /** The page's size in CSS pixels. */
  size(): Size;
  /** Whether what the hand does reaches the page. */
  enabled(): boolean;
  /** Page mode's copy of what scrolls here, if it has it. */
  under?(x: number, y: number, area: ScrollArea): Under | null;
  /** The picture goes ahead of the page now, or no longer does. */
  ahead?(on: boolean): void;
  /** The picture stands still again: it is shown plainly, as one that has just come. */
  rest(picture: HTMLCanvasElement): void;
  now?(): number;
  /** Calls back before the next frame of the screen. */
  nextFrame?(callback: () => void): void;
  createCanvas?(): HTMLCanvasElement;
}

export interface PictureScroll {
  areas(areas: ScrollArea[]): void;
  /** The page is being asked what of it scrolls, and has said so (`areas` first, if it is something new). */
  asked(): void;
  answered(): void;
  /** The number for the next wheel's message. */
  number(): number;
  /** Whether what lies here is known to scroll, or is another document, which may. */
  scrollable(x: number, y: number): boolean;
  /**
   * A hand's scroll, whose picture and messages go apart: `begin` says whether what is at this point
   * of the page is known to scroll that way, `move` moves the picture by so much
   * (less at the end of the page: it gives what it did). `toTell` is what the page must be told to
   * be this far ahead of the picture, within its ends, and `told` that it was.
   */
  begin(x: number, y: number, dy: number): boolean;
  move(dy: number): number;
  toTell(ahead: number): number;
  told(dy: number, n: number): void;
  /** How long after a wheel its picture comes. */
  delay(): number;
  /** The page has taken the wheels up to this one; `shown`: and the pictures say what came of it. */
  taken(n: number, shown: boolean): void;
  /** Whether a scroll is on. */
  on(): boolean;
  /**
   * Finds the place of page mode's copy while nobody scrolls and no picture comes: that takes a phone two
   * frames, at a time when a hand has just begun.
   */
  prepare(): void;
  /** A picture came. False when no scroll is on: it is to be shown plainly. */
  picture(source: CanvasImageSource, width: number, height: number): boolean;
  dispose(): void;
}

interface Still extends Rect {
  /** Whether it lies over the newest picture; if not, the page's text is there. */
  over: boolean;
}

/** A picture, how many have come with it, and the place of the page it shows. */
interface Shown {
  picture: HTMLCanvasElement;
  nth: number;
  at: number;
}

interface Scroll extends Shown {
  area: ScrollArea;
  /** What may lie still over the area. */
  still: Still[];
  /** What of the area scrolls in the newest picture, in CSS pixels: all but what lies over that one. */
  open: Rect[];
  /** The newest picture that the page has answered about, whose text is moved: what of it is text. */
  text: Shown & { open: Rect[] };
  /** Where the hand is. */
  wanted: number;
  /** Where the page ends, up and down. */
  low: number;
  high: number;
  /** Where the messages sent (`last` the newest), and those the page has taken, ask it to be. */
  told: number;
  taken: number;
  /** The number of the last wheel it has taken. */
  takenUpTo: number;
  /** The wheels whose pictures have not all come, and where each asked it to be. */
  waiting: { n: number; to: number }[];
  /** Whether a picture has scrolled at all since the scroll began. */
  followed: boolean;
  /** When each place was asked for, to time its picture. */
  timed: { to: number; at: number }[];
  marks: Marks;
  /** The picture before the newest, and how many rows lie between them; null when that is not known. */
  before: { marks: Marks; shift: number } | null;
  /** Page mode's copy here; not asked for before the hand has been followed once. */
  under?: Under | null;
  /** The end of the picture whose text is moved that has said where the copy is to be: its lower one, or not. */
  looked: boolean | null;
  /** Where this picture and those after it are is a guess: they have nothing in common with the one before. */
  guessed: number | null;
  /** The picture has been drawn where the hand is. */
  moved: boolean;
  paper: string;
  toldAt: number;
  last: number;
  /** The way back to the page's own place: from where, since when. */
  returning: { from: number; since: number } | null;
}

export function createPictureScroll(options: PictureScrollOptions): PictureScroll {
  const { canvas, size, rest, whole = () => canvas } = options;
  const now = options.now ?? (() => performance.now());
  const nextFrame = options.nextFrame ?? ((callback) => void requestAnimationFrame(callback));
  const createCanvas = options.createCanvas ?? (() => canvas.ownerDocument.createElement("canvas"));
  let areas: ScrollArea[] = [];
  let scroll: Scroll | null = null;
  /** How many pictures have come. */
  let pictures = 0;
  /** The newest picture when the page was asked, until it answers. */
  let asked: Shown | null = null;
  /** While no scroll is on, the newest picture that the page has answered about. */
  let answered: Shown | null = null;
  let count = 0;
  let delay = FIRST_DELAY_MS;
  let scheduled = false;
  /** Where the page did not scroll as told, how often in a row, and until when that counts. */
  let distrust: { box: Rect; times: number; until: number } | null = null;
  let start = { x: 0, y: 0 };
  let sampler: HTMLCanvasElement | null = null;
  const spare: HTMLCanvasElement[] = [];
  /** The copy whose place was found on the newest picture. */
  let prepared: {
    area: ScrollArea;
    picture: HTMLCanvasElement;
    marks: Marks;
    under: Under;
    /** It has found its place. */
    isPlaced: boolean;
  } | null = null;

  const copy = (
    source: CanvasImageSource,
    width: number,
    height: number,
    smooth = true,
  ): HTMLCanvasElement => {
    const target = spare.pop() ?? createCanvas();
    if (target.width !== width) target.width = width;
    if (target.height !== height) target.height = height;
    const context = target.getContext("2d");
    if (context === null) return target;
    context.imageSmoothingEnabled = smooth;
    context.drawImage(source, 0, 0, width, height);
    context.imageSmoothingEnabled = true;
    return target;
  };

  /** The area of a picture, a few samples to each of `rows` rows. */
  const sample = (picture: HTMLCanvasElement, area: ScrollArea, rows: number) => {
    const { width, height } = picture;
    const page = size();
    const scaleX = width / page.width;
    const scaleY = height / page.height;
    sampler ??= createCanvas();
    if (sampler.width !== MARK_COLUMNS) sampler.width = MARK_COLUMNS;
    if (sampler.height !== rows) sampler.height = rows;
    const context = sampler.getContext("2d", { willReadFrequently: true })!;
    context.drawImage(
      picture,
      Math.round(area.x * scaleX),
      Math.round(area.y * scaleY),
      Math.round(area.w * scaleX),
      Math.round(area.h * scaleY),
      0,
      0,
      MARK_COLUMNS,
      rows,
    );
    return context.getImageData(0, 0, MARK_COLUMNS, rows).data;
  };
  const rowsOf = (height: number, area: ScrollArea) =>
    Math.max(1, Math.round((area.h * height) / size().height));

  /**
   * The samples of a picture to compare with those of a newer one. A video has no odd sizes: the encoder leaves
   * the middle row and column of the page's picture out for that, and beyond them all is one off (px-video.ts).
   * One of the page at rest has them, and is made like the other.
   */
  const marksLike = (
    picture: HTMLCanvasElement,
    { width, height }: { width: number; height: number },
    area: ScrollArea,
    rows: number,
  ): Marks => {
    const off = [picture.width - width, picture.height - height].map(Math.abs);
    if (Math.max(...off) !== 1) return marksOf(sample(picture, area, rows), rows);
    const like = copy(picture, width, height, false);
    const marks = marksOf(sample(like, area, rows), rows);
    spare.push(like);
    return marks;
  };

  /** Rows of the area that nothing lies still over, for the most part. */
  const freeRows = (
    { area, still }: { area: ScrollArea; still: readonly Rect[] },
    rows: number,
  ) => {
    const wide = still.filter((box) => (intersection(box, area)?.w ?? 0) > area.w * 0.3);
    const scale = rows / area.h;
    return (row: number) => {
      const y = area.y + (row + 0.5) / scale;
      if (row < EDGE_ROWS || row >= rows - EDGE_ROWS) return false;
      return !wide.some((box) => y > box.y - 1 && y < box.y + box.h + 1);
    };
  };

  /** A box over the area, as the part of its samples that lies wholly in it. */
  const partOf = (box: Rect, area: ScrollArea, rows: number): Part | null => {
    const inside = intersection(box, area);
    if (inside === null) return null;
    const [across, down] = [MARK_COLUMNS / area.w, rows / area.h];
    const part = {
      top: Math.ceil((inside.y - area.y) * down),
      bottom: Math.floor((inside.y - area.y + inside.h) * down),
      left: Math.ceil((inside.x - area.x) * across),
      right: Math.floor((inside.x - area.x + inside.w) * across),
    };
    return part.bottom > part.top && part.right > part.left ? part : null;
  };
  /** Looks which of what may lie over the area does on the newest picture. */
  const lookOver = (current: Scroll) => {
    const { area, marks, before, still } = current;
    for (const box of still) {
      const part = before !== null && before.shift !== 0 && partOf(box, area, marks.rows);
      const free = box.over === false;
      const along = part ? cameAlong(before!.marks, marks, before!.shift, part, free) : null;
      if (along !== null) box.over = !along;
    }
    current.open = without(
      area,
      still.filter(({ over }) => over),
    );
  };

  /** What of the area is text on the pictures that the page was asked about. */
  const textIn = (area: ScrollArea): Rect[] => {
    const now =
      areas.find((one) => !one.blind && sameBox(one, area)) ??
      areas.find((one) => !one.blind && contains(one, start.x, start.y));
    const box = now && intersection(now, area);
    return box ? without(box, now.still) : [];
  };
  /** A canvas that nothing refers to any more is drawn into again. */
  const discard = (...old: ({ picture: HTMLCanvasElement } | null | undefined)[]) => {
    const used = [scroll, scroll?.text, asked, answered, prepared].map((one) => one?.picture);
    for (const one of new Set(old.map((one) => one?.picture)))
      if (one && !used.includes(one) && !spare.includes(one)) spare.push(one);
    for (const one of spare.splice(SPARE)) one.width = one.height = 0;
  };
  /** How much further down a page is on the second picture, if both show the same one and hardly apart. */
  const shiftIn = (before: Marks, after: Marks, area: ScrollArea): number | null => {
    const scale = after.rows / area.h;
    const shift = shiftBetween(before, after, {
      usable: freeRows({ area, still: area.still }, after.rows),
      expected: 0,
      low: -AMISS_PX * scale,
      high: AMISS_PX * scale,
    });
    return typeof shift === "number" ? shift / scale : shift === "blank" ? 0 : null;
  };
  /** How far down one picture is from the newest, if both show the same page. */
  const placeOf = (
    one: Shown,
    area: ScrollArea,
    newest: HTMLCanvasElement,
    marks: Marks,
  ): number | null => {
    if (one.nth === pictures) return 0;
    const before = marksLike(one.picture, newest, area, marks.rows);
    const down = shiftIn(before, marks, area);
    return down === null ? null : -down;
  };

  const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

  const draw = (current: Scroll) => {
    const context = canvas.getContext("2d");
    if (context === null) return;
    const { picture, text } = current;
    if (canvas.width !== picture.width) canvas.width = picture.width;
    if (canvas.height !== picture.height) canvas.height = picture.height;
    context.drawImage(picture, 0, 0);
    let shown = current.wanted;
    if (current.returning !== null) {
      const { from, since } = current.returning;
      const share = clamp((now() - since) / RETURN_MS, 0, 1);
      shown = from + (current.at - from) * share;
    }
    const page = size();
    const scaleX = canvas.width / page.width;
    const scaleY = canvas.height / page.height;
    // The page rounds to its own pixels: less than one is the same place.
    if (Math.abs(current.at - shown) * scaleY < 0.75) return;
    // Boxes in the canvas's own pixels, so that a moved line of text is as sharp as it was.
    const pixels = ({ x, y, w, h }: Rect): Rect => {
      const left = Math.round(x * scaleX);
      const top = Math.round(y * scaleY);
      return {
        x: left,
        y: top,
        w: Math.round((x + w) * scaleX) - left,
        h: Math.round((y + h) * scaleY) - top,
      };
    };
    // Looking takes a frame or two at first, and the hand is to be followed at once.
    const down = shown > text.at;
    // A hand that comes to rest turns with each picture, by next to nothing.
    const turns = current.looked !== down && Math.abs(shown - text.at) > TURN_PX;
    if ((current.looked === null || turns) && current.moved) {
      if (current.under === undefined)
        current.under = options.under?.(start.x, start.y, current.area) ?? null;
      if (text.open.length > 0 && text.nth >= (current.guessed ?? 0)) {
        const amiss = current.under?.look(text.picture, text.at, down, text.open) ?? null;
        if (amiss !== null && current.guessed !== null) {
          for (const one of new Set([current, text, asked]))
            if (one !== null && one.nth >= current.guessed) one.at += amiss;
          current.guessed = null;
        }
      }
      current.looked = down;
    }
    current.moved = true;
    const open = current.open.map(pixels);
    const taken = current.under?.show(shown) ?? null;
    const lies = taken !== null;
    context.fillStyle = current.paper;
    for (const { x, y, w, h } of open)
      if (lies) context.clearRect(x, y, w, h);
      else context.fillRect(x, y, w, h);
    const offset = Math.round((text.at - shown) * scaleY);
    // The copy has those rows without the shade, and the line whole that the picture ends within.
    const edge = lies ? Math.round(EDGE_ROWS * scaleY) : 0;
    const end = Math.max(edge, Math.round((taken ?? 0) * scaleY));
    const above = down ? edge : end;
    // The newest picture may have more pixels: one of a still page has.
    const [across, along] = [
      text.picture.width / canvas.width,
      text.picture.height / canvas.height,
    ];
    // Where a picture is that has nothing in common with the one before was only guessed: beside the copy,
    // which is where the hand is, it would be text of another place.
    const isGuess = lies && current.guessed !== null && text.nth >= current.guessed;
    for (const from of isGuess ? [] : text.open.map(pixels))
      for (const to of open) {
        // Only text, and what of it lands where the area is open now.
        const left = { ...from, y: from.y + offset + above, h: from.h - edge - end };
        const part = intersection(left, to);
        if (part === null) continue;
        const { x, y, w, h } = part;
        const source = [x * across, (y - offset) * along, w * across, h * along] as const;
        context.drawImage(text.picture, ...source, x, y, w, h);
      }
  };

  const redraw = (current: Scroll) => {
    draw(current);
    options.drawn?.();
  };

  /**
   * The copy whose place is known, if what scrolls here still shows the same, or is hardly further. Where something
   * of it has changed since, what is beyond that may be elsewhere on the page.
   */
  const takePrepared = (
    area: ScrollArea,
    newest: HTMLCanvasElement,
    marks: Marks,
  ): Under | null => {
    const found = prepared;
    prepared = null;
    if (found === null || !sameBox(found.area, area) || !found.under.stands()) return null;
    // One of a page at rest may have other pixels than those of a scroll.
    const { rows: height } = marks;
    // The page's own height may be another one, by a few pixels, and the picture's not.
    const isSame =
      found.picture.width === newest.width &&
      found.picture.height === newest.height &&
      found.marks.rows === height;
    const before = isSame ? found.marks : marksLike(found.picture, newest, area, height);
    discard(found);
    const down = shiftIn(before, marks, area);
    if (down === null) return null;
    const rows = Math.round((down * height) / area.h);
    const usable = freeRows({ area, still: area.still }, height);
    if (!isUnchanged(before, marks, rows, usable)) return null;
    found.under.rebase(down);
    return found.under;
  };
  const prepare = () => {
    if (scroll !== null || !options.enabled()) return;
    // What of the picture is the page's own is known once the page has answered about it.
    if (answered === null || answered.nth !== pictures) return;
    const scrolls = areas.filter(({ blind, max }) => !blind && max > 0);
    const area = scrolls.sort((a, b) => b.w * b.h - a.w * a.h)[0];
    if (area === undefined) return;
    const open = textIn(area);
    if (open.length === 0) return;
    const { picture } = answered;
    const rows = rowsOf(picture.height, area);
    const marks = marksOf(sample(picture, area, rows), rows);
    const under =
      takePrepared(area, picture, marks) ??
      options.under?.(area.x + area.w / 2, area.y + area.h / 2, area);
    if (!under) return;
    // One mostly goes back in a page that is not at its start.
    const isPlaced = under.look(picture, 0, area.top <= 0, open) !== null;
    prepared = { area, picture, marks, under, isPlaced };
  };

  const drop = () => {
    if (scroll === null) return;
    scroll.under?.end();
    // Another may begin before the page has said more.
    answered = scroll.text.open.length > 0 ? scroll.text : null;
    scroll = null;
    options.ahead?.(false);
  };
  const end = () => {
    if (scroll === null) return;
    const last = scroll;
    const { area, at } = last;
    const lies = (last.under?.show(at) ?? null) !== null && last.guessed === null;
    drop();
    // The next one mostly begins there.
    if (lies) {
      last.under!.rebase(at);
      const { picture, marks } = last;
      prepared = { area, picture, marks, under: last.under!, isPlaced: true };
    }
    // Until the page says so itself. It may have since the scroll began, for the same box.
    for (const now of areas) if (sameBox(now, area)) now.top = Math.max(0, area.top + at);
    rest(last.picture);
    discard(last);
  };

  const goBack = (current: Scroll) => {
    current.returning ??= { from: current.wanted, since: now() };
  };

  /** Each frame of the screen while a scroll is on: moves the picture, and sees when it is over. */
  const tick = () => {
    scheduled = false;
    const current = scroll;
    if (current === null) return;
    const at = now();
    if (current.returning === null && at - current.toldAt > LOST_MS) goBack(current);
    redraw(current);
    if (current.returning !== null && at - current.returning.since >= RETURN_MS) return end();
    schedule();
  };
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    nextFrame(tick);
  };

  const distrusted = (x: number, y: number): number =>
    distrust !== null && now() < distrust.until && contains(distrust.box, x, y)
      ? distrust.times
      : 0;
  const refuse = () => {
    const reach = 2 * DISTRUST_PX;
    const here = { x: start.x - DISTRUST_PX, y: start.y - DISTRUST_PX, w: reach, h: reach };
    const known = distrust !== null && now() < distrust.until ? distrust : null;
    distrust = {
      box: known === null ? here : around(known.box, here),
      times: (known?.times ?? 0) + 1,
      until: now() + DISTRUST_MS,
    };
  };

  const begin = (x: number, y: number, dy: number): boolean => {
    if (scroll !== null && scroll.returning === null) {
      // One that goes on stays with what it began on, to its end and back.
      if (areaAt([{ ...scroll.area, top: 1, max: 2 }], x, y, dy) !== null) return true;
      end();
    }
    if (scroll !== null || !options.enabled()) return false;
    if (distrusted(x, y) >= DISTRUST_TIMES) return false;
    const area = areaAt(areas, x, y, dy);
    if (area === null || canvas.width === 0 || canvas.height === 0) return false;
    const still = area.still.map((box) => ({ ...box, over: !box.gone }));
    const open = without(
      area,
      still.filter(({ over }) => over),
    );
    if (open.length === 0) return false;
    start = { x, y };
    const { width, height } = canvas;
    const rows = rowsOf(height, area);
    const newest: Shown = {
      ...{ nth: pictures, at: 0 },
      picture: copy(whole(), width, height),
    };
    const pixels = sample(newest.picture, area, rows);
    const marks = marksOf(pixels, rows);
    const place = answered && placeOf(answered, area, newest.picture, marks);
    const text =
      answered === null || place === null
        ? { ...newest, open: [] }
        : { ...answered, at: place, open: textIn(area) };
    const next = asked && placeOf(asked, area, newest.picture, marks);
    asked = asked && next !== null ? { ...asked, at: next } : null;
    // One that did not find its place may not look all around for it again so soon. A new one may.
    const lost = prepared?.isPlaced === false ? prepared : null;
    if (lost !== null) prepared = null;
    discard(lost);
    const under = takePrepared(area, newest.picture, marks) ?? undefined;
    // Nor is it looked for on the older picture when the page is about to answer for the newest.
    const isOlder = under === undefined && asked !== null && asked.nth > text.nth;
    const before = answered;
    answered = null;
    scroll = {
      ...newest,
      area,
      still,
      open,
      text,
      wanted: 0,
      low: -area.top,
      high: area.max - area.top,
      told: 0,
      taken: 0,
      takenUpTo: 0,
      waiting: [],
      timed: [],
      marks,
      before: null,
      looked: isOlder ? dy > 0 : null,
      under,
      guessed: null,
      moved: false,
      paper: paperColour(pixels),
      toldAt: now(),
      last: 0,
      followed: false,
      returning: null,
    };
    discard(before);
    options.ahead?.(true);
    schedule();
    return true;
  };
  const move = (dy: number): number => {
    if (scroll === null) return dy;
    if (scroll.returning !== null) return 0;
    const to = clamp(scroll.wanted + dy, scroll.low, scroll.high);
    const moved = to - scroll.wanted;
    scroll.wanted = to;
    schedule();
    return moved;
  };
  const toTell = (ahead: number): number =>
    scroll === null ? 0 : clamp(scroll.wanted + ahead, scroll.low, scroll.high) - scroll.told;
  const told = (dy: number, n: number) => {
    if (scroll === null) return;
    scroll.told = clamp(scroll.told + dy, scroll.low, scroll.high);
    scroll.toldAt = now();
    scroll.last = n;
    scroll.waiting.push({ n, to: scroll.told });
    scroll.timed.push({ to: scroll.told, at: scroll.toldAt });
    schedule();
  };

  /** A picture has come that shows a place asked for: that long is the way there and back. */
  const timePicture = (current: Scroll, moved: number) => {
    const down = moved > 0;
    let shown: { at: number } | undefined;
    while (current.timed.length > 0) {
      const { to } = current.timed[0]!;
      if (down ? to > current.at + 1 : to < current.at - 1) break;
      shown = current.timed.shift();
    }
    if (shown === undefined) return;
    delay += (Math.min(MOST_DELAY_MS, now() - shown.at) - delay) * 0.3;
  };

  return {
    areas(next) {
      areas = next;
      const current = scroll;
      const now = current && next.find((area) => !area.blind && sameBox(area, current.area));
      if (!current || !now) return;
      const known = current.still;
      current.still = now.still.map((box) => ({
        ...box,
        over: known.find((one) => sameBox(one, box))?.over ?? !box.gone,
      }));
      lookOver(current);
      schedule();
    },
    asked() {
      const before = asked;
      const newest = scroll ?? answered;
      const { width, height } = canvas;
      if (newest?.nth === pictures)
        asked = { picture: newest.picture, nth: pictures, at: newest.at };
      else if (width === 0 || height === 0) asked = null;
      else
        asked = {
          ...{ nth: pictures, at: 0 },
          picture: copy(whole(), width, height),
        };
      discard(before);
    },
    answered() {
      const now = asked;
      const before = scroll?.text ?? answered;
      asked = null;
      if (now && scroll) {
        scroll.text = { ...now, open: textIn(scroll.area) };
        scroll.looked = null;
        schedule();
      } else answered = now ?? answered;
      discard(now, before);
    },
    number: () => ++count,
    scrollable: (x, y) =>
      distrusted(x, y) === 0 &&
      (areas.some((area) => area.blind !== undefined && contains(area, x, y)) ||
        areaAt(areas, x, y, 1) !== null ||
        areaAt(areas, x, y, -1) !== null),
    begin,
    move,
    toTell,
    told,
    delay: () => delay,
    on: () => scroll !== null,
    prepare,
    taken(n, shown) {
      const current = scroll;
      if (current === null || current.returning !== null) return;
      if (!shown) {
        for (const wheel of current.waiting) if (wheel.n <= n) current.taken = wheel.to;
        current.takenUpTo = n;
        return;
      }
      let asked = 0;
      while (current.waiting.length > 0 && current.waiting[0]!.n <= n)
        asked = current.waiting.shift()!.to;
      const refused = !current.followed && Math.abs(asked) > REFUSED_PX;
      if (refused) refuse();
      // The last wheel is not the hand's last while the page has been told to go further than it.
      const more = n < current.last || Math.abs(current.told - current.wanted) >= 1;
      if (!refused && more) return;
      if (Math.abs(current.wanted - current.at) < 1) end();
      else goBack(current);
    },
    picture(source, width, height) {
      const current = scroll;
      pictures++;
      if (current === null) return false;
      const page = size();
      if (Math.abs(width / height - page.width / page.height) > 0.01) {
        // The page has another shape now: this picture is of another layout.
        drop();
        discard(current);
        return false;
      }
      const scale = height / page.height;
      const { area } = current;
      const rows = rowsOf(height, area);
      // The copy first: a video frame has its colours converted each time it is drawn.
      const next = copy(source, width, height);
      const marks = marksOf(sample(next, area, rows), rows);
      const { picture } = current;
      const isSame =
        picture.width === width && picture.height === height && current.marks.rows === rows;
      const before = isSame ? current.marks : marksLike(picture, next, area, rows);
      // The page is where it was, or on its way to where the wheels it has not taken yet ask it to be.
      const ahead = current.waiting.filter(({ n }) => n > current.takenUpTo).map(({ to }) => to);
      const ways = [current.at, ...(ahead.length > 0 ? ahead : [current.taken])].map(
        (to) => to - current.at,
      );
      const [low, high] = [Math.min(...ways), Math.max(...ways)];
      const expected = clamp(current.taken - current.at, low, high);
      const shift = shiftBetween(before, marks, {
        usable: freeRows(current, rows),
        expected: expected * scale,
        low: (low - AMISS_PX) * scale,
        high: (high + AMISS_PX) * scale,
      });
      const moved = typeof shift === "number" ? shift / scale : expected;
      const last = { ...current };
      current.picture = next;
      current.nth = pictures;
      current.marks = marks;
      current.before = typeof shift === "number" ? { marks: before, shift } : null;
      current.at += moved;
      const seen = Math.max(0, ...current.open.map(({ h }) => h));
      const isFar = seen - Math.abs(expected) < seen * LEAST_COMMON;
      if (shift === null && (isFar || current.guessed !== null)) {
        // Nor could there be any text of the picture before on it, wherever it is.
        current.under?.far();
        current.guessed = pictures;
      } else if (shift === null) {
        // No text of the page before.
        current.under?.lost();
        current.text = { picture: next, nth: pictures, at: current.at, open: [] };
        asked = null;
      }
      discard(last, last.text);
      lookOver(current);
      if (Math.abs(moved) > 0.5) {
        if (shift !== null) {
          current.followed = true;
          if (distrusted(start.x, start.y) > 0) distrust = null;
        }
        timePicture(current, moved);
      }
      // The page goes on where it was thought to end: more of it has come.
      if (current.at > current.high || current.at < current.low) {
        if (current.wanted === current.high && current.at > current.high)
          current.wanted = current.at;
        if (current.wanted === current.low && current.at < current.low) current.wanted = current.at;
        current.high = Math.max(current.high, current.at);
        current.low = Math.min(current.low, current.at);
      }
      redraw(current);
      schedule();
      return true;
    },
    // The picture is whole again, as it may be shown once more (KEPT_PICTURES).
    dispose: end,
  };
}
