/**
 * A change that adds thousands of nodes, as opening another conversation does, goes out in parts:
 * first all that decides what is in sight, then what lies far above and below it. The viewer shows
 * the first part while the rest is still being written out, sent and built.
 *
 * The parts are cut from rrweb's one change and keep its order, in which a node comes after what it
 * stands in and before. So the rest needs nothing new, and a node of the first part that stands
 * before one of the rest is given the next one there that is not. What is above the view may wait
 * only while its scroller is at its end: only there does the replay know its place without it, by
 * the scroll event that goes out with the first part (the page's own comes a frame later).
 *
 * Asking where things are makes the browser lay the page out, as it would for its next frame.
 */
import {
  EventType,
  IncrementalSource,
  type PartOfChange,
  type ScrollAtEnd,
  type eventWithTime,
} from "@mirror/protocol";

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
  /** The height of its window. */
  viewHeight(element: Element): number;
  scrollTop(element: Element): number;
  scrollLeft(element: Element): number;
  scrollHeight(element: Element): number;
  clientHeight(element: Element): number;
  parent(element: Element): Element | null;
}

/** Taken when the agent starts: a page that wraps them later does not see the agent ask. */
const native = <T>(name: string) => {
  const descriptor =
    typeof Element === "undefined"
      ? undefined
      : Object.getOwnPropertyDescriptor(Element.prototype, name);
  const read = (descriptor?.get ?? descriptor?.value) as () => T;
  const { apply } = Reflect;
  return (element: Element): T => apply(read, element, []);
};
const pageDom: SightDom = {
  box: native<DOMRect>("getBoundingClientRect"),
  viewHeight: (element) => element.ownerDocument.defaultView?.innerHeight ?? 0,
  scrollTop: native<number>("scrollTop"),
  scrollLeft: native<number>("scrollLeft"),
  scrollHeight: native<number>("scrollHeight"),
  clientHeight: native<number>("clientHeight"),
  parent: (element) => element.parentElement,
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
    const scroll = scrollOf(scrollers[at]!, event.timestamp, options);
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
  /** The scrollers whose place goes out with the first part. */
  scrollers: Element[];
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

  const scrollers: Element[] = [];
  const note = (scroller: Element) => {
    for (let at = 0; at < scrollers.length; at++) if (scrollers[at] === scroller) return;
    scrollers[scrollers.length] = scroller;
  };
  let lastParent: Element | null = null;
  let lastMayWait = false;
  /** Whether what is above the view in `parent` can wait: the scroller it is in is at its end. */
  const mayWaitAbove = (parent: Element) => {
    if (parent === lastParent) return lastMayWait;
    lastParent = parent;
    let scroller: Element | null = parent;
    while (scroller !== null && dom.scrollTop(scroller) <= 0) scroller = dom.parent(scroller);
    lastMayWait = scroller !== null && atEnd(scroller, dom);
    if (scroller !== null && lastMayWait) note(scroller);
    return lastMayWait;
  };
  /** Whether it can wait, or goes, with the `size` nodes in it; null when these may differ. */
  const canWait = (element: Element, size: number): boolean | null => {
    const { top, bottom, height } = dom.box(element);
    const view = dom.viewHeight(element);
    // Without a box of its own, what is in it can be anywhere.
    if (height <= 0 || view <= 0) return null;
    if (top > 2 * view) return true;
    if (bottom < -view) {
      const parent = dom.parent(element);
      return parent !== null && mayWaitAbove(parent);
    }
    return size < SMALL_SUBTREE && top >= -view && bottom <= 2 * view ? false : null;
  };

  let count = 0;
  for (let at = 0; at < adds.length; at++) {
    const { node, parentId } = adds[at]!;
    const around = parentId >= lowest && parentId <= highest ? later[parentId - lowest]! : 0;
    let waits: boolean | null = around === 0 ? null : around !== GOES;
    const size = sizes[node.id - lowest]!;
    if (waits === null && size >= MIN_SUBTREE) {
      const element = nodeOf(node.id) as Element | null;
      if (element?.nodeType === 1) {
        waits = canWait(element, size);
        if (waits !== true && dom.scrollTop(element) > 0) note(element);
      }
    }
    if (waits === true) count += 1;
    if (waits !== null) later[node.id - lowest] = waits ? at + 1 : GOES;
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
  scroller: Element,
  timestamp: number,
  { idOf, dom = pageDom }: InSightOptions,
): eventWithTime | null {
  const document = scroller.ownerDocument;
  const id = idOf(scroller === document.scrollingElement ? document : scroller);
  if (id < 0) return null;
  const end: ScrollAtEnd = atEnd(scroller, dom) ? { end: true } : {};
  const { scrollLeft: x, scrollTop: y } = dom;
  return {
    type: EventType.IncrementalSnapshot,
    timestamp,
    data: { source: IncrementalSource.Scroll, id, x: x(scroller), y: y(scroller), ...end },
  };
}
