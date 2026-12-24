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
const SHIFT_PX = 2;

/**
 * Notes what is in sight in `scroller` (its document's own, or an element). To be called again once
 * the page's changes are applied: puts it back in its place.
 *
 * `rest`: they are the rest of a change that came in parts, none of which is in sight. Then nothing
 * else says how far the scroller has to go, not even at its end, and the browser's own anchoring
 * would come as a scroll of the person's.
 */
export function holdSight(scroller: Element, rest = false): () => void {
  const nothing = () => {};
  const doc = scroller.ownerDocument;
  const view = doc.defaultView;
  if (view === null || !scroller.isConnected) return nothing;
  if (!rest && view.getComputedStyle(scroller).getPropertyValue("overflow-anchor") === "auto")
    return nothing;
  const { clientHeight, clientWidth, scrollHeight, scrollTop } = scroller;
  // At the end the page follows what is new, and says so.
  if (scrollHeight - clientHeight - scrollTop <= SHIFT_PX)
    return rest
      ? () => scroller.scrollTo({ top: scroller.scrollHeight, behavior: "instant" })
      : nothing;
  const box =
    scroller === doc.scrollingElement ? { left: 0, top: 0 } : scroller.getBoundingClientRect();
  const seen: { element: Element; top: number }[] = [];
  for (const share of SIGHTS) {
    const element = doc.elementFromPoint(
      box.left + clientWidth / 2,
      box.top + clientHeight * share,
    );
    if (element === null || element === scroller || !scroller.contains(element)) continue;
    const { top, height } = element.getBoundingClientRect();
    // One much taller than what is in sight can change above it as well.
    if (height < 2 * clientHeight) seen.push({ element, top });
  }
  return () => {
    // The page may have replaced some of it.
    const kept = seen.find(({ element }) => element.isConnected);
    if (kept === undefined) return;
    const shift = kept.element.getBoundingClientRect().top - kept.top;
    if (Math.abs(shift) >= SHIFT_PX)
      scroller.scrollTo({ top: scroller.scrollTop + shift, behavior: "instant" });
  };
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
