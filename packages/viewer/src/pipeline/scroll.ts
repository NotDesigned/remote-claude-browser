/**
 * The person's scrolls and the page's.
 *
 * A scroll here goes to the page at once, as a position, and the page reports it back a round trip
 * later, with the positions it passed on its way. Those reports are the person's own scroll and move
 * nothing here (`awaited`). Any other position is the page's own scroll: it is put in place at once,
 * or, while the person is scrolling, once they have stopped. Where they type, it waits for the page to
 * have that.
 *
 * Window scroll is nodeId 0; iframes have their own scrollers.
 */
import {
  EventType,
  IncrementalSource,
  type eventWithTime,
  type ScrollAtEnd,
  type TabId,
  type Up,
} from "@mirror/protocol";
import type { Replayer } from "@rrweb/replay";
import { isElement } from "../input/pointer";
import type { PipelineCtx, Stage } from "./index";

interface Position {
  x: number;
  y: number;
}

interface UserScrollState {
  tab: TabId;
  lastLocalTs: number;
  lastSentTs: number;
  pending: Position | null;
  timer: ReturnType<typeof setTimeout> | null;
}

/** What was sent to a scroller of the page, and where the page was before. */
interface Awaited {
  tab: TabId;
  last: Position;
  /** All of it lies between these, and so does what the page passes on its way to the last. */
  from: Position;
  to: Position;
  /** When the last one was sent; null once the page has reported that it is there. */
  sentAt: number | null;
}

interface PendingServerSnap extends Position {
  timer: ReturnType<typeof setTimeout>;
}

/** A scroller's position goes upstream at most this often. */
const THROTTLE_MS = 100;
/** The page's own scrolls of a scroller are held off this long after the person scrolled it. */
const SUPPRESS_MS = 500;
/** Momentum scrolls in every frame: after this long without, it is over. */
const GLIDE_GAP_MS = 100;
/** What is typed there is looked at again this soon, to see whether the page has it. */
const TYPED_MS = 50;
/** A position sent and not reported back by then never will be: the page had not to move for it. */
const AWAIT_MS = 3_000;
/** Browser/scaling/anchoring differences below this distance are the same semantic position. */
export const SCROLL_MATCH_EPSILON_PX = 3;
/** How long the scroll event of a position written here may take to come. */
const WRITTEN_MS = 2_000;

/** Further down than any page goes, which stops it at its end. */
const PAST_END_PX = 10_000_000;

export interface ScrollFilter extends Stage {
  localScroll(tab: TabId, nodeId: number, x: number, y: number): void;
  /**
   * Replay itself moved this scroller (putting a rebuilt document back where the page has it, or
   * what is in sight back in its place): the native scroll event on its way is not the person's.
   */
  expectReplayScroll(nodeId: number, x: number, y: number): void;
  /**
   * As `expectReplayScroll`, to what the page shows at `top`: laid out otherwise here, it is further up
   * or down, and so is what is near it, until the person scrolls here.
   */
  matched(nodeId: number, here: { x: number; y: number }, top: number): void;
  /** The page's changes left the scroller at another position here, which is nobody's scroll. */
  kept(tab: TabId, nodeId: number, x: number, y: number): void;
  /**
   * The page's scroller was moved for something out of sight here (scrolledFor), and is to go back to
   * where the person has it: what it reports until it is there moves nothing.
   */
  back(tab: TabId, nodeId: number): void;
  /** Puts the scroller where the page has it, unless the person's own scroll is on its way there. */
  toPage(tab: TabId, nodeId: number): void;
  /** The replay got its new size before the page did, and kept the scroller at its end. */
  keptEnd(tab: TabId, nodeId: number): void;
  /**
   * The page has that size too. One that does not keep to its end by itself is still where it was,
   * with everything in sight here further down there: it goes to its end as well.
   */
  pageResized(tab: TabId): void;
  /** rrweb names a document's own scroller by the document, the wire by `nodeId`. */
  registerDocumentScroll(eventNodeId: number, nodeId: number): () => void;
  /** Something of the tab's page is still moving from the person's scroll. */
  gliding(tab: TabId): boolean;
  /** The scrollers of the tab's page that have moved. */
  scrollers(tab: TabId): number[];
  /** The one of them that the person scrolled last. */
  scrolled(tab: TabId): number | null;
  /** `samePage`: the page in view is built anew, with the node ids it had. */
  reset(samePage?: boolean): void;
}

export interface ScrollFilterOptions {
  send(message: Extract<Up, { t: "scroll" }>): void;
  now?: () => number;
  setTimer?: typeof setTimeout;
  clearTimer?: typeof clearTimeout;
  /** Where a scroller of the page in view is now, if known. */
  position?(nodeId: number): Position | null;
  /** How far down that scroller goes here. */
  end?(nodeId: number): number | null;
  /**
   * The person types into the field that the scroller shows, and the page has not all of that yet: its
   * scroll is one for an earlier line, and the browser here keeps the caret in sight by itself.
   */
  typing?(nodeId: number): boolean;
  /** Puts a scroller of the page in view there, without an animation; false when there is none. */
  place(nodeId: number, x: number, y: number): boolean;
}

export function createScrollFilter(options: ScrollFilterOptions): ScrollFilter {
  const now = options.now ?? Date.now;
  const schedule = options.setTimer ?? setTimeout;
  const cancel = options.clearTimer ?? clearTimeout;
  const userScrolling = new Map<number, UserScrollState>();
  const awaited = new Map<number, Awaited>();
  /** Where replay put a scroller, whose scroll event is still to come. */
  const written = new Map<number, Position & { until: number }>();
  const documentScrollNodes = new Map<number, { nodeId: number; token: object }>();
  const pendingServerSnaps = new Map<number, PendingServerSnap>();
  /** How much further down a scroller has here what the page has at a position. */
  const apart = new Map<number, number>();
  /** Scrollers kept at their end here that the page is still to be told of. */
  const keptEnds = new Map<number, TabId>();
  let scrolled: { tab: TabId; nodeId: number } | null = null;

  const near = (a: Position, x: number, y: number) =>
    Math.abs(a.x - x) <= SCROLL_MATCH_EPSILON_PX && Math.abs(a.y - y) <= SCROLL_MATCH_EPSILON_PX;

  /**
   * The page is at `at`, or on its way to `last`, sent at `sentAt`: from where it was, it passes what
   * lies between.
   */
  const pageAt = (
    tab: TabId,
    nodeId: number,
    at: Position,
    sentAt: number | null = null,
    last = at,
  ) => {
    const before = sentAt === null ? undefined : awaited.get(nodeId);
    // Not known yet, it may pass anything on its way.
    const known =
      sentAt === null
        ? [at]
        : before?.tab === tab
          ? [at, before.from, before.to]
          : [
              { x: -Infinity, y: -Infinity },
              { x: Infinity, y: Infinity },
            ];
    const [xs, ys] = [known.map(({ x }) => x), known.map(({ y }) => y)];
    const from = { x: Math.min(...xs), y: Math.min(...ys) };
    const to = { x: Math.max(...xs), y: Math.max(...ys) };
    awaited.set(nodeId, { tab, last, from, to, sentAt });
  };

  const awaits = (tab: TabId, nodeId: number): Awaited | null => {
    const sent = awaited.get(nodeId);
    return sent?.tab === tab && sent.sentAt !== null && now() - sent.sentAt <= AWAIT_MS
      ? sent
      : null;
  };

  /** Whether the page only reports the person's own scroll. */
  const isEcho = (tab: TabId, nodeId: number, x: number, y: number): boolean => {
    const sent = awaits(tab, nodeId);
    if (sent === null) return false;
    const within = (at: number, from: number, to: number) =>
      at >= from - SCROLL_MATCH_EPSILON_PX && at <= to + SCROLL_MATCH_EPSILON_PX;
    if (!within(x, sent.from.x, sent.to.x) || !within(y, sent.from.y, sent.to.y)) return false;
    if (near(sent.last, x, y)) {
      pageAt(tab, nodeId, { x, y });
      // The page is where the person left it: what it did before does not matter any more.
      forgetSnap(nodeId);
    }
    return true;
  };

  const forgetSnap = (nodeId: number) => {
    const pending = pendingServerSnaps.get(nodeId);
    if (pending !== undefined) cancel(pending.timer);
    pendingServerSnaps.delete(nodeId);
  };

  const place = (nodeId: number, x: number, y: number): boolean => {
    const before = options.position?.(nodeId) ?? null;
    if (!options.place(nodeId, x, y)) return false;
    // Where it ended up: a scroller can be shorter here. One that did not move has no scroll event.
    const after = options.position?.(nodeId) ?? { x, y };
    if (before === null || before.x !== after.x || before.y !== after.y)
      filter.expectReplayScroll(nodeId, after.x, after.y);
    return true;
  };

  /** How long the page's own scrolls wait: for the person to stop, and the page to know of it. */
  const heldFor = (tab: TabId, nodeId: number): number => {
    const local = userScrolling.get(nodeId);
    const sent = awaits(tab, nodeId);
    return Math.max(
      local?.tab === tab ? local.lastLocalTs + SUPPRESS_MS - now() : 0,
      sent?.sentAt == null ? 0 : sent.sentAt + AWAIT_MS - now(),
      options.typing?.(nodeId) === true ? TYPED_MS : 0,
    );
  };

  const placeLater = (tab: TabId, nodeId: number, x: number, y: number) => {
    forgetSnap(nodeId);
    const timer = schedule(
      () => {
        if (pendingServerSnaps.get(nodeId)?.timer !== timer) return;
        if (heldFor(tab, nodeId) > 0) return placeLater(tab, nodeId, x, y);
        pendingServerSnaps.delete(nodeId);
        place(nodeId, x, y);
      },
      Math.max(1, heldFor(tab, nodeId)),
    );
    pendingServerSnaps.set(nodeId, { x, y, timer });
  };

  const filter = ((event: eventWithTime, ctx: PipelineCtx): eventWithTime | null => {
    if (event.type !== EventType.IncrementalSnapshot) return event;
    const data = event.data;
    if (data.source !== IncrementalSource.Scroll) return event;
    const nodeId = documentScrollNodes.get(data.id)?.nodeId ?? data.id;
    // The page's end is the end here, whatever the number.
    const end = (data as ScrollAtEnd).end === true ? options.end?.(nodeId) : null;
    const { x, y } = { x: data.x, y: end ?? data.y + (data.y > 0 ? (apart.get(nodeId) ?? 0) : 0) };
    if (isEcho(ctx.tab, nodeId, x, y)) return null;
    // The page's own. It moves on from there to what it is still to get.
    const sent = awaits(ctx.tab, nodeId);
    pageAt(ctx.tab, nodeId, { x, y }, sent?.sentAt, sent?.last);
    if (heldFor(ctx.tab, nodeId) > 0) {
      placeLater(ctx.tab, nodeId, x, y);
      return null;
    }
    forgetSnap(nodeId);
    return place(nodeId, x, y) ? null : event;
  }) as ScrollFilter;

  const stateOf = (tab: TabId, nodeId: number): UserScrollState => {
    const known = userScrolling.get(nodeId);
    if (known?.tab === tab) return known;
    const state = {
      tab,
      lastLocalTs: -Infinity,
      lastSentTs: -Infinity,
      pending: null,
      timer: null,
    };
    userScrolling.set(nodeId, state);
    return state;
  };

  /** Sends where the person is, at once or when it is due. */
  const report = (tab: TabId, nodeId: number, x: number, y: number) => {
    const state = stateOf(tab, nodeId);
    state.pending = { x, y };
    if (state.timer !== null) return;
    const flush = () => {
      state.timer = null;
      if (state.pending === null) return;
      const at = state.pending;
      state.pending = null;
      state.lastSentTs = now();
      // A page that is there already has nothing to report.
      const page = awaited.get(nodeId);
      if (page?.tab !== tab || page.sentAt !== null || !near(page.last, at.x, at.y))
        pageAt(tab, nodeId, at, now());
      options.send({ t: "scroll", tab, nodeId, x: at.x, y: at.y });
    };
    const due = state.lastSentTs + THROTTLE_MS - now();
    if (due <= 0) flush();
    else state.timer = schedule(flush, due);
  };

  filter.localScroll = (tab, nodeId, x, y) => {
    const put = written.get(nodeId);
    if (put !== undefined) {
      if (put.until >= now() && near(put, x, y)) return;
      written.delete(nodeId);
    }
    apart.delete(nodeId);
    stateOf(tab, nodeId).lastLocalTs = now();
    scrolled = { tab, nodeId };
    report(tab, nodeId, x, y);
  };

  filter.expectReplayScroll = (nodeId, x, y) => {
    written.set(nodeId, { x, y, until: now() + WRITTEN_MS });
  };

  filter.matched = (nodeId, { x, y }, top) => {
    filter.expectReplayScroll(nodeId, x, y);
    apart.set(nodeId, y - top);
  };

  filter.kept = (tab, nodeId, x, y) => {
    filter.expectReplayScroll(nodeId, x, y);
    // What was sent last is a number for another place now.
    if (awaits(tab, nodeId) !== null || stateOf(tab, nodeId).pending !== null)
      report(tab, nodeId, x, y);
  };

  filter.back = (tab, nodeId) => {
    const at = options.position?.(nodeId);
    if (!at) return;
    // Never scrolled yet, the page had it here as well.
    if (awaited.get(nodeId)?.tab !== tab) pageAt(tab, nodeId, at);
    pageAt(tab, nodeId, at, now());
    options.send({ t: "scroll", tab, nodeId, x: at.x, y: at.y });
  };

  filter.toPage = (tab, nodeId) => {
    const page = awaited.get(nodeId);
    if (page?.tab === tab && page.sentAt === null) place(nodeId, page.last.x, page.last.y);
  };

  filter.keptEnd = (tab, nodeId) => {
    keptEnds.set(nodeId, tab);
  };

  filter.pageResized = (tab) => {
    for (const [nodeId, of] of keptEnds) {
      const at = options.position?.(nodeId);
      const end = options.end?.(nodeId);
      if (of !== tab || !at || end == null) continue;
      // Not to the number here: with an answer coming in, that can be further up in the page by now.
      if (near(at, at.x, end)) options.send({ t: "scroll", tab, nodeId, x: at.x, y: PAST_END_PX });
      // The person has scrolled since, where the page could not go yet.
      else report(tab, nodeId, at.x, at.y);
    }
    keptEnds.clear();
  };

  filter.registerDocumentScroll = (eventNodeId, nodeId) => {
    const token = {};
    documentScrollNodes.set(eventNodeId, { nodeId, token });
    return () => {
      if (documentScrollNodes.get(eventNodeId)?.token === token)
        documentScrollNodes.delete(eventNodeId);
    };
  };

  filter.gliding = (tab) =>
    [...userScrolling.values()].some(
      (state) => state.tab === tab && now() - state.lastLocalTs < GLIDE_GAP_MS,
    );

  filter.scrollers = (tab) =>
    [...awaited].flatMap(([nodeId, at]) => (at.tab === tab ? nodeId : []));

  filter.scrolled = (tab) => (scrolled?.tab === tab ? scrolled.nodeId : null);

  filter.reset = (samePage) => {
    // In the same page built anew the person scrolls on, and reports of that are still on their way.
    if (!samePage) {
      for (const { timer } of userScrolling.values()) if (timer !== null) cancel(timer);
      userScrolling.clear();
      awaited.clear();
      scrolled = null;
    }
    for (const pending of pendingServerSnaps.values()) cancel(pending.timer);
    keptEnds.clear();
    written.clear();
    apart.clear();
    documentScrollNodes.clear();
    pendingServerSnaps.clear();
  };
  return filter;
}

export interface ScrollSyncOptions {
  doc: Document;
  rootDoc?: Document;
  tab: TabId;
  getNodeId(node: Node): number;
  filter: ScrollFilter;
  now?: () => number;
}

/**
 * How long after an edit in the replay a scroll of a box around the edited field is the browser
 * keeping the caret in view rather than the person scrolling. The scroll event comes with the next
 * frame after the edit; a slow phone can take a few.
 */
export const EDIT_REVEAL_MS = 250;

/**
 * Capture native mirror scrolling; wheel events themselves take the mutually exclusive D5 path.
 *
 * Typing or pasting into a field of the replay makes the browser scroll the boxes around the field to
 * keep the caret in view, here as on the page.
 * That scroll is not the person's: the page keeps its own caret in view, and the replay follows
 * its scroll events. Sent upstream, the replay's position (its own text, laid out with this
 * device's fonts, and the page's changes to it held back while typing) would scroll the page's box
 * away from the page's caret and hold the page's next scrolls off for half a second.
 */
export function attachScrollSync(options: ScrollSyncOptions): () => void {
  const now = options.now ?? (() => performance.now());
  const rootDoc = options.rootDoc ?? options.doc;
  const eventNodeId = options.getNodeId(options.doc);
  const nodeId = options.doc === rootDoc ? 0 : options.getNodeId(options.doc.documentElement);
  const unregisterDocument =
    eventNodeId < 0 || nodeId < 0
      ? () => {}
      : options.filter.registerDocumentScroll(eventNodeId, nodeId);
  /** The field last edited here, and when; forgotten when the person scrolls by hand. */
  let edited: { field: Node; at: number } | null = null;
  const onInput = (event: Event) => {
    if (event.isTrusted && isElement(event.target)) edited = { field: event.target, at: now() };
  };
  const onScrollGesture = () => {
    edited = null;
  };
  const revealsEdit = (target: EventTarget | null) => {
    if (edited === null || now() - edited.at > EDIT_REVEAL_MS) return false;
    // The document's own scroller is the person's to move (and the page's).
    if (!isElement(target)) return false;
    return target === edited.field || target.contains(edited.field);
  };
  const onScroll = (event: Event) => {
    if (revealsEdit(event.target)) return;
    const target = resolveScrollTarget(event.target, options.doc, options.getNodeId, rootDoc);
    if (target !== null) options.filter.localScroll(options.tab, target.nodeId, target.x, target.y);
  };
  const gesture = { capture: true, passive: true } as const;
  options.doc.addEventListener("input", onInput, true);
  options.doc.addEventListener("wheel", onScrollGesture, gesture);
  options.doc.addEventListener("touchmove", onScrollGesture, gesture);
  options.doc.addEventListener("scroll", onScroll, true);
  return () => {
    unregisterDocument();
    options.doc.removeEventListener("input", onInput, true);
    options.doc.removeEventListener("wheel", onScrollGesture, gesture);
    options.doc.removeEventListener("touchmove", onScrollGesture, gesture);
    options.doc.removeEventListener("scroll", onScroll, true);
  };
}

export function resolveScrollTarget(
  target: EventTarget | null,
  doc: Document,
  getNodeId: (node: Node) => number,
  rootDoc: Document = doc,
): { nodeId: number; x: number; y: number } | null {
  if (
    target === doc ||
    target === doc.defaultView ||
    target === doc.documentElement ||
    target === doc.body ||
    target === doc.scrollingElement
  ) {
    const view = doc.defaultView;
    const root = doc.scrollingElement;
    const nodeId = doc === rootDoc ? 0 : getNodeId(doc.documentElement);
    if (nodeId < 0) return null;
    return {
      nodeId,
      x: view?.scrollX ?? root?.scrollLeft ?? 0,
      y: view?.scrollY ?? root?.scrollTop ?? 0,
    };
  }
  if (!isElement(target)) return null;
  let element: Element | null = target;
  while (element !== null) {
    const nodeId = getNodeId(element);
    if (nodeId >= 0) return { nodeId, x: target.scrollLeft, y: target.scrollTop };
    element = element.parentElement;
  }
  return null;
}

/** The scrollers around a field that its browser moves to show a line of it, and how far down. */
export function scrolledFor(field: Element, line: Pick<DOMRect, "top" | "bottom">) {
  const doc = field.ownerDocument;
  const view = doc.defaultView!;
  const moved: { box: Element; to: number }[] = [];
  let { top, bottom } = line;
  for (let box: Element | null = field; box !== null; box = box.parentElement) {
    const isPage = box === doc.scrollingElement;
    if (!isPage && !/auto|scroll/.test(view.getComputedStyle(box).overflowY)) continue;
    const seen = isPage ? { top: 0, bottom: view.innerHeight } : box.getBoundingClientRect();
    const by = Math.max(0, bottom - seen.bottom) || Math.min(0, top - seen.top);
    // No further than it goes. The next one out finds the line where this one shows it.
    const end = box.scrollHeight - box.clientHeight;
    const shift = Math.max(0, Math.min(end, box.scrollTop + by)) - box.scrollTop;
    if (Math.abs(shift) <= SCROLL_MATCH_EPSILON_PX) continue;
    moved.push({ box, to: box.scrollTop + shift });
    top -= shift;
    bottom -= shift;
  }
  return moved;
}

/** What a box that scrolls is higher at most than the field in it that it is there for. */
const AROUND_FIELD_PX = 40;
/** Whether a scroller shows a text field and little else: the field itself, or the box it is in. */
export function showsField(scroller: Element, field: Element): boolean {
  const height = (element: Element) => element.getBoundingClientRect().height;
  return scroller.contains(field) && height(scroller) <= height(field) + AROUND_FIELD_PX;
}

/** The replayed page's element that scrolls for a wire node id; 0 is the page itself. */
export function replayScrollerElement(
  replayer: Pick<Replayer, "iframe" | "getMirror"> | null,
  nodeId: number,
): Element | null {
  const node =
    nodeId === 0
      ? (replayer?.iframe.contentDocument?.documentElement ?? null)
      : (replayer?.getMirror().getNode(nodeId) ?? null);
  if (!isElement(node)) return null;
  // A document is named by its documentElement, and may scroll by another element.
  const doc = node.ownerDocument;
  return node === doc.documentElement ? doc.scrollingElement : node;
}

/** A scroller of a replayed page, as the wire names it, and how far it is scrolled. */
export function replayScroller(
  replayer: Pick<Replayer, "iframe" | "getMirror">,
  node: Node,
): { nodeId: number; read(): { x: number; y: number } } | null {
  if (!isElement(node)) return null;
  const doc = node.ownerDocument;
  if (node === doc.documentElement || node === doc.body || node === doc.scrollingElement) {
    const view = doc.defaultView;
    if (view === null || doc.documentElement === null) return null;
    const nodeId =
      doc === replayer.iframe.contentDocument ? 0 : replayer.getMirror().getId(doc.documentElement);
    if (nodeId < 0) return null;
    return { nodeId, read: () => ({ x: view.scrollX, y: view.scrollY }) };
  }
  const nodeId = replayer.getMirror().getId(node);
  if (nodeId < 0) return null;
  return { nodeId, read: () => ({ x: node.scrollLeft, y: node.scrollTop }) };
}

/** How far a scroller of the replayed page (wire node id; 0 is its window) is scrolled. */
export function replayScrollPosition(
  replayer: Pick<Replayer, "iframe" | "getMirror"> | null,
  nodeId: number,
): { x: number; y: number } | null {
  if (replayer === null) return null;
  try {
    if (nodeId === 0) {
      const view = replayer.iframe.contentWindow;
      return view === null ? null : { x: view.scrollX, y: view.scrollY };
    }
    const node = replayer.getMirror().getNode(nodeId);
    return node === null ? null : (replayScroller(replayer, node)?.read() ?? null);
  } catch {
    return null;
  }
}

/**
 * Replay puts each element of a document it builds back where the page has it scrolled (rebuild,
 * and the patched attachment of a frame's document). The browser reports that with the same scroll
 * event as the person's scrolling; sent upstream, it would scroll the page back to where it was,
 * after a wheel the person had just forwarded. The patched replay announces each such element
 * before writing it ("scroll-restore"), and the position it ends up at is expected, not sent.
 */
export function watchReplayScrollRestores(
  replayer: Pick<Replayer, "iframe" | "getMirror" | "on" | "off">,
  filter: Pick<ScrollFilter, "expectReplayScroll">,
): () => void {
  const onRestore = (payload: unknown) => {
    try {
      const scroller = replayScroller(replayer, payload as Node);
      if (scroller === null) return;
      const before = scroller.read();
      // Written right after the announcement, in the same task.
      queueMicrotask(() => {
        try {
          const after = scroller.read();
          if (after.x !== before.x || after.y !== before.y)
            filter.expectReplayScroll(scroller.nodeId, after.x, after.y);
        } catch {
          // A document gone in between has nothing to report.
        }
      });
    } catch {
      // Never let this break the replay that announced it.
    }
  };
  replayer.on("scroll-restore", onRestore);
  return () => {
    replayer.off("scroll-restore", onRestore);
  };
}
