/**
 * Page mode's copy of the page while a picture lies over it.
 *
 * What scrolls in it is as wide as in the page itself. The page in a picture is zoomed, which leaves its
 * scrollbars half as wide, and those of a phone or a Mac take no room at all. So the text beside one
 * would be a few pixels aside here, or broken into other lines, and nothing of the copy could stand for
 * the picture. Nobody sees the copy's bars there: a border as wide as the page's takes the place of each,
 * and of the room that a page leaves for one on the other side (`scrollbar-gutter`).
 *
 * And nothing in it moves by itself. What the page fades in or lets shine is seen in the picture, and
 * would keep a phone drawing here for nobody.
 */
import type { ScrollArea } from "@mirror/protocol";
import { atEnd, inSight, putBack } from "./pipeline/sight";

/** No scrollbar takes more, and a box that is further off is not the same. */
const MOST_PX = 20;
/** The page says whole pixels. */
const ROUNDING_PX = 1.5;
/** Heights of an area at which it may be on top. */
const HEIGHTS = [0.5, 0.25, 0.75];

/** How long the copy may change before it is looked whether something else scrolls there now. */
const LOOK_MS = 250;
/** The page's last changes come to the copy that much later (mirror-parts.ts), and what they move is over. */
const LATE_MS = 1_000;

/** The bars' widths: not in the element's style, which is the page's to write. */
const BAR = "data-mirror-bar";
/** Nor is the browser to move what is held in its place here. Safari had no scrollbar-width before 18.2. */
const RULES = `
  [${BAR}] {
    border-right: 0 solid transparent !important;
    scrollbar-width: none !important;
    overflow-anchor: none !important;
  }
  [${BAR}]::-webkit-scrollbar { display: none !important; }
  /* Two fingers in a field seen through the picture would zoom the workbench, and none on that undo it. */
  html { touch-action: pan-x pan-y !important; }
  *, *::before, *::after {
    animation-duration: 0s !important;
    animation-delay: 0s !important;
    transition: none !important;
  }`;
const sheets = new WeakMap<Document, CSSStyleSheet>();
const isStill = (document: Document) => {
  const sheet = sheets.get(document);
  return sheet !== undefined && document.adoptedStyleSheets.includes(sheet);
};
/** Best before there is much in it: each element there is has its style worked out again. */
export const setRules = (document: Document, on: boolean) => {
  let sheet = sheets.get(document);
  if (on && sheet === undefined) {
    sheet = new (document.defaultView as Window & typeof globalThis).CSSStyleSheet();
    sheet.replaceSync(RULES);
    sheets.set(document, sheet);
  }
  // The page's own come and go.
  const { adoptedStyleSheets: all } = document;
  if (sheet !== undefined && isStill(document) !== on)
    document.adoptedStyleSheets = on ? [...all, sheet] : all.filter((one) => one !== sheet);
};

const near = (a: number, b: number, by = ROUNDING_PX) => Math.abs(a - b) <= by;

/** Something of the copy that scrolls, and where its document begins. */
interface Found {
  scroller: HTMLElement;
  left: number;
  top: number;
}

/** Room for a scrollbar is left of the text, too. */
const hasRoomBefore = ({ scrollbarGutter }: CSSStyleDeclaration) =>
  /both-edges/.test(scrollbarGutter);

/**
 * The innermost that has the area's box, a scrollbar aside, of those that scroll up and down there, and that
 * no other area has `taken`.
 */
export function scrollerAt(
  document: Document,
  x: number,
  y: number,
  area: ScrollArea,
  taken: ReadonlySet<Element> = new Set(),
): Found | null {
  let left = 0;
  let top = 0;
  let within = document;
  let hit = within.elementFromPoint(x, y);
  for (;;) {
    const inner = (hit as HTMLIFrameElement | null)?.contentDocument;
    if (!hit || !inner) break;
    const box = hit.getBoundingClientRect();
    left += box.left + hit.clientLeft;
    top += box.top + hit.clientTop;
    within = inner;
    hit = within.elementFromPoint(x - left, y - top);
  }
  const root = within.scrollingElement as HTMLElement | null;
  const view = within.defaultView!;
  const fits = (scroller: Element, x: number, y: number, by = ROUNDING_PX) =>
    near(x, area.x, by) &&
    near(y, area.y) &&
    near(scroller.clientWidth, area.w, MOST_PX) &&
    near(scroller.clientHeight, area.h, MOST_PX);
  let best: { scroller: HTMLElement; off: number } | null = null;
  for (; hit !== null && hit !== root && hit !== within.documentElement; hit = hit.parentElement) {
    if (hit.scrollHeight - hit.clientHeight <= 1 || taken.has(hit)) continue;
    const style = view.getComputedStyle(hit);
    if (!/auto|scroll/.test(style.overflowY)) continue;
    const box = hit.getBoundingClientRect();
    const by = hasRoomBefore(style) ? MOST_PX : ROUNDING_PX;
    const begins = left + box.left + hit.clientLeft;
    if (!fits(hit, begins, top + box.top + hit.clientTop, by)) continue;
    // One in another of nearly the same box: the nearer, and of two alike the innermost.
    const off = Math.abs(begins - area.x) + Math.abs(hit.clientWidth - area.w);
    if (best === null || off < best.off) best = { scroller: hit as HTMLElement, off };
  }
  if (best !== null) return { scroller: best.scroller, left, top };
  return root && fits(root, left, top) ? { scroller: root, left, top } : null;
}

/** How much room the page has on either side of the text for a bar. */
interface Bars {
  before: number;
  after: number;
}

/** Null where the copy leaves as much there already. */
function barsOf({ scroller, left }: Found, area: ScrollArea): Bars | null {
  const document = scroller.ownerDocument;
  const view = document.defaultView!;
  const box = scroller.getBoundingClientRect();
  const [start, end] = [area.x - left, area.x + area.w - left];
  const style = view.getComputedStyle(scroller);
  const border = parseFloat(style.borderRightWidth);
  const isRoot = scroller === document.scrollingElement;
  const inner = isRoot ? box.right - border : box.left + scroller.clientLeft + scroller.clientWidth;
  const hasRoom = !isRoot && hasRoomBefore(style);
  if (near(inner, end) && (!hasRoom || near(box.left + scroller.clientLeft, start))) return null;
  // One with a border of its own keeps that.
  const own = Math.max(border, hasRoom ? parseFloat(style.borderLeftWidth) : 0);
  if (own > 0 && !scroller.hasAttribute(BAR)) return null;
  const [before, after] = [
    hasRoom ? start - box.left : 0,
    (isRoot ? view.innerWidth : box.right) - end,
  ].map((bar) => Math.round(bar * 100) / 100) as [number, number];
  const isBar = (bar: number) => bar >= 0 && bar <= MOST_PX;
  return isBar(before) && isBar(after) ? { before, after } : null;
}

function addRule(document: Document, rule: string) {
  const sheet = sheets.get(document);
  if (sheet === undefined || [...sheet.cssRules].some(({ cssText }) => cssText === rule)) return;
  sheet.insertRule(rule, sheet.cssRules.length);
}

/** Nor is this in its style. */
const TALL = "data-mirror-tall";
/** Has a field be no lower than this, borders and all, or as high as it is by itself. */
export function keepHeight(field: HTMLElement, height: number | null) {
  if (height === null) return field.removeAttribute(TALL);
  const style = field.ownerDocument.defaultView!.getComputedStyle(field);
  const { paddingTop, paddingBottom, borderTopWidth, borderBottomWidth } = style;
  const around = [paddingTop, paddingBottom, borderTopWidth, borderBottomWidth];
  const own =
    style.boxSizing === "border-box" ? 0 : around.reduce((sum, px) => sum + parseFloat(px), 0);
  const least = Math.max(0, height - own);
  addRule(field.ownerDocument, `[${TALL}="${least}"] { min-height: ${least}px !important; }`);
  field.setAttribute(TALL, String(least));
}

/** What it shows stays in its place. */
function setBars(scroller: HTMLElement, bars: Bars | null) {
  const end = atEnd(scroller);
  const seen = inSight(scroller);
  if (bars === null) scroller.removeAttribute(BAR);
  else {
    const { before, after } = bars;
    const name = before > 0 ? `${before} ${after}` : String(after);
    const left = before > 0 ? ` border-left: ${before}px solid transparent !important;` : "";
    const rule = `[${BAR}="${name}"] { border-right-width: ${after}px !important;${left} }`;
    addRule(scroller.ownerDocument, rule);
    scroller.setAttribute(BAR, name);
  }
  if (end) scroller.scrollTop = scroller.scrollHeight;
  else putBack(scroller, seen);
}

/** The documents of the copy, the page's own first. */
function* documentsIn(document: Document): Generator<Document> {
  yield document;
  for (const { contentDocument } of document.querySelectorAll("iframe"))
    if (contentDocument) yield* documentsIn(contentDocument);
}

export interface Behind {
  /** The picture lies over the copy, which may be a new one. `areas` of the page scroll, or the same. */
  lay(areas?: readonly ScrollArea[]): void;
  /** The copy has changed. */
  update(): void;
  /** The copy is another page's from now on. The one that was stays as it lies: nobody sees it. */
  leave(): void;
  /** The copy is what the person sees again. */
  lift(): void;
}

export interface BehindOptions {
  copy(): Document | null;
  /** A scroller got another width, and was put where it shows what it did before. */
  moved(scroller: Element): void;
  /** Calls back once nobody waits for this browser. */
  calm(work: () => void): void;
}

export function createBehind({ copy, moved, calm }: BehindOptions): Behind {
  let areas: readonly ScrollArea[] = [];
  /** What each of them is here. */
  let scrollers = new Map<ScrollArea, Element>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** The picture lies over the copy. */
  let lies = false;

  const fit = () => {
    const document = copy();
    scrollers = new Map();
    if (!document) return;
    for (const one of documentsIn(document)) setRules(one, true);
    // What is around another first: the bars it gets move what is in it.
    for (const area of [...areas].reverse()) {
      const x = area.x + area.w / 2;
      for (const height of HEIGHTS) {
        const taken = new Set(scrollers.values());
        const found = scrollerAt(document, x, area.y + area.h * height, area, taken);
        if (found === null) continue;
        scrollers.set(area, found.scroller);
        const bars = barsOf(found, area);
        if (bars === null) break;
        setBars(found.scroller, bars);
        moved(found.scroller);
        break;
      }
    }
  };
  const forget = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const leave = () => {
    forget();
    lies = false;
    areas = [];
    scrollers = new Map();
  };
  return {
    lay(now = areas) {
      forget();
      lies = true;
      areas = now.filter(({ blind }) => !blind);
      fit();
    },
    update() {
      if (!lies) return;
      const document = copy();
      // The page says nothing of an area that another box has taken, as in another conversation, and
      // the sheets it adopts take the place of the rules here.
      const isAsBefore = document === null || isStill(document);
      if (isAsBefore && areas.every((area) => scrollers.get(area)?.isConnected)) return;
      const waiting = (timer ??= setTimeout(
        () =>
          calm(() => {
            if (timer !== waiting) return;
            timer = undefined;
            fit();
          }),
        LOOK_MS,
      ));
    },
    leave,
    lift() {
      leave();
      const document = copy();
      if (!document || !sheets.has(document)) return;
      for (const one of documentsIn(document)) {
        for (const scroller of one.querySelectorAll<HTMLElement>(`[${BAR}]`)) {
          setBars(scroller, null);
          moved(scroller);
        }
        setRules(one, false);
        // A line that the picture showed would else fade in again.
        for (const animation of one.getAnimations()) {
          const { effect, currentTime, playbackRate, playState } = animation;
          const left = Number(effect!.getComputedTiming().endTime) - Number(currentTime);
          if (playState === "running" && playbackRate > 0 && left <= LATE_MS) animation.finish();
        }
      }
    },
  };
}
