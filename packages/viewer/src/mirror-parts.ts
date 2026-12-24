/**
 * A change of thousands of nodes comes in parts, and what is in sight is in the first (PartOfChange).
 * The browser shows each part before the next one is built: that one, and whatever comes after it,
 * waits its turn for a frame. Once the page is seen to have gone on from there, they wait no longer.
 */
import {
  EventType,
  IncrementalSource,
  type Down,
  type eventWithTime,
  type PartOfChange,
  type PartScroller,
  type ScrollAtEnd,
} from "@mirror/protocol";

type Delta = Extract<Down, { t: "delta" }>;

const isMutation = (event: eventWithTime) =>
  event.type === EventType.IncrementalSnapshot && event.data.source === IncrementalSource.Mutation;
const hasMore = (event: eventWithTime) => (event.data as PartOfChange).more !== undefined;

export interface ChangeParts {
  /** Applies the delta, now or when its turn comes. */
  take(delta: Delta): void;
  /** Applies all that waits, now. */
  settle(): void;
  /** Gives up all that waits: it waits for something else now. */
  drain(): Delta[];
  /** Forgets it: the page it was for is gone. */
  reset(): void;
}

export function createChangeParts(options: {
  /** Whether the page in view took it. */
  apply(delta: Delta): boolean;
  /** Calls back once the browser has shown what is there now. */
  nextFrame(shown: () => void): void;
}): ChangeParts {
  let waiting: Delta[] = [];
  /** Where the page was as its change went out, while more of that is still to come. */
  let unfinished: PartScroller[] | null = null;
  let shown = true;
  /** Frames asked for before a reset say nothing about the page after it. */
  let generation = 0;

  /** What is not the next part, such as the scroll that goes with the first, needs no frame. */
  const mayGo = (delta: Delta) => shown || unfinished === null || !delta.data.some(isMutation);
  /** The page has scrolled since, to what the first part need not have. */
  const wentOn = (event: eventWithTime) => {
    if (event.type !== EventType.IncrementalSnapshot) return false;
    const { data } = event;
    if (data.source !== IncrementalSource.Scroll) return false;
    const was = unfinished?.find(({ id }) => id === data.id);
    return (
      was !== undefined && Math.abs(was.y - data.y) > 1 && !(was.end && (data as ScrollAtEnd).end)
    );
  };
  const apply = (delta: Delta) => {
    if (!options.apply(delta)) return;
    const last = delta.data.filter(isMutation).at(-1);
    if (last === undefined) return;
    unfinished = (last.data as PartOfChange).more ?? null;
    if (unfinished === null) return;
    shown = false;
    const asked = ++generation;
    options.nextFrame(() => {
      if (asked !== generation) return;
      shown = true;
      const events = waiting.flatMap(({ data }) => data);
      const mutations = events.filter(isMutation);
      const last = mutations.findIndex((event) => !hasMore(event));
      // To another place, or to its next large change: showing each part would only fall behind.
      const all = events.some(wentOn) || (last >= 0 && mutations.slice(last).some(hasMore));
      while (waiting.length > 0 && (all || mayGo(waiting[0]!))) apply(waiting.shift()!);
    });
  };

  return {
    take(delta) {
      if (waiting.length === 0 && mayGo(delta)) apply(delta);
      else waiting.push(delta);
    },
    settle() {
      while (waiting.length > 0) apply(waiting.shift()!);
    },
    drain: () => waiting.splice(0),
    reset() {
      waiting = [];
      unfinished = null;
      shown = true;
      generation += 1;
    },
  };
}

/** Calls back after the next frame; a page that is not shown has none, and does not wait for one. */
export function afterFrame(view: Window, shown: () => void): void {
  let called = false;
  const once = () => {
    if (called) return;
    called = true;
    view.clearTimeout(timer);
    shown();
  };
  const timer = view.setTimeout(once, 100);
  view.requestAnimationFrame(() => view.setTimeout(once, 0));
}
