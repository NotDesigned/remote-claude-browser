/**
 * What the person reads stays where it is while the page changes above it.
 *
 * A long conversation loads older messages, and pictures get their size, above what is in sight. The
 * page keeps its place in the same frame, by scroll anchoring or by a virtual list that corrects its
 * position; here that correction would come later, or not at all while the person is scrolling. Where
 * the browser anchors by itself, it does so here too, and this does nothing.
 */

/** Heights in the scroller, from its top, where something in sight is looked for. */
const SIGHTS = [0.05, 0.12, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9];
/** A smaller shift is not seen, and correcting it would end the momentum of a scroll. */
export const SHIFT_PX = 2;

export interface Seen {
  element: Element;
  /** From the top of what `scroller` shows. */
  top: number;
}

/** Where a scroller's own top is in its window. */
export const topOf = (scroller: Element): number =>
  scroller === scroller.ownerDocument.scrollingElement ? 0 : scroller.getBoundingClientRect().top;

/** What is in sight in `scroller`, its document's own or an element, from its top on. */
export function inSight(scroller: Element): Seen[] {
  const doc = scroller.ownerDocument;
  const { clientHeight, clientWidth } = scroller;
  const from = topOf(scroller);
  const left = scroller === doc.scrollingElement ? 0 : scroller.getBoundingClientRect().left;
  return SIGHTS.flatMap((share) => {
    const element = doc.elementFromPoint(left + clientWidth / 2, from + clientHeight * share);
    if (element === null || element === scroller || !scroller.contains(element)) return [];
    const { top, height } = element.getBoundingClientRect();
    // One much taller than what is in sight can change above it as well.
    return height < 2 * clientHeight ? [{ element, top: top - from }] : [];
  });
}

/**
 * What the page's own browser keeps in place in `scroller` (CSS Scroll Anchoring): the first thing
 * that is wholly in sight, or the last one around where that would be.
 */
function anchorOf(scroller: Element): Seen[] {
  const from = topOf(scroller);
  const to = from + scroller.clientHeight;
  const view = scroller.ownerDocument.defaultView!;
  let anchor: Seen[] = [];
  for (let around: Element | undefined = scroller; around !== undefined;) {
    let inside: Element | undefined;
    for (const child of around.children) {
      const { top, bottom, height } = child.getBoundingClientRect();
      if (height === 0 || bottom <= from || top >= to) continue;
      if (/fixed|sticky/.test(view.getComputedStyle(child).position)) continue;
      anchor = [{ element: child, top: top - from }];
      if (top < from || bottom > to) inside = child;
      break;
    }
    around = inside;
  }
  return anchor;
}

/** Puts the first of what was seen that is still there back in its place. */
export function putBack(scroller: Element, seen: readonly Seen[]): void {
  // The page may have replaced some of it.
  const kept = seen.find(({ element }) => element.isConnected);
  if (kept === undefined) return;
  const shift = kept.element.getBoundingClientRect().top - topOf(scroller) - kept.top;
  if (Math.abs(shift) >= SHIFT_PX)
    scroller.scrollTo({ top: scroller.scrollTop + shift, behavior: "instant" });
}

/**
 * Notes what is in sight in `scroller` (its document's own, or an element). To be called again once
 * the page's changes are applied: puts it back in its place. At the end the page follows what is new,
 * and says so, and is not held there. With `asThePage` it is held as the page's browser holds it: at
 * the end too, and by the same element, or the two would end apart.
 */
export function holdSight(scroller: Element, asThePage = false): () => void {
  const nothing = () => {};
  const doc = scroller.ownerDocument;
  const view = doc.defaultView;
  if (view === null || !scroller.isConnected) return nothing;
  if (view.getComputedStyle(scroller).getPropertyValue("overflow-anchor") === "auto")
    return nothing;
  const { clientHeight, scrollHeight, scrollTop } = scroller;
  if (!asThePage && scrollHeight - clientHeight - scrollTop <= SHIFT_PX) return nothing;
  const seen = [...(asThePage ? anchorOf(scroller) : []), ...inSight(scroller)];
  return () => putBack(scroller, seen);
}

/** Whether it is scrolled as far as it goes, as a conversation is that follows what is new. */
export const atEnd = ({ clientHeight, scrollHeight, scrollTop }: Element): boolean =>
  scrollTop > 0 && scrollHeight - clientHeight - scrollTop <= SHIFT_PX;

/** The scrollers around what is in sight that are not at their top. */
export function scrolledInSight(doc: Document): Element[] {
  const { clientWidth, clientHeight } = doc.documentElement;
  const found = new Set<Element>();
  for (const share of [0.25, 0.5, 0.75]) {
    let element = doc.elementFromPoint(clientWidth * share, clientHeight / 2);
    for (; element !== null; element = element.parentElement)
      if (element.scrollTop > 0) found.add(element);
  }
  return [...found];
}
