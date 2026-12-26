/**
 * Which of the page's popovers are open. No attribute changes when one opens, so each is recorded with
 * it, and followed from then on: the browser tells the element itself, wherever it is, by an event.
 */
import { POPOVER_OPEN, type eventWithTime } from "@mirror/protocol";
import { apply, setAdd, setDelete, setForEach, weakMapGet, weakMapSet } from "./captured";
import { mutationEvent } from "./mutation";

export interface PopoverFollower {
  /** Whether an element with the `popover` attribute, which is being recorded, is open. */
  isOpen(popover: Element, id: number): boolean;
  /**
   * To be called before anything else is told of the page. Only some time after one has opened does
   * the browser say so, and by then a list in it may have been scrolled to what is chosen there.
   */
  settle(): void;
}

export function followPopovers(
  realm: Window & typeof globalThis,
  tell: (event: eventWithTime) => void,
): PopoverFollower {
  const { addEventListener } = realm.EventTarget.prototype;
  const { matches } = realm.Element.prototype;
  /** The id of each, and whether it was open when that was last told. */
  const told = new WeakMap<Element, { id: number; open: boolean }>();
  /** Those of which the browser has said that they are about to change, and not yet that they have. */
  const changing = new Set<Element>();
  const isOpen = (popover: Element) => apply(matches, popover, [":popover-open"]) as boolean;

  const say = (popover: Element) => {
    const last = weakMapGet(told, popover)!;
    const open = isOpen(popover);
    if (open === last.open) return;
    last.open = open;
    const attributes = { [POPOVER_OPEN]: open ? "" : null };
    tell(mutationEvent({ attributes: [{ id: last.id, attributes }] }));
  };
  function onBeforeToggle(this: Element, event: Event) {
    setAdd(changing, this);
    // The page can call it off, and nothing more is said of it then.
    setTimeout(() => event.defaultPrevented && setDelete(changing, this));
  }
  function onToggle(this: Element) {
    setDelete(changing, this);
    say(this);
  }
  return {
    isOpen(popover, id) {
      const open = isOpen(popover);
      weakMapSet(told, popover, { id, open });
      // Once for each, however often it is recorded.
      apply(addEventListener, popover, ["beforetoggle", onBeforeToggle]);
      apply(addEventListener, popover, ["toggle", onToggle]);
      return open;
    },
    settle: () => setForEach(changing, say),
  };
}
