import {
  EventType,
  IncrementalSource,
  type ScrollPlace,
  type eventWithTime,
} from "@mirror/protocol";

/**
 * Says of a reported scroll that the scroller is as far down as it goes. The replay lays the same
 * content out at another height (fonts, pictures), and its end is then another number of pixels.
 */
export function markScrollEnd(event: eventWithTime, nodeOf: (id: number) => Node | null): void {
  if (event.type !== EventType.IncrementalSnapshot) return;
  if (event.data.source !== IncrementalSource.Scroll) return;
  const node = nodeOf(event.data.id);
  const scroller = (
    node?.nodeType === 9 ? (node as Document).scrollingElement : node
  ) as Element | null;
  if (scroller !== null && scroller.scrollHeight - scroller.clientHeight - event.data.y <= 1)
    (event.data as ScrollPlace).end = true;
}
