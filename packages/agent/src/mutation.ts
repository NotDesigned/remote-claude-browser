import { EventType, IncrementalSource, type eventWithTime } from "@mirror/protocol";

/** A change of the page that the agent reports itself, as rrweb would report one of the page's. */
export const mutationEvent = (changes: {
  adds?: unknown[];
  removes?: { parentId: number; id: number }[];
  attributes?: { id: number; attributes: Record<string, string | null> }[];
}): eventWithTime =>
  ({
    type: EventType.IncrementalSnapshot,
    data: {
      source: IncrementalSource.Mutation,
      texts: [],
      attributes: [],
      removes: [],
      adds: [],
      ...changes,
    },
    timestamp: Date.now(),
  }) as unknown as eventWithTime;
