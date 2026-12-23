/**
 * A change that adds thousands of nodes, as opening another conversation does, goes out in parts:
 * first all that decides what is in sight, then what lies far above and below it. The viewer shows
 * the first part while the rest is still being written out, sent and built.
 *
 * The parts are cut from rrweb's one change and keep its order, in which a node comes after what it
 * stands in and before. So the rest needs nothing new, and a node of the first part that stands
 * before one of the rest is given the next one there that is not. With what is above the view still to
 * come, the page's scroll position is no place in the replay: the scroll event that goes out with
 * the first part says that the scroller is at its end, or where something in sight is.
 *
 * Asking where things are makes the browser lay the page out, as it would for its next frame.
 */
import {
  EventType,
  IncrementalSource,
  type PartOfChange,
  type ScrollPlace,
  type eventWithTime,
} from "@mirror/protocol";
import { apply } from "./captured";

type Mutation = Extract<
  Extract<eventWithTime, { type: EventType.IncrementalSnapshot }>["data"],
  { source: IncrementalSource.Mutation }
>;
type Add = Mutation["adds"][number];

/** A smaller change goes out whole. */
export const MIN_ADDS = 1_000;
/** With less than this left for later, it is not worth a second part. */
const MIN_LATER = 500;
/** How many nodes a later part has. */
export const PART_ADDS = 4_000;
/** Below this many nodes in it, it is cheaper to send an element than to ask where it is. */
const MIN_SUBTREE = 4;
/** An element in sight can have a scroller in it, with most of it far away; not one so small. */
const SMALL_SUBTREE = 200;

/** What this asks of the page; tests answer it themselves. */
export interface SightDom {
  /** Its box, in its window's viewport. */
  box(element: Element): { top: number; bottom: number; height: number };
  scrollTop(element: Element): number;
  scrollLeft(element: Element): number;
  scrollHeight(element: Element): number;
  clientHeight(element: Element): number;
  parent(element: Element): Element | null;
  document(element: Element): Document;
  /** The height of its window, 0 without one. */
  viewHeight(document: Document): number;
  /** What scrolls when the document does. */
  rootScroller(document: Document): Element | null;
}

/**
 * Reads through what the browser has at `name` when the agent starts: a page that wraps it later does
 * not see the agent ask.
 */
const native = <From, T>(owner: object | undefined, name: string) => {
  const found = owner && Object.getOwnPropertyDescriptor(owner, name);
  const read = (found?.get ?? found?.value) as () => T;
  return (of: From): T => apply(read, of, []);
};
const ofElement = typeof Element === "undefined" ? undefined : Element.prototype;
const ofNode = typeof Node === "undefined" ? undefined : Node.prototype;
const ofDocument = typeof Document === "undefined" ? undefined : Document.prototype;
const windowOf = native<Document, Window | null>(ofDocument, "defaultView");
const heightOf = native<Window, number>(globalThis, "innerHeight");
const pageDom: SightDom = {
  box: native<Element, DOMRect>(ofElement, "getBoundingClientRect"),
  scrollTop: native<Element, number>(ofElement, "scrollTop"),
  scrollLeft: native<Element, number>(ofElement, "scrollLeft"),
  scrollHeight: native<Element, number>(ofElement, "scrollHeight"),
  clientHeight: native<Element, number>(ofElement, "clientHeight"),
  parent: native<Element, Element | null>(ofNode, "parentElement"),
  document: native<Element, Document>(ofNode, "ownerDocument"),
  viewHeight: (document) => {
    const view = windowOf(document);
    return view === null ? 0 : heightOf(view);
  },
  rootScroller: native<Document, Element | null>(ofDocument, "scrollingElement"),
};
const Sizes = Int32Array;
const GOES = -1;

export interface InSightOptions {
  nodeOf(id: number): Node | null;
  /** The recorder's id of a node, or a negative number. */
  idOf(node: Node): number;
  dom?: SightDom;
}

/** `event`, or its parts in the order they go out, with the scroll events between them. */
export function inSightFirst(event: eventWithTime, options: InSightOptions): eventWithTime[] {
  try {
    return partsOf(event, options);
  } catch {
    // Whatever is odd about the page, its change has to go out.
    return [event];
  }
}

function partsOf(event: eventWithTime, options: InSightOptions): eventWithTime[] {
  if (event.type !== EventType.IncrementalSnapshot) return [event];
  if (event.data.source !== IncrementalSource.Mutation) return [event];
  const change = event.data;
  const { adds } = change;
  if (adds.length < MIN_ADDS) return [event];
  const { waits, count, scrollers } = findLater(adds, options);
  if (count < MIN_LATER) return [event];

  // By index throughout: an iterator's methods, and an array's, are the page's to replace.
  const first: Add[] = [];
  const rest: Add[] = [];
  for (let at = 0; at < adds.length; at++) {
    const add = adds[at]!;
    if (waits(add.node.id) !== null) {
      rest[rest.length] = add;
      continue;
    }
    let next = add;
    for (let later = waits(next.nextId); later !== null; later = waits(next.nextId)) next = later;
    first[first.length] = next === add ? add : { ...add, nextId: next.nextId };
  }

  const more: PartOfChange = { more: true };
  const parts: eventWithTime[] = [{ ...event, data: { ...change, ...more, adds: first } }];
  for (let at = 0; at < scrollers.length; at++) {
    const scrolled = scrollers[at]!;
    // What the page did not add, and has all of its content above the view there, is where it was.
    if (!scrolled.added && !scrolled.waitsAbove) continue;
    const scroll = scrollOf(scrolled, event.timestamp, options.idOf, options.dom);
    if (scroll !== null) parts[parts.length] = scroll;
  }
  for (let from = 0; from < rest.length; from += PART_ADDS) {
    const part: Add[] = [];
    const end = Math.min(rest.length, from + PART_ADDS);
    for (let at = from; at < end; at++) part[part.length] = rest[at]!;
    const data: Mutation = {
      source: IncrementalSource.Mutation,
      texts: [],
      attributes: [],
      removes: [],
      adds: part,
    };
    parts[parts.length] = { ...event, data: end < rest.length ? { ...data, ...more } : data };
  }
  return parts;
}

interface Later {
  /** The add of node `id`, if it can wait. */
  waits(id: number | null): Add | null;
  count: number;
  /** What is scrolled around the added nodes, or among them. */
  scrollers: Scrolled[];
}

interface Scrolled {
  scroller: Element;
  /** It is one of the added nodes. */
  added: boolean;
  /** Something above the view in it can wait. */
  waitsAbove: boolean;
  /** Of what is in sight in it and goes first, what is nearest to its top. */
  seen: { id: number; top: number } | null;
}

function findLater(adds: Add[], { nodeOf, dom = pageDom }: InSightOptions): Later {
  let lowest = Infinity;
  let highest = 0;
  for (let at = 0; at < adds.length; at++) {
    const { id } = adds[at]!.node;
    if (id < lowest) lowest = id;
    if (id > highest) highest = id;
  }
  // By id from the lowest one on: new nodes have ids that follow each other.
  const sizes = new Sizes(highest - lowest + 1);
  /** 1 + the place among `adds` of what can wait; GOES for what goes first with all that is in it. */
  const later = new Sizes(highest - lowest + 1);
  // A node comes after the one it stands in, so from the end each one's size is known.
  for (let at = adds.length - 1; at >= 0; at--) {
    const { node, parentId } = adds[at]!;
    const size = (sizes[node.id - lowest]! += 1);
    if (parentId >= lowest && parentId <= highest) sizes[parentId - lowest]! += size;
  }

  const scrollers: Scrolled[] = [];
  const scrolledOf = (scroller: Element): Scrolled => {
    for (let at = 0; at < scrollers.length; at++)
      if (scrollers[at]!.scroller === scroller) return scrollers[at]!;
    return (scrollers[scrollers.length] = {
      scroller,
      added: false,
      waitsAbove: false,
      seen: null,
    });
  };
  let lastParent: Element | null = null;
  let lastAround: Scrolled | null = null;
  /** The scroller that what is in `parent` moves with, if it has moved. */
  const around = (parent: Element | null): Scrolled | null => {
    if (parent === lastParent) return lastAround;
    lastParent = parent;
    let scroller = parent;
    while (scroller !== null && dom.scrollTop(scroller) <= 0) scroller = dom.parent(scroller);
    return (lastAround = scroller && scrolledOf(scroller));
  };
  /** Whether it can wait, or goes, with the `size` nodes in it; null when these may differ. */
  const canWait = (element: Element, id: number, size: number): boolean | null => {
    const { top, bottom, height } = dom.box(element);
    const view = dom.viewHeight(dom.document(element));
    // Without a box of its own, what is in it can be anywhere.
    if (height <= 0 || view <= 0) return null;
    if (top > 2 * view) return true;
    if (bottom < -view) {
      const scrolled = around(dom.parent(element));
      if (scrolled !== null) scrolled.waitsAbove = true;
      return scrolled !== null;
    }
    if (size >= SMALL_SUBTREE || top < -view || bottom > 2 * view) return null;
    if (top >= 0 && top < view) {
      const scrolled = around(dom.parent(element));
      if (scrolled !== null && !(scrolled.seen && scrolled.seen.top <= top))
        scrolled.seen = { id, top };
    }
    return false;
  };

  let count = 0;
  for (let at = 0; at < adds.length; at++) {
    const { node, parentId } = adds[at]!;
    const above = parentId >= lowest && parentId <= highest ? later[parentId - lowest]! : 0;
    let waits: boolean | null = above === 0 ? null : above !== GOES;
    const size = sizes[node.id - lowest]!;
    if (waits === null && size >= MIN_SUBTREE) {
      const element = nodeOf(node.id) as Element | null;
      if (element?.nodeType === 1) {
        waits = canWait(element, node.id, size);
        if (waits !== true && dom.scrollTop(element) > 0) scrolledOf(element).added = true;
      }
    }
    if (waits === true) count += 1;
    if (waits !== null) later[node.id - lowest] = waits ? at + 1 : GOES;
  }
  // Without it the replay could not find its place.
  for (let at = 0; at < scrollers.length; at++) {
    const { scroller, waitsAbove, seen } = scrollers[at]!;
    if (waitsAbove && seen === null && !atEnd(scroller, dom)) count = 0;
  }
  return {
    waits: (id) => {
      const at = id === null || id < lowest || id > highest ? 0 : later[id - lowest]!;
      return at > 0 ? adds[at - 1]! : null;
    },
    count,
    scrollers,
  };
}

const atEnd = (scroller: Element, dom: SightDom) =>
  dom.scrollHeight(scroller) - dom.clientHeight(scroller) - dom.scrollTop(scroller) <= 1;

/** Where a scroller is, as rrweb reports it: a document's own scroller by the document's id. */
function scrollOf(
  { scroller, waitsAbove, seen }: Scrolled,
  timestamp: number,
  idOf: InSightOptions["idOf"],
  dom = pageDom,
): eventWithTime | null {
  const document = dom.document(scroller);
  const whole = scroller === dom.rootScroller(document);
  const id = idOf(whole ? document : scroller);
  if (id < 0) return null;
  const place: ScrollPlace = {};
  if (atEnd(scroller, dom)) place.end = true;
  else if (waitsAbove && seen !== null)
    place.at = { id: seen.id, top: seen.top - (whole ? 0 : dom.box(scroller).top) };
  const { scrollLeft: x, scrollTop: y } = dom;
  return {
    type: EventType.IncrementalSnapshot,
    timestamp,
    data: { source: IncrementalSource.Scroll, id, x: x(scroller), y: y(scroller), ...place },
  };
}
