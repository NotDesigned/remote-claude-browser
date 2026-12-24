/**
 * Scrolls the last picture with the hand, before the page has answered.
 *
 * A wheel or a finger moves what scrolls of the picture (`px-areas`) at once, in this frame of the
 * screen, while its message is still on the way. What comes into view that way and is on no picture
 * yet is left as blank paper, never guessed. Each picture that comes back says by itself how far it
 * has scrolled from the one before (px-shift.ts), and is drawn where it belongs: exactly under what
 * was moved ahead of it. Once the page has taken every wheel, both show the same place, and the
 * picture is drawn plainly again.
 *
 * Headers and composers over the area stay where they are, and nothing that lay under one is taken
 * for text. Some are there only while it scrolls, such as a button to the end or a header on the way
 * up, so the page is asked again meanwhile. It says where such a thing may be, a little before or
 * after its pictures show it; each picture says whether it is on that one.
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
  marksOf,
  paperColour,
  shiftBetween,
  type Marks,
  type Part,
} from "./px-shift";

/** How much of what scrolls may be ahead of its picture: some of the text always stays in sight. */
const MOST_AHEAD = 0.7;
/** No word from the page this long after a wheel: the link, or the page, is gone. */
const LOST_MS = 5_000;
/** A page that took wheels this far and shows no scroll does not scroll by them. */
const REFUSED_PX = 30;
/** So many times in a row: once, it may only have been slow. */
const DISTRUST_TIMES = 2;
const DISTRUST_MS = 30_000;
/** What takes the wheels itself, such as a map, reaches this far around where it did, and in between. */
const DISTRUST_PX = 100;
/** Pictures of earlier places, for a hand that turns back: this many, this much of the area apart. */
const EARLIER = 3;
const EARLIER_APART = 0.35;
/** The page rounds each step for itself: a place found is off from what it was told by up to this. */
const AMISS_PX = 24;
/** The browser's own bar shades the first rows of a picture. */
const EDGE_ROWS = 3;
/** The way back from where the page did not go. */
const RETURN_MS = 120;
/** Until a wheel has been timed, how long one takes to its picture. */
const FIRST_DELAY_MS = 200;
const MOST_DELAY_MS = 600;

interface Size {
  width: number;
  height: number;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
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
    if (area.still.some((box) => box.inside !== true && contains(box, x, y))) continue;
    if (dy < 0 ? area.top > 0 : area.top < area.max) return area;
  }
  return null;
}

export interface PictureScrollOptions {
  canvas: HTMLCanvasElement;
  /** The page's size in CSS pixels. */
  size(): Size;
  /** Whether what the hand does reaches the page. */
  enabled(): boolean;
  /** The picture stands still again: it is shown plainly, as one that has just come. */
  rest(picture: HTMLCanvasElement): void;
  now?(): number;
  /** Calls back before the next frame of the screen. */
  nextFrame?(callback: () => void): void;
  createCanvas?(): HTMLCanvasElement;
}

export interface PictureScroll {
  areas(areas: ScrollArea[]): void;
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
  /** A picture came. False when no scroll is on: it is to be shown plainly. */
  picture(source: CanvasImageSource, width: number, height: number): boolean;
  dispose(): void;
}

/** A picture, the place of the page it shows, and which part of it is the page's own. */
interface Layer {
  canvas: HTMLCanvasElement;
  at: number;
  open: Rect[];
}

interface Still extends Rect {
  /** Whether it lies over the newest picture; if not, the page's text is there. Unknown when new. */
  over?: boolean;
  /** The page has not named it any more when it was asked last. */
  left: boolean;
}

interface Scroll {
  area: ScrollArea;
  /** What may lie still over the area. */
  still: Still[];
  /** What of the area scrolls in the newest picture, in CSS pixels: all but what lies over that one. */
  open: Rect[];
  /** Where the newest picture is, and where the hand is. */
  at: number;
  wanted: number;
  /** Of the places pictures have shown, the one nearest to the hand, and how far that may be from it. */
  nearest: number;
  most: number;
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
  asked: { to: number; at: number }[];
  picture: HTMLCanvasElement;
  marks: Marks;
  /** The picture before the newest, and how many rows lie between them; null when that is not known. */
  before: { marks: Marks; shift: number } | null;
  paper: string;
  earlier: Layer[];
  toldAt: number;
  last: number;
  /** The way back to the page's own place: from where, since when. */
  returning: { from: number; since: number } | null;
}

export function createPictureScroll(options: PictureScrollOptions): PictureScroll {
  const { canvas, size, rest } = options;
  const now = options.now ?? (() => performance.now());
  const nextFrame = options.nextFrame ?? ((callback) => void requestAnimationFrame(callback));
  const createCanvas = options.createCanvas ?? (() => canvas.ownerDocument.createElement("canvas"));
  let areas: ScrollArea[] = [];
  let scroll: Scroll | null = null;
  let count = 0;
  let delay = FIRST_DELAY_MS;
  let scheduled = false;
  /** Where the page did not scroll as told, how often in a row, and until when that counts. */
  let distrust: { box: Rect; times: number; until: number } | null = null;
  let start = { x: 0, y: 0 };
  let sampler: HTMLCanvasElement | null = null;
  const spare: HTMLCanvasElement[] = [];

  const copy = (source: CanvasImageSource, width: number, height: number): HTMLCanvasElement => {
    const target = spare.pop() ?? createCanvas();
    if (target.width !== width) target.width = width;
    if (target.height !== height) target.height = height;
    target.getContext("2d")?.drawImage(source, 0, 0, width, height);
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

  /** Rows of the area that nothing lies still over, for the most part. */
  const freeRows = ({ area, still }: Scroll, rows: number) => {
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
    const come: Rect[] = [];
    for (const box of still) {
      const part = before !== null && before.shift !== 0 && partOf(box, area, marks.rows);
      const free = box.over === false;
      const along = part ? cameAlong(before!.marks, marks, before!.shift, part, free) : null;
      const over = along === null ? (box.over ?? true) : !along;
      if (over && box.over !== true) come.push(box);
      box.over = over;
    }
    current.open = without(
      area,
      still.filter(({ over }) => over),
    );
    // The pictures before this one may have it already, or a part of it that slides in.
    for (const layer of current.earlier)
      layer.open = layer.open.flatMap((box) => without(box, come));
  };

  const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

  const draw = (current: Scroll) => {
    const context = canvas.getContext("2d");
    if (context === null) return;
    const { picture } = current;
    if (canvas.width !== picture.width) canvas.width = picture.width;
    if (canvas.height !== picture.height) canvas.height = picture.height;
    context.drawImage(picture, 0, 0);
    let shown = current.wanted;
    if (current.returning !== null) {
      const { from, since } = current.returning;
      const share = clamp((now() - since) / RETURN_MS, 0, 1);
      shown = from + (current.at - from) * share;
    }
    // A picture that comes late, from further back, does not take the hand back with it.
    if (Math.abs(shown - current.at) < Math.abs(shown - current.nearest))
      current.nearest = current.at;
    shown = clamp(shown, current.nearest - current.most, current.nearest + current.most);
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
    const open = current.open.map(pixels);
    context.fillStyle = current.paper;
    for (const { x, y, w, h } of open) context.fillRect(x, y, w, h);
    for (const layer of [
      ...current.earlier,
      { canvas: picture, at: current.at, open: current.open },
    ]) {
      const offset = Math.round((layer.at - shown) * scaleY);
      // A still page's picture has more pixels than those of one that moves.
      const across = layer.canvas.width / canvas.width;
      const down = layer.canvas.height / canvas.height;
      for (const from of layer.open.map(pixels))
        for (const to of open) {
          // Only what was open in the picture, and lands where the area is open now.
          const part = intersection({ ...from, y: from.y + offset }, to);
          if (part === null) continue;
          const { x, y, w, h } = part;
          const top = (y - offset) * down;
          context.drawImage(layer.canvas, x * across, top, w * across, h * down, x, y, w, h);
        }
    }
  };

  const end = () => {
    if (scroll === null) return;
    const { area, at, picture, earlier } = scroll;
    scroll = null;
    // Until the page says so itself. It may have since the scroll began, for the same box.
    for (const now of areas) if (sameBox(now, area)) now.top = Math.max(0, area.top + at);
    rest(picture);
    spare.push(picture, ...earlier.map((layer) => layer.canvas));
    // Enough for the next scroll to begin with: a phone allows a page only so much canvas.
    spare.length = Math.min(spare.length, 2);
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
    draw(current);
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
    const open = without(area, area.still);
    if (open.length === 0) return false;
    start = { x, y };
    const { width, height } = canvas;
    const rows = rowsOf(height, area);
    const pixels = sample(canvas, area, rows);
    scroll = {
      area,
      still: area.still.map((box) => ({ ...box, over: true, left: false })),
      open,
      at: 0,
      wanted: 0,
      nearest: 0,
      most: Math.max(...open.map(({ h }) => h)) * MOST_AHEAD,
      low: -area.top,
      high: area.max - area.top,
      told: 0,
      taken: 0,
      takenUpTo: 0,
      waiting: [],
      asked: [],
      picture: copy(canvas, width, height),
      marks: marksOf(pixels, rows),
      before: null,
      paper: paperColour(pixels),
      earlier: [],
      toldAt: now(),
      last: 0,
      followed: false,
      returning: null,
    };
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
    scroll.asked.push({ to: scroll.told, at: scroll.toldAt });
    schedule();
  };

  /** A picture has come that shows a place asked for: that long is the way there and back. */
  const timePicture = (current: Scroll, moved: number) => {
    const down = moved > 0;
    let shown: { at: number } | undefined;
    while (current.asked.length > 0) {
      const { to } = current.asked[0]!;
      if (down ? to > current.at + 1 : to < current.at - 1) break;
      shown = current.asked.shift();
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
      const named = now.still.map((box) => ({
        ...box,
        over: known.find((one) => sameBox(one, box))?.over,
        left: false,
      }));
      // Its pictures take longer than its answers: what has just gone may be on the newest one.
      const leaving = known.filter(
        (one) => one.over && !one.left && !named.some((box) => sameBox(one, box)),
      );
      current.still = [...named, ...leaving.map((one) => ({ ...one, left: true }))];
      lookOver(current);
      schedule();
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
      if (current === null) return false;
      const page = size();
      if (Math.abs(width / height - page.width / page.height) > 0.01) {
        // The page has another shape now: this picture is of another layout.
        scroll = null;
        return false;
      }
      const scale = height / page.height;
      const { area } = current;
      const rows = rowsOf(height, area);
      // The copy first: a video frame has its colours converted each time it is drawn.
      const next = copy(source, width, height);
      const marks = marksOf(sample(next, area, rows), rows);
      const { picture } = current;
      const before =
        current.marks.rows === rows ? current.marks : marksOf(sample(picture, area, rows), rows);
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
      const last = current.earlier.at(-1);
      // The page shows something else: nothing of what was there belongs next to it.
      if (shift === null)
        spare.push(current.picture, ...current.earlier.splice(0).map(({ canvas }) => canvas));
      else if (
        moved !== 0 &&
        (last === undefined || Math.abs(last.at - current.at) > area.h * EARLIER_APART)
      )
        current.earlier.push({ canvas: current.picture, at: current.at, open: current.open });
      else spare.push(current.picture);
      if (current.earlier.length > EARLIER) spare.push(current.earlier.shift()!.canvas);
      current.picture = next;
      current.marks = marks;
      current.before = typeof shift === "number" ? { marks: before, shift } : null;
      current.at += moved;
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
      draw(current);
      schedule();
      return true;
    },
    dispose() {
      scroll = null;
    },
  };
}
