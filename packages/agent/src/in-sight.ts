/**
 * A change that adds thousands of nodes, as opening another conversation does, goes out in parts:
 * first what the page shows, then what lies far above and below it. The viewer shows the first part
 * while the rest is still being written out, sent and built.
 *
 * The rest are elements far from the view, each with all that is in it, the nearest first: a person
 * who scrolls away at once gets there no sooner. A node that stands before one still to come is given
 * the next one there that is not, so that a replay can follow each part as any other change. Each but
 * the last says where the page's scrollers are, how much scrolls in them and where what is still to
 * come has its place (PartScroller): the replay keeps that much room for it.
 *
 * What the page shows is only known once it has scrolled to where it opens the conversation. Many
 * pages do that before the change comes here; one that has not is given its next frame for it, and
 * all that the agent sends waits as long.
 *
 * Asking where things are makes the browser lay the page out, as it would for its next frame.
 */
import {
  EventType,
  IncrementalSource,
  type Gap,
  type PartOfChange,
  type PartScroller,
  type eventWithTime,
} from "@mirror/protocol";
import { apply, construct, weakMapGet, weakMapSet } from "./captured";

type Mutation = Extract<
  Extract<eventWithTime, { type: EventType.IncrementalSnapshot }>["data"],
  { source: IncrementalSource.Mutation }
>;
type Add = Mutation["adds"][number];

/** A smaller change goes out whole. */
export const MIN_ADDS = 1_000;
/** With less than this left for later, it is not worth a second part. */
const MIN_LATER = 500;
/** How many nodes a later part has, and up to twice as many where an element would be cut. */
export const PART_ADDS = 4_000;
/** Below this many nodes in it, it is cheaper to send an element than to ask where it is. */
const MIN_SUBTREE = 4;
/** An element in sight can have a scroller in it, with most of it far away; not one so small. */
const SMALL_SUBTREE = 200;
/** Where the page is asked what it shows: this many points across and down. */
const ACROSS = 8;
const DOWN = 12;
/** A page that is not shown has no frames: then this is how long everything waits for one. */
const NO_FRAME_MS = 100;

/** What this asks of the page; tests answer it themselves. */
export interface SightDom {
  /** Its box, in its window's viewport. */
  box(element: Element): { top: number; bottom: number; height: number };
  scrollTop(element: Element): number;
  scrollLeft(element: Element): number;
  scrollHeight(element: Element): number;
  clientHeight(element: Element): number;
  /** Whether what does not fit in it can be scrolled to. */
  scrolls(element: Element): boolean;
  parent(element: Element): Element | null;
  document(element: Element): Document;
  /** The height of its window, 0 without one. */
  viewHeight(document: Document): number;
  /** What scrolls when the document does. */
  rootScroller(document: Document): Element | null;
  /** What the page shows there, in shares of its window. */
  shown(across: number, down: number): Element | null;
  /** Calls back once the page has had a frame. */
  nextFrame(then: () => void): void;
}

/**
 * Reads through what the browser has at `name` when the agent starts: a page that wraps it later does
 * not see the agent ask.
 */
const native = <From, T, Args extends unknown[] = []>(owner: object | undefined, name: string) => {
  const found = owner && Object.getOwnPropertyDescriptor(owner, name);
  const read = (found?.get ?? found?.value) as (...args: Args) => T;
  return (of: From, ...args: Args): T => apply(read, of, args);
};
const ofElement = typeof Element === "undefined" ? undefined : Element.prototype;
const ofNode = typeof Node === "undefined" ? undefined : Node.prototype;
const ofDocument = typeof Document === "undefined" ? undefined : Document.prototype;
const ofStyle =
  typeof CSSStyleDeclaration === "undefined" ? undefined : CSSStyleDeclaration.prototype;
const windowOf = native<Document, Window | null>(ofDocument, "defaultView");
const heightOf = native<Window, number>(globalThis, "innerHeight");
const widthOf = native<Window, number>(globalThis, "innerWidth");
const rootOf = native<Document, Element | null>(ofDocument, "scrollingElement");
const bodyOf = native<Document, Element | null>(ofDocument, "body");
const documentOf = native<Element, Document>(ofNode, "ownerDocument");
const parentOf = native<Element, Element | null>(ofNode, "parentElement");
const styleOf = native<Window, CSSStyleDeclaration, [Element]>(globalThis, "getComputedStyle");
const valueOf = native<CSSStyleDeclaration, string, [string]>(ofStyle, "getPropertyValue");
const elementAt = native<Document, Element | null, [number, number]>(
  ofDocument,
  "elementFromPoint",
);
const NativeObserver = globalThis.IntersectionObserver;
const observe = native<IntersectionObserver, void, [Element]>(NativeObserver?.prototype, "observe");
const disconnect = native<IntersectionObserver, void>(NativeObserver?.prototype, "disconnect");
const setTimer = globalThis.setTimeout as (then: () => void, ms: number) => number;
const clearTimer = globalThis.clearTimeout as (timer: number) => void;

const computed = (element: Element, property: string): string | null => {
  const view = windowOf(documentOf(element));
  return view === null ? null : valueOf(styleOf(view, element), property);
};
const clips = (element: Element): boolean => {
  const overflow = computed(element, "overflow-y");
  return overflow !== null && overflow !== "visible" && overflow !== "clip";
};
export const pageDom: SightDom = {
  box: native<Element, DOMRect>(ofElement, "getBoundingClientRect"),
  scrollTop: native<Element, number>(ofElement, "scrollTop"),
  scrollLeft: native<Element, number>(ofElement, "scrollLeft"),
  scrollHeight: native<Element, number>(ofElement, "scrollHeight"),
  clientHeight: native<Element, number>(ofElement, "clientHeight"),
  scrolls(element) {
    const document = documentOf(element);
    if (element === rootOf(document)) return true;
    // The window takes over what the body says, unless the root element says something itself.
    if (element === bodyOf(document)) {
      const root = parentOf(element);
      if (root === null || !clips(root)) return false;
    }
    return clips(element);
  },
  parent: parentOf,
  document: documentOf,
  viewHeight: (document) => {
    const view = windowOf(document);
    return view === null ? 0 : heightOf(view);
  },
  rootScroller: rootOf,
  shown: (across, down) => elementAt(document, across * widthOf(window), down * heightOf(window)),
  // An observer's first answer comes at the end of a frame, after the page's own callbacks and
  // observers of sizes. Unlike a frame asked for, it takes no number that the page could miss.
  nextFrame(then) {
    let called = false;
    let observer: IntersectionObserver | null = null;
    const once = () => {
      if (called) return;
      called = true;
      if (observer !== null) disconnect(observer);
      apply(clearTimer, globalThis, [timer]);
      then();
    };
    const timer = apply(setTimer, globalThis, [once, NO_FRAME_MS]);
    try {
      observer = construct(NativeObserver, [once]);
      observe(observer, document.documentElement);
    } catch {
      // The timer is left.
    }
  },
};
/** Something that scrolls, where the page does not let the browser keep what is read in place. */
export const unanchored = (element: Element): boolean =>
  computed(element, "overflow-anchor") === "none" && pageDom.scrolls(element);
const Numbers = Int32Array;
const sort = Array.prototype.sort;
const GOES = -1;

export interface InSightOptions {
  nodeOf(id: number): Node | null;
  /** The recorder's id of a node, or a negative number. */
  idOf(node: Node): number;
  send(event: eventWithTime): void;
  /** Holds back all that is sent from now on. What it returns sends `first`, and then that. */
  hold(): (first: () => void) => void;
  dom?: SightDom;
}

/** Sends the page's events, a large change of them in its parts. */
export function createInSightFirst(options: InSightOptions): (event: eventWithTime) => void {
  const { send, dom = pageDom } = options;
  /** Where the page's last scroll event left a scroller. */
  const known = new WeakMap<Element, number>();
  /** Ends the wait for a frame. */
  let decide: (() => void) | null = null;

  const noteScroll = ({ type, data }: eventWithTime) => {
    if (type !== EventType.IncrementalSnapshot || data.source !== IncrementalSource.Scroll) return;
    const node = options.nodeOf(data.id);
    const scroller = node?.nodeType === 9 ? dom.rootScroller(node as Document) : node;
    if (scroller) weakMapSet(known, scroller as Element, data.y);
  };
  /** Whether the page has scrolled it, in the task of the change or since. */
  const moved = ({ scroller, added }: Scrolled): boolean => {
    const top = dom.scrollTop(scroller);
    if (added) return top > 0;
    const before = weakMapGet(known, scroller) ?? 0;
    // One with less in it than before is moved up to its end by the browser.
    return top !== before && !(top < before && atEnd(scroller, dom));
  };
  /** Whatever is odd about the page, its change has to go out: then whole. */
  const orWhole = <T>(from: () => T): T | null => {
    try {
      return from();
    } catch {
      return null;
    }
  };
  const cut = (event: eventWithTime) => orWhole(() => cutOf(event, options, dom));
  const sendCut = (event: eventWithTime, found: Cut | null) => {
    const parts = (found && orWhole(found.parts)) ?? [event];
    for (let at = 0; at < parts.length; at++) send(parts[at]!);
  };

  return (event) => {
    noteScroll(event);
    if (!isLarge(event)) return send(event);
    decide?.();
    const found = cut(event);
    let settled = true;
    if (found !== null)
      for (let at = 0; at < found.scrollers.length; at++) {
        const scrolled = found.scrollers[at]!;
        if ((scrolled.above || scrolled.below) && !moved(scrolled)) settled = false;
      }
    if (settled) return sendCut(event, found);
    const release = options.hold();
    const now = (decide = () => {
      if (decide !== now) return;
      decide = null;
      release(() => sendCut(event, cut(event)));
    });
    dom.nextFrame(now);
  };
}

const isLarge = (event: eventWithTime) =>
  event.type === EventType.IncrementalSnapshot &&
  event.data.source === IncrementalSource.Mutation &&
  event.data.adds.length >= MIN_ADDS;

interface Cut {
  /** What scrolls around the added nodes, or among them. */
  scrollers: Scrolled[];
  /** The change in the order its parts go out. */
  parts(): eventWithTime[];
}

interface Scrolled {
  scroller: Element;
  /** It is one of the added nodes. */
  added: boolean;
  /** Something above or below the view in it can wait. */
  above: boolean;
  below: boolean;
  /** Of what is in sight in it and goes first, what is nearest to its top. */
  seen: { id: number; top: number } | null;
}

/** One of the added elements that can wait, with all that is in it. */
interface Far {
  add: Add;
  /** 1 + twice the place of its scroller, and 1 more for below the view; 0 without one. */
  side: number;
  /** How far it is from the view. */
  distance: number;
  /** How many nodes it is, and how many come before them in the rest. */
  size: number;
  from: number;
  /** Its place in the order they go out, and what is there already that it stands before then. */
  order: number;
  nextId: number | null;
}

/** By index throughout: an iterator's methods, and an array's, are the page's to replace. */
function cutOf(event: eventWithTime, options: InSightOptions, dom: SightDom): Cut | null {
  const change = event.data as Mutation;
  const { adds } = change;
  let lowest = Infinity;
  let highest = 0;
  for (let at = 0; at < adds.length; at++) {
    const { id } = adds[at]!.node;
    if (id < lowest) lowest = id;
    if (id > highest) highest = id;
  }
  // By id from the lowest one on: new nodes have ids that follow each other.
  const range = highest - lowest + 1;
  const sizes = new Numbers(range);
  /** 1 for what the page shows something of, wherever its own place is. */
  const shows = new Numbers(range);
  const isAdded = (id: number | null): id is number =>
    id !== null && id >= lowest && id <= highest && sizes[id - lowest]! > 0;

  // A node comes after the one it stands in, so from the end each one's size is known.
  for (let at = adds.length - 1; at >= 0; at--) {
    const { node, parentId } = adds[at]!;
    const own = node.id - lowest;
    const size = (sizes[own]! += 1);
    // The rules in it are for all of the page.
    if ("tagName" in node && (node.tagName === "style" || node.tagName === "link")) shows[own] = 1;
    if (parentId < lowest || parentId > highest) continue;
    sizes[parentId - lowest]! += size;
    if (shows[own] === 1) shows[parentId - lowest] = 1;
  }
  // A box of its own can be in sight far from what is around it: a dialog, or what hangs over.
  for (let x = 0; x < ACROSS; x++)
    for (let y = 0; y < DOWN; y++) {
      let element = dom.shown((x + 0.5) / ACROSS, (y + 0.5) / DOWN);
      for (; element !== null; element = dom.parent(element)) {
        const id = options.idOf(element);
        if (!isAdded(id) || shows[id - lowest] === 1) break;
        shows[id - lowest] = 1;
      }
    }

  const scrollers: Scrolled[] = [];
  const scrolledOf = (scroller: Element): number => {
    for (let at = 0; at < scrollers.length; at++)
      if (scrollers[at]!.scroller === scroller) return at;
    scrollers[scrollers.length] = {
      scroller,
      added: isAdded(options.idOf(scroller)),
      above: false,
      below: false,
      seen: null,
    };
    return scrollers.length - 1;
  };
  /** The nearest scroller around what is in `parent` for which `is` holds, or -1. */
  const nearest = (is: (element: Element) => boolean) => {
    let last: Element | null = null;
    let found = -1;
    return (parent: Element | null): number => {
      if (parent === last) return found;
      last = parent;
      let scroller = parent;
      while (scroller !== null && !is(scroller)) scroller = dom.parent(scroller);
      return (found = scroller === null ? -1 : scrolledOf(scroller));
    };
  };
  const hasMoved = nearest((element) => dom.scrollTop(element) > 0);
  const hasMore = nearest(
    (element) => dom.scrollHeight(element) - dom.clientHeight(element) > 1 && dom.scrolls(element),
  );

  const far: Far[] = [];
  /** Whether it goes, with all of the `size` nodes in it; null when these may differ. */
  const goes = (element: Element, add: Add, size: number): boolean | null => {
    const { top, bottom, height } = dom.box(element);
    const view = dom.viewHeight(dom.document(element));
    // Without a box of its own, what is in it can be anywhere.
    if (height <= 0 || view <= 0) return null;
    const { id } = add.node;
    const below = top > 2 * view;
    if (below || bottom < -view) {
      if (shows[id - lowest] === 1) return null;
      const around = (below ? hasMore : hasMoved)(dom.parent(element));
      if (!below && around < 0) return true;
      const side = around < 0 ? 0 : 2 * around + (below ? 2 : 1);
      if (around >= 0) scrollers[around]![below ? "below" : "above"] = true;
      const distance = below ? top - view : -bottom;
      far[far.length] = { add, side, distance, size, from: 0, order: 0, nextId: null };
      return false;
    }
    if (size >= SMALL_SUBTREE || top < -view || bottom > 2 * view) return null;
    if (top >= 0 && top < view) {
      const scrolled = scrollers[hasMoved(dom.parent(element))];
      if (scrolled !== undefined && !(scrolled.seen && scrolled.seen.top <= top))
        scrolled.seen = { id, top };
    }
    return true;
  };
  /** 1 + the place among `far` of what it is or is in; GOES for what goes with all that is in it. */
  const inFar = new Numbers(range);
  let waiting = 0;
  for (let at = 0; at < adds.length; at++) {
    const add = adds[at]!;
    const { node, parentId } = add;
    const around = parentId >= lowest && parentId <= highest ? inFar[parentId - lowest]! : 0;
    const size = sizes[node.id - lowest]!;
    if (around === 0 && size >= MIN_SUBTREE) {
      const element = options.nodeOf(node.id) as Element | null;
      if (element?.nodeType !== 1) continue;
      const all = goes(element, add, size);
      inFar[node.id - lowest] = all === null ? 0 : all ? GOES : far.length;
      if (all === false) waiting += size;
      else if (dom.scrollTop(element) > 0) scrolledOf(element);
    } else inFar[node.id - lowest] = around;
  }
  if (waiting < MIN_LATER) return null;
  // Without it the replay could not find its place.
  for (let at = 0; at < scrollers.length; at++) {
    const { scroller, above, seen } = scrollers[at]!;
    if (above && seen === null && !atEnd(scroller, dom)) return null;
  }
  return { scrollers, parts: () => partsOf(event, inOrder(), scrollers, options, dom) };

  /** All of it in the order it goes out, with what each node stands before by then. */
  function inOrder(): Ordered {
    apply(sort, far, [(a: Far, b: Far) => a.distance - b.distance]);
    // From the last to go out on, each is taken from between its neighbours, which then stand side by
    // side: so they do in a replay until it comes.
    const next = new Numbers(range);
    const previous = new Numbers(range);
    for (let at = 0; at < adds.length; at++) {
      const { node, nextId } = adds[at]!;
      if (nextId === null) continue;
      next[node.id - lowest] = nextId;
      if (isAdded(nextId)) previous[nextId - lowest] = node.id;
    }
    const numbers = new Numbers(far.length + 1);
    for (let order = far.length - 1; order >= 0; order--) {
      const it = far[order]!;
      const { id } = it.add.node;
      const before = previous[id - lowest]!;
      const after = next[id - lowest]!;
      if (before > 0) next[before - lowest] = after;
      if (isAdded(after)) previous[after - lowest] = before;
      it.order = order;
      it.nextId = after || null;
      numbers[inFar[id - lowest]!] = order;
    }
    let from = 0;
    for (let order = 0; order < far.length; order++) {
      far[order]!.from = from;
      from += far[order]!.size;
    }
    const first: Add[] = [];
    const rest: Add[] = [];
    const filled = new Numbers(far.length);
    for (let at = 0; at < adds.length; at++) {
      const add = adds[at]!;
      const own = add.node.id - lowest;
      const nextId = next[own]! || null;
      const placed = nextId === add.nextId ? add : { ...add, nextId };
      if (inFar[own]! <= 0) first[first.length] = placed;
      else {
        const order = numbers[inFar[own]!]!;
        rest[far[order]!.from + filled[order]!] = placed;
        filled[order]! += 1;
      }
    }
    const farOf = (id: number | null): Far | null =>
      isAdded(id) && inFar[id - lowest]! > 0 ? far[numbers[inFar[id - lowest]!]!]! : null;
    // An odd change, with a node named twice or two that stand before the same one, goes whole.
    for (let order = 0; order < far.length; order++)
      if (filled[order] !== far[order]!.size) throw new Error("a node is there twice");
    for (let at = 0; at < adds.length; at++) {
      const { id } = adds[at]!.node;
      const beside = farOf(next[id - lowest]!);
      if (beside !== null && beside.order > (farOf(id)?.order ?? -1))
        throw new Error("a node stands before a later one");
    }
    return { first, rest, far, farOf };
  }
}

interface Ordered {
  first: Add[];
  /** All that waits, and the elements it is, in the order they go out. */
  rest: Add[];
  far: Far[];
  farOf(id: number | null): Far | null;
}

function partsOf(
  event: eventWithTime,
  { first, rest, far, farOf }: Ordered,
  scrollers: Scrolled[],
  options: InSightOptions,
  dom: SightDom,
): eventWithTime[] {
  const places: (PartScroller | null)[] = [];
  for (let at = 0; at < scrollers.length; at++) places[at] = placeOf(scrollers[at]!, options, dom);
  /** What there is to say of each scroller while the elements from `order` on are to come. */
  const stillToCome = (order: number): PartScroller[] => {
    const gaps: Gap[] = [];
    // The nearest on each side, which comes first, stands beside all that is further away.
    for (let at = order; at < far.length; at++) {
      const { add, side } = far[at]!;
      if (gaps[side] !== undefined) continue;
      let { nextId } = far[at]!;
      for (let next = farOf(nextId); next !== null && next.order >= order; next = farOf(nextId))
        nextId = next.nextId;
      gaps[side] = { parentId: add.parentId, nextId };
    }
    const more: PartScroller[] = [];
    for (let at = 0; at < scrollers.length; at++) {
      const place = places[at] ?? null;
      const above = gaps[2 * at + 1];
      const below = gaps[2 * at + 2];
      if (place !== null)
        more[more.length] = { ...place, ...(above && { above }), ...(below && { below }) };
    }
    return more;
  };

  const change = event.data as Mutation;
  const data = { ...change, adds: first, more: stillToCome(0) };
  const parts = [{ ...event, data } as eventWithTime];
  let order = 0;
  /** The end of the last of them taken, of which some can be left for the next part. */
  let taken = 0;
  for (let from = 0; from < rest.length;) {
    while (order < far.length && taken - from < PART_ADDS) {
      taken = far[order]!.from + far[order]!.size;
      order += 1;
    }
    const end = taken - from > 2 * PART_ADDS ? from + 2 * PART_ADDS : taken;
    const part: Add[] = [];
    for (let at = from; at < end; at++) part[at - from] = rest[at]!;
    const data: Mutation & PartOfChange = {
      source: IncrementalSource.Mutation,
      texts: [],
      attributes: [],
      removes: [],
      adds: part,
      ...(end < rest.length && { more: stillToCome(order) }),
    };
    parts[parts.length] = { ...event, data } as eventWithTime;
    from = end;
  }
  return parts;
}

const atEnd = (scroller: Element, dom: SightDom) =>
  dom.scrollHeight(scroller) - dom.clientHeight(scroller) - dom.scrollTop(scroller) <= 1;

/** Where a scroller is, as rrweb names it: a document's own scroller by the document. */
function placeOf(
  { scroller, above, seen }: Scrolled,
  { idOf }: InSightOptions,
  dom: SightDom,
): PartScroller | null {
  const document = dom.document(scroller);
  const whole = scroller === dom.rootScroller(document);
  const id = idOf(whole ? document : scroller);
  if (id < 0) return null;
  return {
    id,
    x: dom.scrollLeft(scroller),
    y: dom.scrollTop(scroller),
    height: dom.scrollHeight(scroller),
    ...(atEnd(scroller, dom) && { end: true as const }),
    ...(above &&
      seen !== null && {
        at: { id: seen.id, top: seen.top - (whole ? 0 : dom.box(scroller).top) },
      }),
  };
}
