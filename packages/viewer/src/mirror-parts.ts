/**
 * A change of thousands of nodes comes in parts, and all that is in sight is in the first
 * (PartOfChange). The browser shows each part before the next one is built: that one, and whatever
 * comes after it, waits its turn for a frame.
 */
import {
  EventType,
  IncrementalSource,
  type Down,
  type eventWithTime,
  type PartOfChange,
} from "@mirror/protocol";

type Delta = Extract<Down, { t: "delta" }>;

const isMutation = (event: eventWithTime) =>
  event.type === EventType.IncrementalSnapshot && event.data.source === IncrementalSource.Mutation;

export interface ChangeParts {
  /** Applies the delta, now or when its turn comes. */
  take(delta: Delta): void;
  /** More of the last change applied is still to come. */
  unfinished(): boolean;
  /** Applies all that waits, now. */
  settle(): void;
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
  let unfinished = false;
  let shown = true;
  /** Frames asked for before a reset say nothing about the page after it. */
  let generation = 0;

  /** What is not the next part, such as the scroll that goes with the first, needs no frame. */
  const mayGo = (delta: Delta) => shown || !unfinished || !delta.data.some(isMutation);
  const apply = (delta: Delta) => {
    if (!options.apply(delta)) return;
    const last = delta.data.filter(isMutation).at(-1);
    if (last === undefined) return;
    unfinished = (last.data as PartOfChange).more === true;
    if (!unfinished) return;
    shown = false;
    const asked = ++generation;
    options.nextFrame(() => {
      if (asked !== generation) return;
      shown = true;
      while (waiting.length > 0 && mayGo(waiting[0]!)) apply(waiting.shift()!);
    });
  };

  return {
    take(delta) {
      if (waiting.length === 0 && mayGo(delta)) apply(delta);
      else waiting.push(delta);
    },
    unfinished: () => unfinished,
    settle() {
      while (waiting.length > 0) apply(waiting.shift()!);
    },
    reset() {
      waiting = [];
      unfinished = false;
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
