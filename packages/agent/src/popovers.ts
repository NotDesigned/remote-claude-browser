/**
 * Which of the page's popovers are open. No attribute changes when one opens, so each is recorded with
 * it, and followed from then on: the browser tells the element itself, wherever it is, by an event.
 */
import { POPOVER_OPEN, type eventWithTime } from "@mirror/protocol";
import { apply, weakMapGet, weakMapSet } from "./captured";
import { mutationEvent } from "./mutation";

/** What it returns says of an element with the `popover` attribute whether it is open. */
export function followPopovers(
  realm: Window & typeof globalThis,
  tell: (event: eventWithTime) => void,
): (popover: Element, id: number) => boolean {
  const { addEventListener } = realm.EventTarget.prototype;
  const { matches } = realm.Element.prototype;
  const ids = new WeakMap<Element, number>();
  const isOpen = (popover: Element) => apply(matches, popover, [":popover-open"]) as boolean;

  function onToggle(this: Element) {
    const id = weakMapGet(ids, this)!;
    const attributes = { [POPOVER_OPEN]: isOpen(this) ? "" : null };
    tell(mutationEvent({ attributes: [{ id, attributes }] }));
  }
  return (popover, id) => {
    weakMapSet(ids, popover, id);
    // Once for each, however often it is recorded.
    apply(addEventListener, popover, ["toggle", onToggle]);
    return isOpen(popover);
  };
}
