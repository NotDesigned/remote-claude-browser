/**
 * A whole page as one that is nearly empty, and what is added to it a part at a time. A long
 * conversation takes a phone a second or two to put together, which nobody who scrolls its picture is
 * to wait for: this browser shows what it has after each part.
 */
import { EventType, IncrementalSource, type eventWithTime } from "@mirror/protocol";

/** So many nodes are a part: some milliseconds of a phone's time, with their layout. */
const PART_NODES = 120;

type FullSnapshot = Extract<eventWithTime, { type: EventType.FullSnapshot }>;
type Serialized = FullSnapshot["data"]["node"];
type Incremental = Extract<eventWithTime, { type: EventType.IncrementalSnapshot }>["data"];
type Add = Extract<Incremental, { source: IncrementalSource.Mutation }>["adds"][number];

export interface PageInParts {
  /** The page without what is in its body. */
  empty: FullSnapshot;
  /** That, in the page's order. */
  parts: Iterable<eventWithTime>;
  /** What of it, by its id, is scrolled to where. */
  scrolled: { id: number; left: number; top: number }[];
}

const childrenOf = (node: Serialized): Serialized[] =>
  "childNodes" in node ? (node.childNodes as Serialized[]) : [];
const without = (node: Serialized): Serialized =>
  "childNodes" in node ? ({ ...node, childNodes: [] } as Serialized) : node;
/** A sheet of several texts names what is in all of them once: each that comes by itself needs its own. */
const SPLIT = "/* rr_split */";
function withOwnTexts(node: Serialized): Serialized {
  if (!("tagName" in node) || node.tagName !== "style" || node.childNodes.length < 2) return node;
  const { _cssText: css, ...attributes } = node.attributes;
  if (typeof css !== "string") return node;
  const texts = css.split(SPLIT);
  const childNodes = node.childNodes.map((text, at) => ({
    ...text,
    textContent: texts[at] ?? "",
    isStyle: true,
  }));
  return { ...node, attributes, childNodes } as Serialized;
}

/** Null for a page of another kind, such as one of frames. */
export function inParts(full: FullSnapshot): PageInParts | null {
  const { node: page } = full.data;
  const tagOf = (node: Serialized) => ("tagName" in node ? node.tagName : undefined);
  const root = childrenOf(page).find((node) => tagOf(node) === "html");
  const body = root && childrenOf(root).find((node) => tagOf(node) === "body");
  if (!root || !body) return null;
  const emptied = (node: Serialized, only: Serialized): Serialized =>
    ({
      ...node,
      childNodes: childrenOf(node).map((child) =>
        child === body ? without(child) : child === only ? emptied(child, body) : child,
      ),
    }) as Serialized;

  const scrolled: PageInParts["scrolled"] = [];
  const noteScroll = (node: Serialized) => {
    const { rr_scrollLeft: left = 0, rr_scrollTop: top = 0 } =
      "attributes" in node ? (node.attributes as Record<string, number>) : {};
    if (left !== 0 || top !== 0) scrolled.push({ id: node.id, left, top });
  };
  function* parts(): Generator<eventWithTime> {
    let adds: Add[] = [];
    const take = (): eventWithTime => {
      const data = {
        source: IncrementalSource.Mutation,
        adds,
        removes: [],
        texts: [],
        attributes: [],
      };
      adds = [];
      return {
        type: EventType.IncrementalSnapshot,
        timestamp: full.timestamp,
        data,
      } as eventWithTime;
    };
    /** `whole`: something around it chooses among all that is in it, as a list of options does. */
    function* add(parent: Serialized, whole: boolean): Generator<eventWithTime> {
      for (const node of childrenOf(parent).map(withOwnTexts)) {
        if (adds.length >= PART_NODES && !whole) yield take();
        adds.push({ parentId: parent.id, nextId: null, node: without(node) });
        noteScroll(node);
        yield* add(node, whole || tagOf(node) === "select");
      }
    }
    yield* add(body!, false);
    if (adds.length > 0) yield take();
  }
  noteScroll(root);
  noteScroll(body);
  return {
    empty: { ...full, data: { ...full.data, node: emptied(page, root) } },
    parts: parts(),
    scrolled,
  };
}

const SHEETS: ReadonlySet<IncrementalSource> = new Set([
  IncrementalSource.AdoptedStyleSheet,
  IncrementalSource.StyleSheetRule,
  IncrementalSource.StyleDeclaration,
]);

/**
 * Of what follows a page's snapshot, the style sheets of what `has` a place in the empty page: they come
 * before the rest of it is laid out, or all of that is laid out again.
 */
export function sheetsFirst(
  events: readonly eventWithTime[],
  has: (id: number) => boolean,
): { sheets: eventWithTime[]; rest: eventWithTime[] } {
  /** The constructed ones that are there by then. */
  const known = new Set<number>();
  const isFirst = (event: eventWithTime): boolean => {
    if (event.type !== EventType.IncrementalSnapshot || !SHEETS.has(event.data.source))
      return false;
    const { data } = event;
    if (data.source !== IncrementalSource.AdoptedStyleSheet) {
      const { id, styleId } = data as { id?: number; styleId?: number };
      return styleId === undefined ? has(id ?? -1) : known.has(styleId);
    }
    const defined = data.styles?.map(({ styleId }) => styleId) ?? [];
    if (!has(data.id) || !data.styleIds.every((id) => known.has(id) || defined.includes(id)))
      return false;
    for (const id of data.styleIds) known.add(id);
    return true;
  };
  const [sheets, rest]: [eventWithTime[], eventWithTime[]] = [[], []];
  for (const event of events) (isFirst(event) ? sheets : rest).push(event);
  return { sheets, rest };
}
