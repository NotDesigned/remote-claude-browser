/**
 * The native view's message list. claude.ai renders only the rows near its scroll position, so the
 * list keeps every row it has copied, in the page's row order, and asks the page to scroll when the
 * person reaches either end of what is copied so far.
 */
import type { ClaudePage, TranscriptRow } from "./claude-page";
import { copyShown, tapSource, type CopyOptions } from "./clone";

/** How near the end counts as at it, in CSS pixels. */
const END_SLACK_PX = 48;
/** Within this of the top, the page is asked for older rows. */
const LOAD_OLDER_PX = 240;
const LOAD_INTERVAL_MS = 400;

interface Entry {
  index: number;
  key: string;
  source: Element;
  /** Stays in the list while the row is recopied, so a tap under way still lands in it. */
  wrapper: HTMLElement;
  content: Element;
  sources: WeakMap<Node, Element>;
  /** The replay node id each copied element's source had when copied. */
  ids: WeakMap<Node, number>;
}

function idsOf(
  copy: Node,
  sources: WeakMap<Node, Element>,
  nodeId: (node: Node) => number,
  into = new WeakMap<Node, number>(),
) {
  const source = sources.get(copy);
  if (source !== undefined) into.set(copy, nodeId(source));
  for (let child = copy.firstChild; child !== null; child = child.nextSibling)
    idsOf(child, sources, nodeId, into);
  return into;
}

/** Points the copy's nodes at a fresh copy's sources: the two show the same markup. */
function remap(
  kept: Node,
  fresh: Node,
  from: WeakMap<Node, Element>,
  into: WeakMap<Node, Element>,
) {
  const source = from.get(fresh);
  if (source !== undefined) into.set(kept, source);
  for (let a = kept.firstChild, b = fresh.firstChild; a !== null && b !== null;) {
    remap(a, b, from, into);
    a = a.nextSibling;
    b = b.nextSibling;
  }
}

export interface TranscriptListOptions extends CopyOptions {
  /** A tap on a copy of this replay element, whose replay node id was this when it was copied. */
  tap(source: Element, nodeId: number): void;
  /** The replay node id of a replay element, or -1. */
  nodeId?(node: Node): number;
  now?(): number;
}

export interface TranscriptList {
  readonly element: HTMLElement;
  update(page: ClaudePage): void;
  /** Rows the page changed since they were copied. */
  markChanged(rowElements: Iterable<Element>): void;
  following(): boolean;
  /** Back to the newest output, on the page too. */
  toLatest(page: ClaudePage | null): void;
  dispose(): void;
}

function rowIndex(row: TranscriptRow, fallback: number): number {
  const value = Number(row.element.getAttribute("data-index"));
  return Number.isFinite(value) && row.element.hasAttribute("data-index") ? value : fallback;
}

export function createTranscriptList(
  doc: Document,
  options: TranscriptListOptions,
): TranscriptList {
  const now = options.now ?? Date.now;
  const nodeId = options.nodeId ?? (() => -1);
  const element = doc.createElement("div");
  element.className = "nv-list";
  const entries = new Map<number, Entry>();
  const changed = new WeakSet<Element>();
  let follow = true;
  /** Where the list last put itself to follow; anywhere else, the person moved it since. */
  let pinnedTop: number | null = null;
  let lastLoad = 0;
  /** The person last scrolled toward older rows: only then does the page load more of them. */
  let readingUp = false;
  let lastTop = 0;
  let page: ClaudePage | null = null;

  const atEnd = () =>
    element.scrollHeight - element.scrollTop - element.clientHeight < END_SLACK_PX;

  /** The row copied into its entry: a new one, or the same one again when nothing shown changed. */
  const copy = (row: TranscriptRow, index: number, entry: Entry | undefined): Entry => {
    const fresh = copyShown(row.element, doc, options);
    const wrapper = entry?.wrapper ?? doc.createElement("div");
    wrapper.className = `nv-row nv-${row.kind}`;
    wrapper.dataset.key = row.key;
    if (entry !== undefined && entry.content.isEqualNode(fresh.element)) {
      // The page re-rendered the row without changing what it shows: taps go to its new nodes.
      const sources = new WeakMap<Node, Element>();
      remap(entry.content, fresh.element, fresh.sources, sources);
      return {
        ...entry,
        key: row.key,
        source: row.element,
        sources,
        ids: idsOf(entry.content, sources, nodeId),
      };
    }
    if (entry === undefined) wrapper.append(fresh.element);
    else entry.content.replaceWith(fresh.element);
    return {
      index,
      key: row.key,
      source: row.element,
      wrapper,
      content: fresh.element,
      sources: fresh.sources,
      ids: idsOf(fresh.element, fresh.sources, nodeId),
    };
  };

  let retry: ReturnType<typeof setTimeout> | null = null;
  const loadMore = () => {
    const scroller = page?.scroller;
    if (!scroller) return;
    const wait = LOAD_INTERVAL_MS - (now() - lastLoad);
    if (wait > 0) {
      // Asked again too soon: once more when it may, as the page may not change again by itself.
      retry ??= setTimeout(() => {
        retry = null;
        if (!follow) loadMore();
      }, wait);
      return;
    }
    if (readingUp && element.scrollTop < LOAD_OLDER_PX && scroller.scrollTop > 0) {
      lastLoad = now();
      scroller.scrollTop = Math.max(0, scroller.scrollTop - scroller.clientHeight * 0.8);
    } else if (
      atEnd() &&
      scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight > END_SLACK_PX
    ) {
      lastLoad = now();
      scroller.scrollTop = scroller.scrollHeight;
    }
  };

  const onScroll = () => {
    // Rows put in above move the list down without anyone scrolling; only a move up says so.
    if (element.scrollTop < lastTop - 1) readingUp = true;
    else if (element.scrollTop > lastTop + 1) readingUp = false;
    lastTop = element.scrollTop;
    follow = atEnd();
    loadMore();
  };
  element.addEventListener("scroll", onScroll, { passive: true });
  // Shown at last, or shorter under the phone keyboard: the newest output stays in view.
  const resized = new ResizeObserver(() => {
    if (!follow || element.clientHeight === 0) return;
    element.scrollTop = element.scrollHeight;
    pinnedTop = lastTop = element.scrollTop;
  });
  resized.observe(element);

  const onClick = (event: MouseEvent) => {
    let target = event.target as Element | null;
    // Recopied between the press and the click: what is under the finger now.
    if (target !== null && !target.isConnected)
      target = doc.elementFromPoint(event.clientX, event.clientY);
    const wrapper = target?.closest<HTMLElement>(".nv-row");
    if (!target || !wrapper) return;
    const entry = [...entries.values()].find((candidate) => candidate.wrapper === wrapper);
    const hit = entry && tapSource(target, entry.sources);
    // Links and controls act on the remote page, never here.
    if (target.closest("a,button,label,input,summary,select")) event.preventDefault();
    if (hit) options.tap(hit.source, entry.ids.get(hit.copy) ?? -1);
  };
  element.addEventListener("click", onClick);

  return {
    element,
    update(next) {
      page = next;
      // Moved by the person since the list last followed, though no scroll event said so yet.
      if (follow && pinnedTop !== null && Math.abs(element.scrollTop - pinnedTop) > 1)
        follow = atEnd();
      // Where the person is reading stays put while rows above it change.
      let anchor: { wrapper: HTMLElement; offset: number } | null = null;
      if (!follow)
        for (const entry of [...entries.values()].sort((a, b) => a.index - b.index))
          if (entry.wrapper.offsetTop + entry.wrapper.offsetHeight > element.scrollTop) {
            anchor = {
              wrapper: entry.wrapper,
              offset: entry.wrapper.offsetTop - element.scrollTop,
            };
            break;
          }
      next.rows.forEach((row, position) => {
        const index = rowIndex(row, position);
        const entry = entries.get(index);
        if (
          entry === undefined ||
          entry.key !== row.key ||
          entry.source !== row.element ||
          changed.has(row.element)
        ) {
          entries.set(index, copy(row, index, entry));
          changed.delete(row.element);
        }
      });
      // A row the page moved to another place is no longer the same entry there.
      const ordered = [...entries.values()].sort((a, b) => a.index - b.index);
      let previous: Element | null = null;
      for (const entry of ordered) {
        const expected: Element | null =
          previous === null ? element.firstElementChild : previous.nextElementSibling;
        if (expected !== entry.wrapper)
          element.insertBefore(
            entry.wrapper,
            previous === null ? element.firstChild : previous.nextSibling,
          );
        previous = entry.wrapper;
      }
      // Not laid out yet (the view is hidden): it follows once it is.
      if (follow && element.clientHeight > 0) {
        element.scrollTop = element.scrollHeight;
        pinnedTop = element.scrollTop;
      } else if (anchor !== null) element.scrollTop = anchor.wrapper.offsetTop - anchor.offset;
      lastTop = element.scrollTop;
      // Still at the top (or the bottom) of what is copied: the page goes on loading, without
      // another scroll here to ask for it.
      if (!follow) loadMore();
    },
    markChanged(rowElements) {
      for (const row of rowElements) changed.add(row);
    },
    following: () => follow,
    toLatest(current) {
      follow = true;
      readingUp = false;
      element.scrollTop = element.scrollHeight;
      pinnedTop = element.scrollTop;
      const scroller = current?.scroller;
      if (scroller) scroller.scrollTop = scroller.scrollHeight;
    },
    dispose() {
      if (retry !== null) clearTimeout(retry);
      resized.disconnect();
      element.removeEventListener("scroll", onScroll);
      element.removeEventListener("click", onClick);
      entries.clear();
      element.remove();
    },
  };
}
