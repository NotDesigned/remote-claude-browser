/**
 * Page mode's copy of the page while a picture lies over it.
 *
 * What scrolls in it is as wide as in the page itself. The page in a picture is zoomed, which leaves its
 * scrollbars half as wide, and those of a phone or a Mac take no room at all. So the text beside one
 * would be a few pixels aside here, or broken into other lines, and nothing of the copy could stand for
 * the picture. Nobody sees the copy's bars there: a border as wide as the page's takes the place of each.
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

const BAR = "data-mirror-bar";
const WIDTH = "--mirror-bar";
/** Nor is the browser to move what is held in its place here. Safari had no scrollbar-width before 18.2. */
const RULES = `
  [${BAR}] {
    border-right: var(${WIDTH}) solid transparent !important;
    scrollbar-width: none !important;
    overflow-anchor: none !important;
  }
  [${BAR}]::-webkit-scrollbar { display: none !important; }
  *, *::before, *::after {
    animation-duration: 0s !important;
    animation-delay: 0s !important;
    transition: none !important;
  }`;
const sheets = new WeakMap<Document, CSSStyleSheet>();
const setRules = (document: Document, on: boolean) => {
  let sheet = sheets.get(document);
  if (on && sheet === undefined) {
    sheet = new (document.defaultView as Window & typeof globalThis).CSSStyleSheet();
    sheet.replaceSync(RULES);
    sheets.set(document, sheet);
  }
  // The page's own come and go.
  const { adoptedStyleSheets: all } = document;
  if (sheet !== undefined && all.includes(sheet) !== on)
    document.adoptedStyleSheets = on ? [...all, sheet] : all.filter((one) => one !== sheet);
};

const near = (a: number, b: number, by = ROUNDING_PX) => Math.abs(a - b) <= by;

/** Something of the copy that scrolls, and where its document begins. */
interface Found {
  scroller: HTMLElement;
  left: number;
  top: number;
}

/** The innermost that has the area's box, a scrollbar aside, of those that scroll up and down there. */
export function scrollerAt(
  document: Document,
  x: number,
  y: number,
  area: ScrollArea,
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
  const fits = (scroller: Element, x: number, y: number) =>
    near(x, area.x) &&
    near(y, area.y) &&
    near(scroller.clientWidth, area.w, MOST_PX) &&
    near(scroller.clientHeight, area.h, MOST_PX);
  for (; hit !== null && hit !== root && hit !== within.documentElement; hit = hit.parentElement) {
    if (hit.scrollHeight - hit.clientHeight <= 1) continue;
    if (!/auto|scroll/.test(view.getComputedStyle(hit).overflowY)) continue;
    const box = hit.getBoundingClientRect();
    if (fits(hit, left + box.left + hit.clientLeft, top + box.top + hit.clientTop))
      return { scroller: hit as HTMLElement, left, top };
  }
  return root && fits(root, left, top) ? { scroller: root, left, top } : null;
}

/** How wide the page's bar is; null where the copy leaves as much beside it already. */
function barOf({ scroller, left }: Found, area: ScrollArea): number | null {
  const document = scroller.ownerDocument;
  const view = document.defaultView!;
  const box = scroller.getBoundingClientRect();
  const end = area.x + area.w - left;
  const border = parseFloat(view.getComputedStyle(scroller).borderRightWidth);
  const isRoot = scroller === document.scrollingElement;
  const inner = isRoot ? box.right - border : box.left + scroller.clientLeft + scroller.clientWidth;
  if (near(inner, end)) return null;
  // One with a border of its own keeps that.
  if (border > 0 && !scroller.hasAttribute(BAR)) return null;
  const bar = (isRoot ? view.innerWidth : box.right) - end;
  return bar >= 0 && bar <= MOST_PX ? bar : null;
}

/** `moved`: the scroller was put where it shows what it did before. */
type Moved = (scroller: Element) => void;

function setBar(scroller: HTMLElement, bar: number | null, moved: Moved) {
  const end = atEnd(scroller);
  const seen = inSight(scroller);
  if (bar === null) {
    scroller.removeAttribute(BAR);
    scroller.style.removeProperty(WIDTH);
  } else {
    scroller.style.setProperty(WIDTH, `${bar}px`);
    scroller.setAttribute(BAR, "");
  }
  if (end) scroller.scrollTop = scroller.scrollHeight;
  else putBack(scroller, seen);
  moved(scroller);
}

/** The documents of the copy, the page's own first. */
function* documentsIn(document: Document): Generator<Document> {
  yield document;
  for (const { contentDocument } of document.querySelectorAll("iframe"))
    if (contentDocument) yield* documentsIn(contentDocument);
}

/** The picture lies over the copy, and `areas` of the page scroll. To be called again as either changes. */
export function layBehind(document: Document, areas: readonly ScrollArea[], moved: Moved) {
  for (const one of documentsIn(document)) setRules(one, true);
  for (const area of areas) {
    if (area.blind) continue;
    const x = area.x + area.w / 2;
    for (const height of HEIGHTS) {
      const found = scrollerAt(document, x, area.y + area.h * height, area);
      if (found === null) continue;
      const bar = barOf(found, area);
      if (bar !== null) setBar(found.scroller, bar, moved);
      break;
    }
  }
}

/** The copy is what the person sees again. */
export function bringForward(document: Document, moved: Moved) {
  for (const one of documentsIn(document)) {
    for (const scroller of one.querySelectorAll<HTMLElement>(`[${BAR}]`))
      setBar(scroller, null, moved);
    setRules(one, false);
  }
}
