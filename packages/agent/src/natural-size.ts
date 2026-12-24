/**
 * The natural size of the page's pictures, told before anything the page does once it is laid out
 * with it.
 *
 * A picture that says no size of its own takes its room once it has come, and the page keeps what
 * is being read in place by scrolling. The viewer's own copy comes at another moment: without the
 * size, what is read there would move for the page's scroll, and again for the picture
 * (viewer/src/natural-size.ts).
 *
 * No ResizeObserver says so, though it would in the very frame: where one is left with a change it
 * was not told of, the browser fires `error` on the page's window, whoever observes. What a page
 * makes of a picture's size in an observer of its own would do that. So each picture is asked when
 * its file has come, which is also how another `src`, `srcset`, `sizes` or `<source>` ends, and
 * those still on their way before every event that is sent: one that comes in parts has its room
 * long before all of it is here.
 */
import {
  EventType,
  IncrementalSource,
  NATURAL_SIZE,
  sizeOf,
  type PictureSizes,
  type eventWithTime,
} from "@mirror/protocol";
import {
  apply,
  mapDelete,
  mapForEach,
  mapGet,
  mapHas,
  mapSet,
  setAdd,
  setDelete,
  setForEach,
  setHas,
  weakMapGet,
  weakMapSet,
} from "./captured";
import { pageDom, unanchored } from "./in-sight";
import { mutationEvent } from "./mutation";

/** What this asks of the page around a picture; tests answer it themselves. */
export interface PictureDom {
  parent(element: Element): Element | null;
  /** It scrolls, and the page does not let the browser keep what is read in it in place. */
  unanchored(element: Element): boolean;
  /** Calls back once the page has had a frame. */
  nextFrame(then: () => void): void;
}

export interface NaturalSizes {
  /** The size to record a picture with, which is followed from then on. */
  record(picture: Node, id: number): string | null;
  /** To be called with each event before it is sent. */
  before(event: eventWithTime): void;
}

/** By index and through what the browser has at the start: the page sees nothing of this. */
export function followNaturalSizes(
  realm: Window & typeof globalThis,
  options: {
    nodeOf(id: number): Node | null;
    tell(event: eventWithTime): void;
    dom?: PictureDom;
  },
): NaturalSizes {
  const { nodeOf, tell, dom = { ...pageDom, unanchored } } = options;
  const getterOf = (name: string) =>
    Object.getOwnPropertyDescriptor(realm.HTMLImageElement.prototype, name)!.get!;
  const width = getterOf("naturalWidth");
  const height = getterOf("naturalHeight");
  const complete = getterOf("complete");
  const { addEventListener } = realm.EventTarget.prototype;

  const ids = new WeakMap<Node, number>();
  /** By id, the size each was last told to have. */
  const told = new Map<number, string | null>();
  /** Those whose file, or whose next one, is not all here. */
  const coming = new Set<number>();
  let changes: { id: number; attributes: { [NATURAL_SIZE]: string | null } }[] = [];
  let pictures: Element[] = [];

  const read = (picture: Node, id: number): string | null => {
    const size = sizeOf(apply(width, picture, []) as number, apply(height, picture, []) as number);
    const last = mapGet(told, id) ?? null;
    const here = apply(complete, picture, []) as boolean;
    if (here) setDelete(coming, id);
    else setAdd(coming, id);
    // The page shows the last one until all of the next is here.
    return here || last === null ? size : last;
  };

  const look = (id: number) => {
    const picture = nodeOf(id);
    if (picture === null) {
      mapDelete(told, id);
      setDelete(coming, id);
      return;
    }
    const size = read(picture, id);
    if (size === mapGet(told, id)) return;
    mapSet(told, id, size);
    changes[changes.length] = { id, attributes: { [NATURAL_SIZE]: size } };
    pictures[pictures.length] = picture as Element;
  };

  /** Whether the page itself moves what is read when one of them gets its room. */
  const moves = (of: Element[]): boolean => {
    const seen = new Set<Element>();
    for (let at = 0; at < of.length; at++) {
      let element = dom.parent(of[at]!);
      for (; element !== null && !setHas(seen, element); element = dom.parent(element)) {
        if (dom.unanchored(element)) return true;
        setAdd(seen, element);
      }
    }
    return false;
  };

  const send = () => {
    if (changes.length === 0) return;
    const event = mutationEvent({ attributes: changes });
    if (moves(pictures)) (event.data as PictureSizes).moves = true;
    changes = [];
    pictures = [];
    tell(event);
  };

  function onFile(this: Node) {
    look(weakMapGet(ids, this)!);
    setForEach(coming, look);
    send();
  }

  return {
    record(picture, id) {
      try {
        const size = read(picture, id);
        mapSet(told, id, size);
        weakMapSet(ids, picture, id);
        // Once for each, however often it is recorded.
        apply(addEventListener, picture, ["load", onFile, true]);
        apply(addEventListener, picture, ["error", onFile, true]);
        return size;
      } catch {
        return null; // Another element of that name.
      }
    },
    before(event) {
      if (event.type !== EventType.IncrementalSnapshot) return;
      const { data } = event;
      // Another `sizes` holds then, from the page's next frame on, which no event tells of.
      if (data.source === IncrementalSource.ViewportResize)
        dom.nextFrame(() => {
          mapForEach(told, (_size, id) => look(id));
          send();
        });
      // One without a `src` any more has no event either.
      if (data.source === IncrementalSource.Mutation)
        for (let at = 0; at < data.attributes.length; at++) {
          const { id } = data.attributes[at]!;
          if (mapHas(told, id)) look(id);
        }
      setForEach(coming, look);
      send();
    },
  };
}
