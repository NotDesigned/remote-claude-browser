/**
 * Tells the viewers of a picture what of the page scrolls, so that they can move the picture with
 * the hand before the page has answered (agent/src/scroll-areas.ts reads it, viewer/src/px-scroll.ts
 * uses it).
 *
 * The page is asked once its picture has come to rest, now and then while it keeps changing, and soon
 * after each wheel: a button to the end, or a header on the way up, comes with the scroll, and has to
 * be known no later than its picture. Asking lays the page out, so a page that takes long to answer is
 * asked less often.
 */
import { SCROLL_AREAS_FUNCTION } from "@mirror/agent";
import type { ScrollArea, TabId } from "@mirror/protocol";

const REST_MS = 120;
const LONGEST_WAIT_MS = 1_000;
/** From a wheel's answer until the page has scrolled and drawn what comes with that. */
const SCROLLED_MS = 40;
/** A page that has just been left has no one to answer yet. */
const RETRY_MS = 500;
/** Of the page's time, what asking may take. */
const COST_SHARE = 0.05;

/** Documents inside documents that are asked too: an artifact's page is in two. */
const DEEPEST = 3;
/** Of those in one document, the largest; an advertisement's frame scrolls nothing. */
const MOST_FRAMES = 2;
const LEAST_SIDE_PX = 120;

const FRAME_AT = `function (x, y) {
  let hit = document.elementFromPoint(x, y);
  while (hit && hit.shadowRoot) {
    const inner = hit.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  return hit;
}`;

export interface AreaReaderDeps {
  /** Runs a function in the private world of a session's page, or of the frame named. */
  call(
    sessionId: string,
    functionDeclaration: string,
    options: { frameId?: string; args?: readonly unknown[]; returnByValue?: boolean },
  ): Promise<{ value?: unknown; objectId?: string } | undefined>;
  send(sessionId: string, method: string, params: Record<string, unknown>): Promise<unknown>;
  /** The session of a target, when a frame has one of its own. */
  sessionFor(targetId: string): string | undefined;
}

/**
 * What scrolls in a page and in the documents inside it, all in the page's own coordinates. The
 * areas of a frame come before the frame itself, whose other parts stay unknown.
 */
export function createAreaReader(deps: AreaReaderDeps) {
  const frameAt = async (sessionId: string, frameId: string | undefined, hit: [number, number]) => {
    const element = await deps.call(sessionId, FRAME_AT, {
      ...(frameId === undefined ? {} : { frameId }),
      args: hit,
      returnByValue: false,
    });
    if (element?.objectId === undefined) return undefined;
    const { objectId } = element;
    const { node } = (await deps.send(sessionId, "DOM.describeNode", { objectId })) as {
      node?: { frameId?: string };
    };
    void deps.send(sessionId, "Runtime.releaseObject", { objectId }).catch(() => undefined);
    return node?.frameId;
  };
  const read = async (sessionId: string, frameId?: string, depth = 1): Promise<ScrollArea[]> => {
    const answer = await deps.call(
      sessionId,
      SCROLL_AREAS_FUNCTION,
      frameId === undefined ? {} : { frameId },
    );
    if (!Array.isArray(answer?.value)) throw new Error("The page did not say what of it scrolls");
    const own = answer.value as ScrollArea[];
    if (depth === DEEPEST) return own;
    const asked = own
      .filter(({ blind, w, h }) => blind && w >= LEAST_SIDE_PX && h >= LEAST_SIDE_PX)
      .slice(-MOST_FRAMES);
    const inside = new Map<ScrollArea, ScrollArea[]>();
    for (const frame of asked) {
      // One that is just going away, or has not begun, stays unknown.
      const inner = await frameAt(sessionId, frameId, frame.blind!.hit)
        .then((id) =>
          id === undefined ? [] : read(deps.sessionFor(id) ?? sessionId, id, depth + 1),
        )
        .catch(() => []);
      inside.set(
        frame,
        inner.flatMap((area) => placed(area, frame) ?? []),
      );
    }
    return own.flatMap((area) => [...(inside.get(area) ?? []), area]);
  };
  return (sessionId: string): Promise<ScrollArea[]> => read(sessionId);
}

/** A box of the document that begins at the frame, where the page shows it; null when it does not. */
function placed(area: ScrollArea, frame: ScrollArea): ScrollArea | null {
  const from = frame.blind!;
  const left = Math.max(frame.x, Math.ceil(area.x + from.x));
  const top = Math.max(frame.y, Math.ceil(area.y + from.y));
  const right = Math.min(frame.x + frame.w, Math.floor(area.x + area.w + from.x));
  const bottom = Math.min(frame.y + frame.h, Math.floor(area.y + area.h + from.y));
  if (right <= left || bottom <= top) return null;
  const { blind } = area;
  return {
    ...area,
    ...(blind && { blind: { ...blind, x: blind.x + from.x, y: blind.y + from.y } }),
    x: left,
    y: top,
    w: right - left,
    h: bottom - top,
    still: area.still.map((box) => ({
      ...box,
      x: Math.floor(box.x + from.x),
      y: Math.floor(box.y + from.y),
    })),
  };
}

export interface AreaWatchDeps {
  /** Asks the page. Rejects when it is gone or takes too long. */
  read(tab: TabId): Promise<unknown>;
  publish(tab: TabId, areas: ScrollArea[]): void;
  now?(): number;
}

export interface AreaWatch {
  /** A viewer of the tab's picture has none yet. */
  begin(tab: TabId): void;
  /** The picture changed. */
  changed(tab: TabId): void;
  /** The page has taken a wheel. */
  scrolled(tab: TabId): void;
  /** Something of the browser's own lies over the page: a wheel does not scroll the page there. */
  covered(tab: TabId, covered: boolean): void;
  stop(tab: TabId): void;
}

interface Watched {
  /** What was sent last. */
  sent?: string;
  timer?: ReturnType<typeof setTimeout>;
  /** When the page first changed after it was last asked. */
  since?: number;
  /** When it is to be asked whether or not it still changes. */
  soon?: number;
  covered?: boolean;
  asking: boolean;
  notBefore: number;
}

export function createAreaWatch(deps: AreaWatchDeps): AreaWatch {
  const now = deps.now ?? Date.now;
  const tabs = new Map<TabId, Watched>();

  const schedule = (tab: TabId, state: Watched) => {
    clearTimeout(state.timer);
    const at = now();
    state.since ??= at;
    const wanted = Math.min(at + REST_MS, state.since + LONGEST_WAIT_MS, state.soon ?? Infinity);
    const due = Math.max(wanted, state.notBefore);
    state.timer = setTimeout(() => void ask(tab, state), due - at);
    state.timer.unref?.();
  };
  const ask = async (tab: TabId, state: Watched) => {
    if (state.asking || state.covered) return;
    state.asking = true;
    delete state.since;
    delete state.soon;
    const started = now();
    const answer = await deps.read(tab).catch(() => undefined);
    state.asking = false;
    if (tabs.get(tab) !== state || state.covered) return;
    state.notBefore = now() + (now() - started) / COST_SHARE;
    if (Array.isArray(answer)) {
      const text = JSON.stringify(answer);
      if (text !== state.sent) deps.publish(tab, answer as ScrollArea[]);
      state.sent = text;
    } else {
      state.since ??= now();
      state.notBefore = now() + RETRY_MS;
    }
    if (state.since !== undefined) schedule(tab, state);
  };

  const changed = (tab: TabId) => {
    const state = tabs.get(tab);
    if (state === undefined) return;
    if (state.asking) state.since ??= now();
    else schedule(tab, state);
  };

  return {
    begin(tab) {
      const state = tabs.get(tab) ?? { asking: false, notBefore: 0 };
      tabs.set(tab, state);
      delete state.sent;
      schedule(tab, state);
    },
    changed,
    scrolled(tab) {
      const state = tabs.get(tab);
      if (state !== undefined) state.soon ??= now() + SCROLLED_MS;
      changed(tab);
    },
    covered(tab, covered) {
      const state = tabs.get(tab);
      if (state === undefined) return;
      state.covered = covered;
      delete state.sent;
      if (covered) deps.publish(tab, []);
      else schedule(tab, state);
    },
    stop(tab) {
      clearTimeout(tabs.get(tab)?.timer);
      tabs.delete(tab);
    },
  };
}
