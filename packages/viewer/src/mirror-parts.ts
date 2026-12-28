/**
 * A change of thousands of nodes comes in parts, and what is in sight is in the first (PartOfChange).
 * The browser shows each part before the next one is built: that one, and whatever comes after it,
 * waits its turn for a frame. Once the page is seen to have gone on from there, they wait no longer.
 *
 * A page under its picture that nobody does anything to is seen by nobody: what comes for it waits a
 * moment and is applied together, so that a browser lays it out once a second and not with each word of an
 * answer.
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

/** So long what comes for a page that nobody sees waits for more of it. */
export const TOGETHER_MS = 1_000;
/** More than so many changes, or letters, is not kept waiting: somebody who comes back would wait for it. */
const MOST_TOGETHER = { changes: 400, letters: 100_000 };

const isMutation = (event: eventWithTime) =>
  event.type === EventType.IncrementalSnapshot && event.data.source === IncrementalSource.Mutation;
const hasMore = (event: eventWithTime) => (event.data as PartOfChange).more !== undefined;

/** The nodes that an event changes something of, or in. */
export function changedIn(event: eventWithTime): number[] {
  if (event.type !== EventType.IncrementalSnapshot) return [];
  const { data } = event;
  if (data.source !== IncrementalSource.Mutation)
    return "id" in data && typeof data.id === "number" ? [data.id] : [];
  const { adds, removes, texts, attributes } = data;
  return [...adds, ...removes]
    .map((one) => one.parentId)
    .concat([...texts, ...attributes].map((one) => one.id));
}

/** How much there is to do for a change, and to keep of it. */
function sizeOf({ data }: Delta): { changes: number; letters: number } {
  let [changes, letters] = [0, 0];
  for (const event of data) {
    changes += Math.max(1, changedIn(event).length);
    if (event.type !== EventType.IncrementalSnapshot) continue;
    if (event.data.source !== IncrementalSource.Mutation) continue;
    for (const { value } of event.data.texts) letters += value?.length ?? 0;
    for (const { node } of event.data.adds)
      if ("textContent" in node) letters += node.textContent.length;
  }
  return { changes, letters };
}

export interface ChangeParts {
  /** Applies the delta, now or when its turn comes. */
  take(delta: Delta): void;
  /** Applies all that waits, now. */
  settle(): void;
  /** Somebody is there: applies what waited for more, and only the parts of a large change wait on. */
  wake(): void;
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
  /** Whether nobody sees what this changes, nor waits for it. */
  rests?(delta: Delta): boolean;
}): ChangeParts {
  let waiting: Delta[] = [];
  /** Where the page was as its change went out, while more of that is still to come. */
  let unfinished: PartScroller[] | null = null;
  let shown = true;
  /** Frames asked for before a reset say nothing about the page after it. */
  let generation = 0;
  let together: ReturnType<typeof setTimeout> | undefined;
  let held = { changes: 0, letters: 0 };

  /** What is not the next part needs no frame. */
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

  const stop = () => {
    clearTimeout(together);
    together = undefined;
    held = { changes: 0, letters: 0 };
  };
  const wake = () => {
    stop();
    while (waiting.length > 0 && mayGo(waiting[0]!)) apply(waiting.shift()!);
  };
  return {
    take(delta) {
      waiting.push(delta);
      if (options.rests?.(delta) !== true) return wake();
      const { changes, letters } = sizeOf(delta);
      held = { changes: held.changes + changes, letters: held.letters + letters };
      const { changes: most, letters: longest } = MOST_TOGETHER;
      if (held.changes > most || held.letters > longest) wake();
      else together ??= setTimeout(wake, TOGETHER_MS);
    },
    settle() {
      stop();
      while (waiting.length > 0) apply(waiting.shift()!);
    },
    wake,
    drain() {
      stop();
      return waiting.splice(0);
    },
    reset() {
      stop();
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
