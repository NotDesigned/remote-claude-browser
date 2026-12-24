/**
 * What of the page scrolls up and down, and what stays over it while it does.
 *
 * Picture mode moves its last picture with the hand before the page has answered. For that it needs
 * the box of what scrolls, and of the header and composer over it, which must not move along.
 *
 * The page is asked what lies on top at a few points, and whether that goes with the scroller. One
 * such question can take a millisecond in a long conversation, so they are few: bars lie at the top or
 * the bottom of a scroller, and are looked for from there inwards. What is smaller, such as a round
 * button to the end, falls between those points. It is laid over the page by its style, and is asked
 * about where it is.
 *
 * The gateway runs this in its isolated world (gateway/src/px-areas.ts), so no page sees it look.
 */
import type { Box, ScrollArea } from "@mirror/protocol";
import { FRAME_TAGS, flatParent, scrollsVertically } from "./wheel-point";

/** Scrollers are looked for at so many columns and rows of the page. */
const COLUMNS = 5;
const ROWS = 6;
/** What stays is looked for this far apart, past the last of it: a button floats over a composer. */
const STEP_PX = 24;
const STEPS_PAST = 2;
/** Asking takes the page's time: what it was not asked about by then is not known. */
const BUDGET_MS = 25;
/** Elements that may be laid over the page: so many are looked at from a place, and asked about. */
const MOST_LOOKED_AT = 200;
const MOST_ASKED = 8;
/** Of the children of one, the first and the last: what is laid over a list is not in its middle. */
const ENDS = 40;
/** More than so many boxes over one area are not known either: the viewer goes round each of them. */
const MOST_STILL = 40;
/** A box over more than this of the area is a wrapper, not what is seen of it. */
const WRAPPER_SHARE = 0.5;

export interface ScrollAreasDom {
  hit(x: number, y: number): Element | null;
  style(
    element: Element,
  ): Pick<
    CSSStyleDeclaration,
    "position" | "overflowY" | "top" | "bottom" | "opacity" | "transform" | "translate"
  >;
}

interface Edges {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

const clip = (a: Edges, b: Edges): Edges => ({
  left: Math.max(a.left, b.left),
  top: Math.max(a.top, b.top),
  right: Math.min(a.right, b.right),
  bottom: Math.min(a.bottom, b.bottom),
});
const surface = ({ left, top, right, bottom }: Edges) =>
  Math.max(0, right - left) * Math.max(0, bottom - top);
const within = ({ x, y, w, h }: Box, px: number, py: number) =>
  px >= x && px < x + w && py >= y && py < y + h;

/** The topmost element there, through open shadow roots. */
function deepHit(document: Document, x: number, y: number): Element | null {
  let hit = document.elementFromPoint(x, y);
  while (hit?.shadowRoot) {
    const inner = hit.shadowRoot.elementFromPoint(x, y);
    if (inner === null || inner === hit) break;
    hit = inner;
  }
  return hit;
}

/** The middles of `count` equal parts from `start` to `end`. */
const middles = (start: number, end: number, count: number) =>
  Array.from({ length: count }, (_, at) =>
    Math.floor(start + ((at + 0.5) * (end - start)) / count),
  );

export function readScrollAreas(
  document: Document,
  dom: ScrollAreasDom = {
    hit: (x, y) => deepHit(document, x, y),
    style: (element) => getComputedStyle(element),
  },
): ScrollArea[] {
  const now = () => performance.now();
  const started = now();
  const html = document.documentElement;
  const root = document.scrollingElement ?? html;
  const viewport: Edges = { left: 0, top: 0, right: html.clientWidth, bottom: html.clientHeight };
  const styles = new Map<Element, ReturnType<ScrollAreasDom["style"]>>();
  const styleOf = (element: Element) => {
    let style = styles.get(element);
    if (style === undefined) styles.set(element, (style = dom.style(element)));
    return style;
  };
  const rootScrolls = () =>
    root.scrollHeight - html.clientHeight > 1 &&
    ![html, document.body].some(
      (element) => element !== null && /hidden|clip/.test(styleOf(element).overflowY),
    );
  const isRoot = (element: Element) => element === html || element === root;
  const scrollers = new Set<Element>();
  const frames = new Map<Element, [number, number]>();
  for (const y of middles(viewport.top, viewport.bottom, ROWS))
    for (const x of middles(viewport.left, viewport.right, COLUMNS))
      for (let at = dom.hit(x, y); at !== null && !isRoot(at); at = flatParent(at)) {
        if (FRAME_TAGS.has(at.localName) && !frames.has(at)) frames.set(at, [x, y]);
        if (scrollsVertically(at, styleOf(at) as CSSStyleDeclaration)) scrollers.add(at);
        // A fixed element's wheel goes to the viewport, not to what it sits in.
        if (styleOf(at).position === "fixed") break;
      }

  /** What a wheel at the element would scroll the area by, or not: is it in the area at all. */
  const inArea = (element: Element, scroller: Element | null) => {
    for (let at: Element | null = element; at !== null; at = flatParent(at)) {
      if (at === scroller || (scroller === null && isRoot(at))) return true;
      if (styleOf(at).position === "fixed") return scroller === null;
    }
    return false;
  };
  /** A button that shows only under the pointer takes its place, and is nothing to see. */
  const unseen = (hit: Element, over: Element) => {
    for (let at: Element | null = hit; at !== null; at = at === over ? null : flatParent(at))
      if (styleOf(at).opacity === "0") return true;
    return false;
  };
  /** A stuck element is where its style says, and not where the page's flow has put it. */
  const stuck = (element: Element, area: Edges) => {
    const { top, bottom } = styleOf(element);
    const box = boxOf(element);
    return (
      (top !== "auto" && Math.abs(box.top - area.top - parseFloat(top)) < 1.5) ||
      (bottom !== "auto" && Math.abs(area.bottom - box.bottom - parseFloat(bottom)) < 1.5)
    );
  };
  const boxOf = (element: Element): Edges => element.getBoundingClientRect();
  /** Its box, and that of the place it slides to or from: a header that comes back as one reads up. */
  const wayOf = (element: Element): Edges => {
    const box = boxOf(element);
    if (element.getAnimations().length === 0) return box;
    const { transform, translate } = styleOf(element);
    const { m41, m42 } = new DOMMatrix(transform);
    const [x = "", y = ""] = translate.split(" ");
    const length = (text: string, whole: number) =>
      parseFloat(text) * (text.endsWith("%") ? whole / 100 : 1) || 0;
    const dx = m41 + length(x, box.right - box.left);
    const dy = m42 + length(y, box.bottom - box.top);
    return {
      left: Math.min(box.left, box.left - dx),
      top: Math.min(box.top, box.top - dy),
      right: Math.max(box.right, box.right - dx),
      bottom: Math.max(box.bottom, box.bottom - dy),
    };
  };
  /** What is taken out of the flow below an element, the nearest first; not in what scrolls. */
  const laidOver = (within: Element): Element[] => {
    const queue = [within];
    for (let at = 0; at < queue.length && queue.length < MOST_LOOKED_AT; at++) {
      const { children } = queue[at]!;
      for (let nth = 0; nth < children.length; nth++) {
        if (nth === ENDS) nth = Math.max(nth, children.length - ENDS);
        const child = children[nth]!;
        if (!scrollers.has(child)) queue.push(child);
      }
    }
    return queue.filter((element) => /fixed|absolute|sticky/.test(styleOf(element).position));
  };
  let overPage: Element[] | undefined;
  /** The largest part of what lies over the area here that does not go with it, or null. */
  const stays = (
    hit: Element,
    scroller: Element | null,
    area: Edges,
    here: (box: Edges) => boolean,
  ): Element | null => {
    let found: Element | null = null;
    for (let at: Element | null = hit; at !== null; at = flatParent(at)) {
      if (at === scroller || isRoot(at)) return found;
      const { position } = styleOf(at);
      if (position === "fixed" || (position === "sticky" && stuck(at, area))) found = at;
      if (scroller !== null && at.contains(scroller)) break;
    }
    if (scroller === null) return found;
    // Beside the scroller, not in it: up to where it stops being a thing of its own.
    let over = hit;
    for (let at = flatParent(hit); at !== null && !at.contains(scroller); at = flatParent(at)) {
      const box = boxOf(at);
      if (!here(box) || surface(box) > WRAPPER_SHARE * surface(area)) break;
      over = at;
    }
    return over;
  };

  const areas: (ScrollArea & { size: number })[] = [];
  const describe = (scroller: Element | null) => {
    let box = viewport;
    if (scroller !== null) {
      const outer = boxOf(scroller);
      const left = outer.left + scroller.clientLeft;
      const top = outer.top + scroller.clientTop;
      box = clip(viewport, {
        left,
        top,
        right: left + scroller.clientWidth,
        bottom: top + scroller.clientHeight,
      });
      for (let at = flatParent(scroller); at !== null && !isRoot(at); at = flatParent(at))
        if (styleOf(at).overflowY !== "visible") box = clip(box, boxOf(at));
    }
    // Whole pixels, all of them the area's own.
    const x = Math.ceil(box.left);
    const y = Math.ceil(box.top);
    const w = Math.floor(box.right) - x;
    const h = Math.floor(box.bottom) - y;
    if (w < STEP_PX || h < STEP_PX) return;
    const of = scroller ?? root;
    const area = { x, y, w, h, size: w * h };
    const unknown = () =>
      void areas.push({ ...area, top: 0, max: 0, still: [], blind: { x, y, hit: [x, y] } });
    if (now() - started > BUDGET_MS) return unknown();
    const still: ScrollArea["still"] = [];
    const over = new Set<Element>();
    const add = (seen: Edges, whole: Element) => {
      const [left, top] = [Math.floor(seen.left), Math.floor(seen.top)];
      const found = {
        x: left,
        y: top,
        w: Math.ceil(seen.right) - left,
        h: Math.ceil(seen.bottom) - top,
        ...(inArea(whole, scroller) ? { inside: true as const } : {}),
      };
      still.push(found);
      return found;
    };
    const holds =
      (px: number, py: number) =>
      ({ left, top, right, bottom }: Edges) =>
        px >= left && px < right && py >= top && py < bottom;
    /** What stays at the point, or null when what is there goes with the scroller. */
    const stillAt = (px: number, py: number) => {
      const known = still.find((one) => within(one, px, py));
      if (known !== undefined) return known;
      const hit = dom.hit(px, py);
      const here = holds(px, py);
      const whole = hit === null || isRoot(hit) ? null : stays(hit, scroller, box, here);
      if (hit === null || whole === null || unseen(hit, whole)) return null;
      over.add(whole);
      // A part that sticks out of the whole counts for itself.
      const around = { left: px, top: py, right: px + STEP_PX, bottom: py + STEP_PX };
      return add(clip([wayOf(whole), boxOf(hit)].find(here) ?? around, box), whole);
    };
    for (const px of middles(x, x + w, COLUMNS))
      for (const down of [true, false]) {
        let py = down ? y + 2 : y + h - 3;
        for (let past = 0; past <= STEPS_PAST && py >= y && py < y + h; past++) {
          const found = stillAt(px, py);
          if (still.length > MOST_STILL) return unknown();
          if (found !== null) {
            past = -1;
            py = down ? found.y + found.h : found.y - 1;
          } else py += down ? STEP_PX : -STEP_PX;
        }
      }
    let asked = 0;
    // A document of another kind has no body.
    overPage ??= laidOver((document.body as HTMLElement | null) ?? html);
    for (const element of [...[...over].flatMap(laidOver), ...overPage]) {
      if (over.has(element) || (scroller !== null && element.contains(scroller))) continue;
      const way = wayOf(element);
      const seen = clip(way, box);
      const [px, py] = [(seen.left + seen.right) / 2, (seen.top + seen.bottom) / 2];
      const large = surface(seen) > WRAPPER_SHARE * surface(box);
      if (surface(seen) === 0 || large || still.some((one) => within(one, px, py))) continue;
      if (stays(element, scroller, box, holds(px, py)) === null) continue;
      if (++asked > MOST_ASKED) break;
      // Not on top there yet, or no more.
      if (surface(way) > surface(boxOf(element))) add(seen, element);
      else stillAt(px, py);
    }
    areas.push({
      ...area,
      top: Math.round(of.scrollTop),
      max: Math.round(of.scrollHeight - of.clientHeight),
      still,
    });
  };
  for (const [frame, hit] of frames) {
    const outer = boxOf(frame);
    const { left, top, right, bottom } = clip(viewport, outer);
    const box = { x: Math.ceil(left), y: Math.ceil(top) };
    const [w, h] = [Math.floor(right) - box.x, Math.floor(bottom) - box.y];
    if (w <= 0 || h <= 0) continue;
    const blind = { x: outer.left + frame.clientLeft, y: outer.top + frame.clientTop, hit };
    areas.push({ ...box, w, h, top: 0, max: 0, still: [], blind, size: w * h });
  }
  if (rootScrolls()) describe(null);
  // The largest first, should the time run out.
  const width = (element: Element) => element.clientWidth * element.clientHeight;
  for (const scroller of [...scrollers].sort((a, b) => width(b) - width(a))) describe(scroller);
  // The innermost first: a wheel goes to it.
  return areas.sort((a, b) => a.size - b.size).map(({ size: _size, ...area }) => area);
}
