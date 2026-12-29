/**
 * Page mode's copy of the page, which lies under the picture and shows what a scroll is ahead of its
 * pictures by.
 *
 * The copy is laid out by this browser: far down a long conversation it can be hundreds of pixels apart
 * from the page, and which of the page's positions a picture shows, nobody knows (px-shift.ts). So the
 * copy is placed by what both show: words of it, drawn as it draws them, are looked for in the picture,
 * near where the two meet. Where they are not there, or not where their neighbours are, the copy is
 * laid out otherwise or shows something else, and nothing of it is shown. Code is often in another font
 * here, and not found: what was found before it stands beyond it, too, if its lines are as far apart in
 * the picture as here, and else until the copy may be too far off.
 *
 * Positions are the page's CSS pixels. `at` is where a picture is, as px-scroll.ts counts it.
 */
import type { ScrollArea } from "@mirror/protocol";
import { scrollerAt } from "./px-behind";

/**
 * A few words, short enough for one line and long enough to be like no others. Chinese ones are twice
 * as wide, and say more.
 */
const WORDS =
  /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]{6,10}|\S(?:\S| (?=\S)){9,17}/g;
const WORDS_WIDTH = { least: 40, most: 220 };
/** Words with more than this share of their letters in common, each in its place, look alike. */
const COMMON_LETTERS = 2 / 3;
/** So many of the lines nearest to where the picture ends are looked for in it. */
const MOST_WORDS = 10;
/** They are looked for again once what was found is further from there than this. */
const FAR_PX = 160;
/** So many of the nearest that the picture has room for say together how well they fit it. */
const NEAREST = 5;
/** And of the very nearest this many, and one more, all but one must be there. */
const LEAST_FOUND = 3;
/** Fewer do where they need only be where they were. */
const LEAST_KNOWN = 2;
/** Far from where they should be, so many of the lines have to be there. */
const MOST_OF_FAR = 0.75;
/**
 * How alike some words and a picture are at least, 1 being the same: it may be blurred, and drawn by
 * another browser with another font. Of words that are not there a third is.
 */
const ALIKE = 0.4;
/** Less is no more than chance. */
const LEAST_ALIKE = 0.2;
/**
 * And how much more alike than anywhere else around: the lines of a list may differ by a digit, and
 * the next one would do nearly as well.
 */
const CLEARLY = 0.2;
/** One line alone may be more alike to another by chance. */
const ALIKE_ALONE = 0.6;
/**
 * Boxes that are laid out otherwise here move what is around them by no more than this. Before
 * anything is known of a picture, a few lines more are looked at.
 */
const REACH_PX = 14;
const FIRST_REACH_PX = 90;
/** Two places this near to each other are the same: both sides round to pixels. */
const SAME_PX = 2;
/** Further from a place than this, words that are there do not look alike any more. */
const APART_PX = 5;
/** Where the copy may be apart from the page by more, it is looked for this many heights around. */
const AROUND = 1.5;
const AROUND_WORDS = 16;
/** So many of the distances found like that are looked at more closely. */
const AROUND_TRIES = 2;
/** Over a long way, only each such row and column of the words is looked at. */
const ROUGH_STEP = 3;
/** That takes a while, and is not tried again for each picture. */
const AGAIN_MS = 500;
/**
 * Where the nearest lines say nothing, as code in another font or a picture, lines from all over the picture
 * do: so many of them together are never this much alike by chance.
 */
const ALIKE_MANY = 0.25;
const CLEARLY_MANY = 0.1;
const LEAST_MANY = 6;
/** So many lines, one as far from the next as the other, say how far that is. */
const LEAST_LINES = 6;
/** Further apart are only those with others in between, or blank ones. */
const MOST_BLANK = 2;
/** With more others before them they say nothing of those. */
const MOST_BEFORE = 2;
/** Of what is in the picture beside them, no more than this width is looked at. */
const PITCH_WIDTH_PX = 320;
/** In another font lines are higher or lower by no more than this share, and it is looked for in such steps. */
const PITCH_REACH = 0.15;
const PITCH_STEP = 0.0025;
/** Of all that the rows differ by, so much comes back with each line. */
const LEAST_EVEN = 0.3;
/** What may be further off than this from where the page has it is not shown. */
const MOST_OFF_PX = 10;
/** Where nothing says how far apart lines are, that is so after as much of a screen in which none was found. */
const MOST_MISSED = 1 / 3;

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Brightness, a sample for each CSS pixel. */
export interface Grey {
  width: number;
  height: number;
  samples: Uint8ClampedArray;
}

/**
 * How alike a drawing of words and a part of the picture are, whatever the colours of either: 1 the
 * same, 0 not at all. `step`: of its rows and columns, only each so many are compared.
 */
export function likeness(words: Grey, picture: Grey, x: number, y: number, step = 1): number {
  if (x < 0 || y < 0 || x + words.width > picture.width || y + words.height > picture.height)
    return 0;
  let count = 0;
  let a = 0;
  let b = 0;
  let aa = 0;
  let bb = 0;
  let ab = 0;
  for (let row = 0; row < words.height; row += step) {
    const from = row * words.width;
    const to = (y + row) * picture.width + x;
    for (let column = 0; column < words.width; column += step) {
      const ink = words.samples[from + column]!;
      const shown = picture.samples[to + column]!;
      count++;
      a += ink;
      b += shown;
      aa += ink * ink;
      bb += shown * shown;
      ab += ink * shown;
    }
  }
  const spread = (aa - (a * a) / count) * (bb - (b * b) / count);
  // Less than that in the picture is the encoder's noise on blank paper.
  return bb / count - (b / count) ** 2 < 16
    ? 0
    : Math.abs(ab - (a * b) / count) / Math.sqrt(spread);
}

/** Words of the copy: their first letters' element, where it and they are, and how they look. */
interface Words {
  element: Element;
  /** From the top of what the scroller shows to the element, and to the words. */
  top: number;
  x: number;
  y: number;
  /** They are drawn that much further down in there than they are. */
  low: number;
  drawn: Grey;
}

/** Some words of a line of the copy. `like`: another line in the same column looks like them. */
interface Said {
  text: Text;
  words: string;
  box: DOMRect;
  like: boolean;
}

/** A line that the picture ends within is no higher. */
const LINE_PX = 40;

/** Something of the copy, and where the page has it; and the line in it that was found, which may be far down it. */
interface Held {
  element: Element;
  at: number;
  line: number;
}

export interface Under {
  /**
   * Learns from a picture, which is at `at`, where the page has what the copy has: at its lower end, or
   * at the upper. `open` is the part of it that is the page's own. Gives how much further down than that the
   * picture is, where that was only guessed (`far`); null when it does not say.
   */
  look(picture: HTMLCanvasElement, at: number, down: boolean, open: readonly Rect[]): number | null;
  /**
   * Puts the copy where the page is at `to`. Null when it does not say what is there. Else how much of
   * the picture's end it stands for as well: a line that the picture ends within would be drawn half by
   * one browser and half by another.
   */
  show(to: number): number | null;
  /** The page shows something else than before. */
  lost(): void;
  /** What was at `at` is at 0 from now on: another scroll begins there. */
  rebase(at: number): void;
  /**
   * It has gone so far from one picture to the next that they have nothing in common: where the next one is
   * was only guessed, and the copy is looked for further around on it.
   */
  far(): void;
  /** Whether the copy still has what scrolls there: a page may put another in its place that looks as it. */
  stands(): boolean;
  /** The scroll is over, and the copy follows the page by itself again. */
  end(): void;
}

export interface UnderOptions {
  /** The document of the copy, which begins where the picture does. */
  document(): Document | null;
  /** The page's width in CSS pixels. */
  width(): number;
  /** The copy was scrolled here, and not by the person, to where the page is scrolled to `top`. */
  placed(scroller: Element, top: number): void;
  /** It is no longer. */
  released(): void;
}

/** Of this many boxes side by side, some may have no place, or one of their own over the others. */
const ASTRAY = 8;

/**
 * Where among what is in a box, one after the other, that begins which lies between two heights, and
 * what is further on than that. A long conversation has thousands of messages, and each that is looked
 * at takes time: they lie in their order, up or down, so the first is found by halves.
 */
function reachOf(children: NodeListOf<ChildNode>, from: number, to: number) {
  /** The first of a few from there on that has a place. */
  const placeFrom = (start: number): DOMRect | null => {
    for (let at = Math.max(0, start); at < Math.min(children.length, start + ASTRAY); at++) {
      const child = children[at]!;
      const box = child.nodeType === 1 ? (child as Element).getBoundingClientRect() : null;
      if (box !== null && box.height > 0) return box;
    }
    return null;
  };
  if (children.length <= 2 * ASTRAY) return { start: 0, isPast: () => false };
  const [first, last] = [placeFrom(0), placeFrom(children.length - ASTRAY)];
  const upwards = first !== null && last !== null && first.top > last.top;
  const isPast = ({ top, bottom }: DOMRect) => (upwards ? bottom <= from : top >= to);
  let [low, high] = [0, children.length];
  while (high - low > ASTRAY) {
    const middle = (low + high) >> 1;
    const box = placeFrom(middle);
    if (box !== null && (upwards ? box.top >= to : box.bottom <= from)) low = middle;
    else high = middle;
  }
  return { start: Math.max(0, low - ASTRAY), isPast };
}

/** For a canvas. The style's own `font` is empty where it cannot say all, such as other forms of some letters. */
export const fontOf = (
  style: Pick<CSSStyleDeclaration, "font" | "fontStyle" | "fontWeight" | "fontSize" | "fontFamily">,
): string =>
  style.font || `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;

/** The nearest around a text that has a box: what is `display: contents` has none, and is nowhere. */
export function boxedAround(text: Text): Element {
  let element = text.parentElement!;
  while (element.getClientRects().length === 0 && element.parentElement !== null)
    element = element.parentElement;
  return element;
}

/** The text that lies between two heights of the window and scrolls, in the order of the page. */
export function* textBetween(around: Element, from: number, to: number): Generator<Text> {
  const view = around.ownerDocument.defaultView!;
  const children = around.childNodes;
  const { start, isPast } = reachOf(children, from, to);
  /**
   * Whether what is in a box may lie there though the box does not: many sites wrap their page in something
   * without a box of its own, or in one that is as high as the window or has nothing but floats in it.
   */
  const isBeyond = (child: Element, box: DOMRect): boolean => {
    const bottom = box.top + child.scrollHeight;
    const isLower = box.top < to && bottom > from && bottom > box.bottom + 1;
    if (box.height > 0 && !isLower) return false;
    const { display, overflowY } = view.getComputedStyle(child);
    // The body's own is the window's, unless the root has one.
    const isWindows =
      child === child.ownerDocument.body &&
      view.getComputedStyle(child.parentElement!).overflowY === "visible";
    return display === "contents" || (isLower && (overflowY === "visible" || isWindows));
  };
  let past = 0;
  for (let at = start; at < children.length; at++) {
    const child = children[at]!;
    if (child.nodeType === 3) yield child as Text;
    if (child.nodeType !== 1) continue;
    const box = (child as Element).getBoundingClientRect();
    if (box.height > 0) {
      past = isPast(box) ? past + 1 : 0;
      if (past > ASTRAY) return;
    }
    const isThere = box.height > 0 && box.bottom > from && box.top < to;
    if (!isThere && !isBeyond(child as Element, box)) continue;
    if (/fixed|sticky/.test(view.getComputedStyle(child as Element).position)) continue;
    yield* textBetween(child as Element, from, to);
  }
}

/** Of words, each in a column of the page, whether another in the same column looks like them. */
export function alike(said: readonly { words: string; column: number }[]): boolean[] {
  const columns = new Map<number, string[]>();
  for (const { words, column } of said) {
    const others = columns.get(column);
    if (others) others.push(words);
    else columns.set(column, [words]);
  }
  const inCommon = (a: string, b: string) => {
    let same = 0;
    for (let at = 0; at < a.length; at++) if (a[at] === b[at]) same++;
    return same > Math.min(a.length, b.length) * COMMON_LETTERS;
  };
  // Each is like itself.
  return said.map(
    ({ words, column }) =>
      columns.get(column)!.filter((other) => inCommon(words, other)).length > 1,
  );
}

/**
 * Of the places looked at, the one where the words fit clearly better than at any other; null when
 * they fit nowhere, or elsewhere nearly as well. Where they were `known` to be they need only fit
 * best: what is drawn otherwise there is no reason to doubt it.
 */
export function clearlyBest(
  fits: readonly { off: number; fit: number }[],
  known?: number,
  { least, clearly } = { least: ALIKE, clearly: CLEARLY },
): number | null {
  let best = { off: 0, fit: 0 };
  for (const one of fits) if (one.fit > best.fit) best = one;
  const rivals = fits.filter(({ off }) => Math.abs(off - best.off) > APART_PX);
  if (best.fit >= least && !rivals.some(({ fit }) => fit > best.fit - clearly)) return best.off;
  const stays = known !== undefined && Math.abs(best.off - known) <= SAME_PX;
  return stays && best.fit > LEAST_ALIKE ? known : null;
}

/** How far from the best of three places that are a pixel apart it would be better still. */
export function peak(above: number, best: number, below: number): number {
  const bend = above + below - 2 * best;
  return bend < 0 ? Math.min(0.5, Math.max(-0.5, (above - below) / (2 * bend))) : 0;
}

/**
 * The lines nearest to the upper or the lower end, nearest first. None when nothing tells them apart, as
 * in a table or in code: they fit in many places, and only say whether they are where they were `known`
 * to be. To look for them all the same was a quarter of the viewer's work while it scrolled.
 */
export function nearestLines<Line extends { like: boolean }>(
  lines: Line[],
  down: boolean,
  known: boolean,
): Line[] {
  const some = down ? lines.slice(-MOST_WORDS).reverse() : lines.slice(0, MOST_WORDS);
  return known || some.some(({ like }) => !like) ? some : [];
}

/** Some of the lines that are like no others, from all over them. */
export function spreadLines<Line extends { like: boolean }>(all: Line[]): Line[] {
  const lines = all.filter(({ like }) => !like);
  return lines.length <= AROUND_WORDS
    ? lines
    : Array.from(
        { length: AROUND_WORDS },
        (_, at) => lines[Math.floor((at * lines.length) / AROUND_WORDS)]!,
      );
}

/**
 * The first of these heights, in their order, that are the middles of lines one as far from the next as the
 * other, blank ones left out: the first and the last of them, and how far that is. Null where there are too few.
 */
export function evenLines(heights: readonly number[]) {
  const ys = heights.filter((y, at) => at === 0 || Math.abs(y - heights[at - 1]!) > SAME_PX);
  for (let first = 0; first <= MOST_BEFORE && first + LEAST_LINES <= ys.length; first++) {
    const near = Math.abs(ys[first + 1]! - ys[first]!);
    let [last, count] = [first, 0];
    for (; last + 1 < ys.length; last++) {
      const apart = Math.abs(ys[last + 1]! - ys[last]!) / near;
      const times = Math.round(apart);
      if (times < 1 || times > MOST_BLANK + 1 || Math.abs(apart - times) * near > SAME_PX / 2)
        break;
      count += times;
    }
    if (last - first + 1 < LEAST_LINES) continue;
    const [a, b] = [ys[first]!, ys[last]!];
    return { from: Math.min(a, b), to: Math.max(a, b), pitch: Math.abs(b - a) / count };
  }
  return null;
}

/** How much is written in each row: letters go from dark to light and back. */
const inkOf = ({ width, height, samples }: Grey): number[] =>
  Array.from({ length: height }, (_, row) => {
    let sum = 0;
    for (let at = row * width + 1; at < (row + 1) * width; at++)
      sum += Math.abs(samples[at]! - samples[at - 1]!);
    return sum / width;
  });

/**
 * How far apart lines are, by how much is written in each row of them: about so far. What comes back at that
 * distance adds up over all of them, and at no other. Null when nothing does.
 */
export function pitchOf(ink: readonly number[], about: number): number | null {
  const mean = ink.reduce((sum, one) => sum + one, 0) / ink.length;
  const all = ink.reduce((sum, one) => sum + Math.abs(one - mean), 0);
  let best = { pitch: 0, sum: 0 };
  const [least, most] = [about * (1 - PITCH_REACH), about * (1 + PITCH_REACH)];
  const step = about * PITCH_STEP;
  for (let pitch = least; pitch <= most; pitch += step) {
    let [a, b] = [0, 0];
    for (let row = 0; row < ink.length; row++) {
      const turn = (2 * Math.PI * row) / pitch;
      a += (ink[row]! - mean) * Math.cos(turn);
      b += (ink[row]! - mean) * Math.sin(turn);
    }
    const sum = Math.hypot(a, b);
    if (sum > best.sum) best = { pitch, sum };
  }
  const isAtEnd = best.pitch < least + step || best.pitch > most - step;
  return isAtEnd || best.sum < all * LEAST_EVEN ? null : best.pitch;
}

/** Null where the copy has no such box to scroll. */
export function createUnder(
  options: UnderOptions,
  x: number,
  y: number,
  area: ScrollArea,
): Under | null {
  const document = options.document();
  const found = document && scrollerAt(document, x, y, area);
  if (!document || !found) return null;
  const { scroller, left, top } = found;

  const pad = scroller.ownerDocument.createElement("canvas").getContext("2d", {
    willReadFrequently: true,
  })!;
  const clean = (width: number, height: number) => {
    pad.canvas.width = width;
    pad.canvas.height = height;
    pad.fillStyle = "#fff";
    pad.fillRect(0, 0, width, height);
    pad.fillStyle = "#000";
  };
  const grey = (): Grey => {
    const { width, height } = pad.canvas;
    const { data } = pad.getImageData(0, 0, width, height);
    const samples = new Uint8ClampedArray(width * height);
    for (let at = 0, pixel = 0; at < samples.length; at++, pixel += 4)
      samples[at] = (data[pixel]! + 2 * data[pixel + 1]! + data[pixel + 2]!) >> 2;
    return { width, height, samples };
  };

  /**
   * What says where a text is. Null where the nearest box goes on beyond the view: it does not move with the text
   * when the page changes in it further up.
   */
  const anchorOf = (text: Text): Element | null => {
    const element = boxedAround(text);
    const isOwn = element === text.parentElement;
    return isOwn || element.getBoundingClientRect().height <= area.h ? element : null;
  };

  /**
   * Of the words that lie between two heights of the page, some for each line, and of the lines those
   * `chosen`: the first of the line, as the further along it, the further aside they are in another
   * browser, but rather some that no other line has, or nearly.
   */
  const wordsBetween = (from: number, to: number, chosen: (lines: Said[]) => Said[]): Words[] => {
    const range = scroller.ownerDocument.createRange();
    const said: Omit<Said, "like">[] = [];
    for (const text of textBetween(scroller, from - top, to - top)) {
      if (anchorOf(text) === null) continue;
      for (const { 0: words, index } of text.data.matchAll(WORDS)) {
        range.setStart(text, index);
        range.setEnd(text, index + words.length);
        const boxes = range.getClientRects();
        const box = boxes[0];
        if (boxes.length !== 1 || !box || box.top < from - top) continue;
        if (box.bottom > to - top) break;
        if (box.width < WORDS_WIDTH.least || box.width > WORDS_WIDTH.most) continue;
        if (left + box.left < area.x || left + box.right > area.x + area.w) continue;
        said.push({ text, words, box });
      }
    }
    const lines = new Map<number, Said>();
    const like = alike(said.map(({ words, box }) => ({ words, column: Math.round(box.left) })));
    said.forEach((one, at) => {
      const line = Math.round(one.box.top);
      if (lines.get(line)?.like ?? true) lines.set(line, { ...one, like: like[at]! });
    });
    const sorted = [...lines.values()].sort((a, b) => a.box.top - b.box.top);
    return chosen(sorted).map(({ text, words, box }) => {
      const element = boxedAround(text);
      const style = scroller.ownerDocument.defaultView!.getComputedStyle(text.parentElement!);
      // As this browser draws them there: what is left of a pixel counts too.
      const [x, y] = [Math.floor(box.left), Math.floor(box.top)];
      clean(Math.ceil(box.right) - x, Math.ceil(box.bottom) - y);
      pad.font = fontOf(style);
      if (style.letterSpacing !== "normal") pad.letterSpacing = style.letterSpacing;
      const { fontBoundingBoxAscent: ascent } = pad.measureText(words);
      const line = box.top - y + Math.round(ascent);
      pad.fillText(words, box.left - x, Math.round(line));
      const elementTop = element.getBoundingClientRect().top + top;
      const low = Math.round(line) - line;
      return {
        element,
        top: elementTop,
        x: x + left,
        y: y + top,
        low,
        drawn: grey(),
      };
    });
  };

  /** Finds words on a picture. */
  const finder = (words: Words[], picture: HTMLCanvasElement, open: readonly Rect[]) => {
    const x = Math.min(...words.map((one) => one.x));
    const scale = picture.width / options.width();
    const width = Math.max(...words.map((one) => one.x + one.drawn.width)) - x;
    clean(width, area.h);
    const from = [x * scale, area.y * scale, width * scale, area.h * scale] as const;
    pad.drawImage(picture, ...from, 0, 0, width, area.h);
    const shown = grey();
    /** Whether the picture has room for the words where they are `off` further down than here. */
    const room = ({ x, y, drawn }: Words, off: number) =>
      open.some(
        (box) =>
          x >= box.x &&
          x + drawn.width <= box.x + box.w &&
          y + off >= box.y &&
          y + off + drawn.height <= box.y + box.h,
      );
    const fit = (one: Words, off: number, step: number) =>
      likeness(one.drawn, shown, one.x - x, one.y + off - area.y, step);
    /** The place where they fit best, `from` to `to` further down than here. */
    const find = (one: Words, from: number, to: number, step = 1, least = ALIKE) => {
      let place: number | null = null;
      let most = least;
      for (let off = Math.ceil(from); off <= to; off++) {
        if (!room(one, off)) continue;
        const now = fit(one, off, step);
        if (now >= most) [place, most] = [off, now];
      }
      return place;
    };
    /** How well those of them that come first and have room fit together, that much further down. */
    const together = (off: number, step: number, most = NEAREST) => {
      const some = words.filter((one) => room(one, off)).slice(0, most);
      const all = some.reduce((sum, one) => sum + fit(one, off, step), 0);
      return { off, fit: some.length < LEAST_FOUND ? 0 : all / some.length };
    };
    return { find, fit, room, together };
  };

  let least: boolean | undefined;
  /** Whether the person has a least size for letters: one that is told by what becomes of a tiny one. */
  const hasLeastSize = (): boolean => {
    if (least !== undefined) return least;
    const { documentElement: root, defaultView: view } = scroller.ownerDocument;
    const tiny = root.appendChild(scroller.ownerDocument.createElement("i"));
    tiny.style.cssText = "position:fixed;visibility:hidden;font-size:1px";
    least = parseFloat(view!.getComputedStyle(tiny).fontSize) > 1;
    tiny.remove();
    return least;
  };

  /**
   * By how much of a pixel the page and its copy may be further apart with each one near the edge of a picture,
   * where no words are found: in another font lines may be higher here, or lower, unless the page itself says how
   * high they are. Null where nothing says it. `known`: the copy is so much further up.
   */
  const strayNear = (
    picture: HTMLCanvasElement,
    edge: number,
    down: boolean,
    known: number,
    open: readonly Rect[],
  ): number | null => {
    const range = scroller.ownerDocument.createRange();
    const [from, to] = down ? [edge - area.h / 2, edge] : [edge, edge + area.h / 2];
    const view = scroller.ownerDocument.defaultView!;
    const rows: { y: number; box: DOMRect; element: Element }[] = [];
    for (const text of textBetween(scroller, from - known - top, to - known - top)) {
      if (text.data.trim() === "") continue;
      range.selectNodeContents(text);
      for (const box of range.getClientRects()) {
        const y = (box.top + box.bottom) / 2 + top + known;
        const isOpen = [y - box.height, y + box.height].every((one) =>
          open.some((other) => one >= other.y && one <= other.y + other.h),
        );
        if (isOpen && box.width >= 1) rows.push({ y, box, element: boxedAround(text) });
      }
    }
    if (rows.length === 0) return null;
    rows.sort((a, b) => (down ? b.y - a.y : a.y - b.y));
    // Beside them there may be another column.
    let block = rows[0]!.element;
    while (/^(inline|contents)/.test(view.getComputedStyle(block).display) && block !== scroller)
      block = block.parentElement!;
    const column = block.getBoundingClientRect();
    const own = rows.filter(({ box }) => box.left >= column.left - 1 && box.left < column.right);
    // Where the page itself says how high its lines are they are so here, whatever the font: unless this browser
    // draws no letters as small as those.
    const isGiven = own.every(
      ({ element }) => view.getComputedStyle(element).lineHeight !== "normal",
    );
    if (isGiven && !hasLeastSize()) return 0;
    const lines = evenLines(own.map(({ y }) => y));
    if (lines === null) return null;
    const width = Math.min(PITCH_WIDTH_PX, Math.round(column.width));
    const height = Math.round(lines.to - lines.from + lines.pitch);
    const scale = picture.width / options.width();
    clean(width, height);
    const part = [column.left + left, lines.from - lines.pitch / 2, width, height].map(
      (one) => one * scale,
    ) as [number, number, number, number];
    pad.drawImage(picture, ...part, 0, 0, width, height);
    const pitch = pitchOf(inkOf(grey()), lines.pitch);
    if (pitch === null) return null;
    const stray = Math.abs(pitch / lines.pitch - 1);
    // The rows of a picture do not say it more exactly.
    return stray * area.h < MOST_OFF_PX ? 0 : stray;
  };

  /** How far from a height of the page the next gap between its lines is, that way. */
  const toGap = (height: number, down: boolean): number => {
    const range = scroller.ownerDocument.createRange();
    let gap = height - top;
    for (const text of textBetween(scroller, gap - LINE_PX, gap + LINE_PX)) {
      range.selectNodeContents(text);
      for (const line of range.getClientRects())
        if (line.top < gap && line.bottom > gap) gap = down ? line.top : line.bottom;
    }
    const by = Math.ceil(Math.abs(height - top - gap));
    return by > LINE_PX ? 0 : by;
  };

  /** How far down the page is at 0. */
  let start = area.top;
  /** What the page has where, near the end that is scrolled to. */
  let held: Held | null = null;
  /** How much of the picture's end the copy stands for. */
  let taken = 0;
  /** The last that was found, which may be so still. */
  let last: Held | null = null;
  /** What is held is as exact as the pictures say how far they are apart. */
  let isExact = false;
  /** The words near the edge said nothing the last time, which was with this edge of a picture there. */
  let isMissed = false;
  let asked = { edge: 0, down: false };
  /** By so much the copy may be off by now, for all that was looked at since something was found. */
  let off = 0;
  /** By how much with each pixel where nothing says it. */
  const unknown = MOST_OFF_PX / (area.h * MOST_MISSED);
  let again = 0;
  const topOf = (element: Element) => element.getBoundingClientRect().top + top;

  /** Some text in the middle of what is seen at `at`, instead of what the copy was placed by. */
  const inSight = (one: Held, at: number): Held | null => {
    const by = one.at - at - topOf(one.element);
    const middle = area.y + area.h / 2;
    let nearest: Held | null = null;
    for (const text of textBetween(scroller, area.y - by - top, area.y + area.h - by - top)) {
      if (text.data.trim() === "") continue;
      const element = anchorOf(text);
      if (element === null) continue;
      const line = topOf(element) + by;
      const isNearer =
        nearest === null || Math.abs(line - middle) < Math.abs(nearest.line - at - middle);
      if (isNearer && line > area.y && line < area.y + area.h)
        nearest = { element, at: line + at, line: line + at };
    }
    return nearest;
  };

  /** How much further down than here a picture may have what is near its edge, likely ones first. */
  function* guesses(
    picture: HTMLCanvasElement,
    edge: number,
    open: readonly Rect[],
    likely: number,
  ): Generator<number> {
    yield likely;
    if (performance.now() < again) return;
    again = performance.now() + AGAIN_MS;
    const { y, h } = area;
    const words = wordsBetween(y - h * AROUND, y + h * (1 + AROUND), spreadLines);
    if (words.length === 0) return;
    const { find } = finder(words, picture, open);
    words.sort((a, b) => Math.abs(a.y - edge) - Math.abs(b.y - edge));
    const found = words.flatMap(
      (one) => find(one, y - one.y, y + h - one.y, ROUGH_STEP, ALIKE_ALONE) ?? [],
    );
    // First what most of them say.
    const said = (off: number) => found.filter((other) => Math.abs(other - off) <= SAME_PX).length;
    const tries: number[] = [];
    for (const off of [...found].sort((a, b) => said(b) - said(a)))
      if (!tries.some((other) => Math.abs(other - off) <= REACH_PX)) tries.push(off);
    yield* tries.slice(0, AROUND_TRIES);
  }

  return {
    look(picture, at, down, open) {
      const edges = open.map((box) => (down ? box.y + box.h : box.y));
      const edge = down ? Math.max(...edges) : Math.min(...edges);
      const before = last?.element.isConnected ? last : null;
      const stays = before !== null && before === held;
      const sure = stays && isExact;
      const known = before === null ? null : before.at - at - topOf(before.element);
      const isNear = (line: number) => Math.abs(line - at - edge) < FAR_PX;
      if (sure && isNear(before.line) && isNear(asked.edge) && asked.down === down) {
        taken = toGap(edge - known!, down);
        return 0;
      }
      const isGuessed = stays && !isExact;
      /** What the page has where, if it has what is near the edge about `by` further down. */
      const near = (by: number, reach: number): Held | null => {
        const end = edge - by;
        const words = wordsBetween(end - (down ? area.h : 0), end + (down ? 0 : area.h), (lines) =>
          nearestLines(lines, down, by === known),
        );
        if (words.length < LEAST_FOUND) return null;
        const { find, room, together } = finder(words, picture, open);
        const around = Array.from(
          { length: 2 * reach + 1 },
          (_, at) => Math.round(by) - reach + at,
        );
        const rough = clearlyBest(
          around.map((off) => together(off, ROUGH_STEP)),
          by === known ? by : undefined,
        );
        if (rough === null) return null;
        // Others may be the nearest then.
        if (Math.abs(rough - by) > REACH_PX) return near(rough, REACH_PX);
        const close = around.filter((off) => Math.abs(off - rough) <= SAME_PX);
        const { off, fit } = close
          .map((off) => together(off, 1))
          .reduce((best, one) => (one.fit > best.fit ? one : best));
        const exactly = off + peak(together(off - 1, 1).fit, fit, together(off + 1, 1).fit);
        const isKnown = known !== null && Math.abs(rough - known) <= SAME_PX;
        // Of those that are where they were known to be, some may be in another font: only the others say so.
        const most = isKnown ? NEAREST : LEAST_FOUND + 1;
        const nearest = words.filter((one) => room(one, off)).slice(0, most);
        const there = nearest.filter((one) => find(one, off - SAME_PX, off + SAME_PX) !== null);
        const next = there.find((one) => isKnown || nearest.indexOf(one) < 2);
        if (next === undefined || there.length < (isKnown ? LEAST_KNOWN : LEAST_FOUND)) return null;
        const { element, top, low, y } = next;
        // Where the pictures were found to be since may be amiss, a little more each time.
        const isThere = isKnown && (fit < ALIKE || Math.abs(exactly + low - known) < SAME_PX);
        return { element, at: top + (isThere ? known : exactly + low) + at, line: y + off + at };
      };
      /** The same by lines from all over the picture: those near its edge may say nothing. */
      const byMany = (by: number, reach: number, isFar: boolean): Held | null => {
        const words = wordsBetween(area.y - by, area.y + area.h - by, (lines) =>
          spreadLines(
            isFar ? lines.filter(({ text }) => !text.parentElement!.closest("pre, code")) : lines,
          ),
        );
        if (words.length < LEAST_FOUND) return null;
        words.sort((a, b) => Math.abs(a.y + by - edge) - Math.abs(b.y + by - edge));
        const { find, fit, room } = finder(words, picture, open);
        const mean = (all: number[]) => all.reduce((sum, one) => sum + one, 0) / all.length;
        const isFew = (off: number) => words.filter((one) => room(one, off)).length < LEAST_MANY;
        const fitAt = (off: number, most: number) => {
          const some = words.filter((one) => room(one, off)).slice(0, most);
          const fits = some.map((one) => fit(one, off, ROUGH_STEP));
          if (!isFew(off)) return mean(fits);
          // Among much code there may be few that can be found at all: those must be all the more alike.
          const best = fits.sort((a, b) => b - a).slice(0, LEAST_FOUND);
          return best.length === LEAST_FOUND && mean(best) >= ALIKE_ALONE ? mean(best) : 0;
        };
        /** Where so many of the nearest are: a line may be broken otherwise here, further from the edge. */
        const placeOf = (most: number) =>
          clearlyBest(
            Array.from({ length: 2 * reach + 1 }, (_, at) => {
              const off = Math.round(by) - reach + at;
              return { off, fit: fitAt(off, most) };
            }),
            undefined,
            { least: isFar ? ALIKE : ALIKE_MANY, clearly: CLEARLY_MANY },
          );
        // Another page has some words of this one, too: far from where it should be all of them have to say it.
        const off = (isFar ? null : placeOf(LEAST_MANY)) ?? placeOf(words.length);
        if (off === null) return null;
        const each = isFew(off) ? ALIKE_ALONE : ALIKE;
        const there = words.flatMap((one) => {
          const place = find(one, off - SAME_PX, off + SAME_PX, 1, each);
          return place === null ? [] : [{ ...one, place }];
        });
        // Rows that are nearly the same are elsewhere, too, but not all of them.
        const most = isFar ? words.filter((one) => room(one, off)).length * MOST_OF_FAR : 0;
        if (there.length < Math.max(LEAST_FOUND, most)) return null;
        const { element, top, low, y, place } = there.reduce((a, b) =>
          Math.abs(b.y + off - edge) < Math.abs(a.y + off - edge) ? b : a,
        );
        return { element, at: top + place + low + at, line: y + place + at };
      };
      held = null;
      const isTried = performance.now() < again;
      const reach = sure && !isMissed ? REACH_PX : FIRST_REACH_PX;
      const tried: number[] = [];
      for (const by of guesses(picture, edge, open, known ?? 0)) {
        tried.push(by);
        if ((held = near(by, reach)) !== null) break;
      }
      const wasMissed = isMissed;
      isMissed = held === null;
      // At the edge there may be code, and further off what says where it is.
      if (!isTried)
        for (const [nth, by] of tried.entries()) held ??= byMany(by, FIRST_REACH_PX, nth > 0);
      isExact = held !== null || sure;
      const isNew = held !== null;
      // What was found stays there until it is found elsewhere.
      if (stays) held ??= before;
      last = held ?? before;
      if (!isMissed) off = 0;
      else if (held !== null && !isGuessed) {
        const by = held.at - at - topOf(held.element);
        const stray = strayNear(picture, edge, down, by, open);
        const far = Math.abs(held.line - at - edge);
        // From what was found on, if this picture says it of all that. Else the hand may have gone far since the
        // last one, over what none was asked about.
        const isSeen = stray !== null && far <= area.h;
        const from = wasMissed ? asked.edge : held.line;
        const way = Math.min(FAR_PX, Math.abs(from - at - edge));
        off =
          isSeen || isNew || asked.down !== down
            ? far * (stray ?? unknown)
            : off + way * (stray ?? unknown);
      }
      asked = { edge: at + edge, down };
      if (off > MOST_OFF_PX) held = null;
      if (held === null) return null;
      const by = held.at - at - topOf(held.element);
      taken = toGap(edge - by, down);
      if (!isExact) return null;
      const amiss = isGuessed ? known! - by : 0;
      held.at += amiss;
      held.line += amiss;
      return amiss;
    },
    show(to) {
      if (held === null || !held.element.isConnected) return null;
      const { element, at } = held;
      const off = topOf(element) - (at - to);
      if (Math.abs(off) < 0.5) return taken;
      scroller.scrollTo({ top: scroller.scrollTop + off, behavior: "instant" });
      options.placed(scroller, start + to);
      // The copy may end sooner than the page.
      return Math.abs(topOf(element) - (at - to)) < SAME_PX ? taken : null;
    },
    rebase(at) {
      const line = held === null ? NaN : held.line - at - area.y;
      // What happens until then where nobody sees it may move what is out of sight.
      if (!(line > 0 && line < area.h)) held = last = held && off === 0 ? inSight(held, at) : null;
      for (const one of new Set([held, last]))
        if (one !== null) {
          one.at -= at;
          one.line -= at;
        }
      asked.edge -= at;
      start += at;
    },
    lost() {
      held = null;
    },
    far() {
      isExact = false;
      again = 0;
    },
    stands: () => scroller.isConnected && scroller.ownerDocument.defaultView !== null,
    end: options.released,
  };
}
