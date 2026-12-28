/**
 * Tells the viewers of a picture what of the page scrolls, so that they can move the picture with
 * the hand before the page has answered (agent/src/scroll-areas.ts reads it, viewer/src/px-scroll.ts
 * uses it), and where its text fields are, so that one types into the viewer's own there
 * (agent/src/text-fields.ts, viewer/src/px-fields.ts).
 *
 * The page is asked once its picture has come to rest, and now and then while it keeps changing. While
 * it scrolls it is asked after each picture, as quickly as that goes, what has come over the text: a
 * button to the end, or a header on the way up. The viewers are told when it is asked, and when it has
 * answered, so they know of which pictures that holds. Asking lays the page out, so a page that this
 * takes long is asked less often; one that only is busy with something else is not.
 */
import { SCROLL_AREAS_FUNCTION, TEXT_FIELDS_FUNCTION } from "@mirror/agent";
import type { Box, Down, ScrollArea, TabId } from "@mirror/protocol";

/** What a page says of itself. */
export type PageAreas = Pick<Extract<Down, { t: "px-areas" }>, "areas" | "fields">;
/** That, and how much of its time it took to say so. Asked quickly, it says nothing of its fields. */
type Answer = PageAreas & { ms: number };

const REST_MS = 120;
const LONGEST_WAIT_MS = 1_000;
/** From a wheel's answer until the last picture that shows what came of it. */
const SCROLLED_MS = 500;
/** No picture is on its way for longer: what has gone from the page may be on one that comes later. */
const ON_THE_WAY_MS = 2_000;
/** Of that, not more than so many boxes to an area: the viewers go round each of them. */
const MOST_GONE = 8;
/** A page that has just been left has no one to answer yet. */
const RETRY_MS = 500;
/** Of the page's time, what asking may take, and while it scrolls: the text waits for the answers. */
const COST_SHARE = 0.05;
const SCROLLING_SHARE = 0.2;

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
 * What scrolls in a page and in the documents inside it, and their text fields, all in the page's own
 * coordinates. The areas of a frame come before the frame itself, whose other parts stay unknown.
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
  const read = async (
    sessionId: string,
    isQuick: boolean,
    frameId?: string,
    depth = 1,
  ): Promise<Answer> => {
    let ms = 0;
    const ask = async <Thing>(question: string, args: unknown[] = []) => {
      const where = { args, ...(frameId === undefined ? {} : { frameId }) };
      const said = (await deps.call(sessionId, question, where))?.value as
        { answer: Thing[]; ms: number } | undefined;
      if (!Array.isArray(said?.answer)) throw new Error("The page did not say where what of it is");
      ms += said.ms;
      return said.answer;
    };
    const own = await ask<ScrollArea>(SCROLL_AREAS_FUNCTION, [isQuick]);
    const fields = isQuick ? undefined : await ask<Box>(TEXT_FIELDS_FUNCTION);
    const all = (areas: ScrollArea[]) => ({ areas, ...(fields && { fields }), ms });
    if (depth === DEEPEST) return all(own);
    const asked = own
      .filter(({ blind, w, h }) => blind && w >= LEAST_SIDE_PX && h >= LEAST_SIDE_PX)
      .slice(-MOST_FRAMES);
    const inside = new Map<ScrollArea, ScrollArea[]>();
    for (const frame of asked) {
      // One that is just going away, or has not begun, stays unknown.
      const id = await frameAt(sessionId, frameId, frame.blind!.hit).catch(() => undefined);
      if (id === undefined) continue;
      const other = deps.sessionFor(id);
      const inner = await read(other ?? sessionId, isQuick, id, depth + 1).catch(() => null);
      if (inner === null) continue;
      ms += inner.ms;
      inside.set(
        frame,
        inner.areas.flatMap((area) => placed(area, frame) ?? []),
      );
      // What a phone types in the copy of a page of another origin does not reach that: the picture's does.
      if (other === undefined || other === sessionId)
        fields?.push(...(inner.fields ?? []).flatMap((field) => within(field, frame) ?? []));
    }
    return all(own.flatMap((area) => [...(inside.get(area) ?? []), area]));
  };
  return (sessionId: string, isQuick: boolean): Promise<Answer> => read(sessionId, isQuick);
}

/** A box of the document that begins at the frame, where the page shows it; null when it does not. */
function within(box: Box, frame: ScrollArea): Box | null {
  const from = frame.blind!;
  const left = Math.max(frame.x, Math.ceil(box.x + from.x));
  const top = Math.max(frame.y, Math.ceil(box.y + from.y));
  const right = Math.min(frame.x + frame.w, Math.floor(box.x + box.w + from.x));
  const bottom = Math.min(frame.y + frame.h, Math.floor(box.y + box.h + from.y));
  if (right <= left || bottom <= top) return null;
  return { x: left, y: top, w: right - left, h: bottom - top };
}

function placed(area: ScrollArea, frame: ScrollArea): ScrollArea | null {
  const box = within(area, frame);
  if (box === null) return null;
  const from = frame.blind!;
  const { blind } = area;
  return {
    ...area,
    ...box,
    ...(blind && { blind: { ...blind, x: blind.x + from.x, y: blind.y + from.y } }),
    still: area.still.map((box) => ({
      ...box,
      x: Math.floor(box.x + from.x),
      y: Math.floor(box.y + from.y),
    })),
  };
}

export interface AreaWatchDeps {
  /** Asks the page, or only what has come over its text. Rejects when it is gone or takes too long. */
  read(tab: TabId, isQuick: boolean): Promise<Answer | undefined>;
  publish(tab: TabId, areas: PageAreas): void;
  /** The page is asked now, after the pictures sent so far, or has answered. */
  asked(tab: TabId, answered: boolean): void;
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

/** What the page has said to stay over an area, and since when that is not so any more. */
interface Lying extends Box {
  since?: number;
}
type Lay = Map<string, Lying[]>;

/** Adds to what stays over the areas what did so until lately, and gives all of it for the next time. */
function withGone(areas: ScrollArea[], before: Lay, at: number): { areas: ScrollArea[]; lay: Lay } {
  const keyOf = ({ x, y, w, h }: Box) => [x, y, w, h].join();
  const lay: Lay = new Map();
  const goneOf = (key: string, still: readonly Box[]) =>
    (before.get(key) ?? [])
      .filter((one) => !still.some((box) => keyOf(box) === keyOf(one)))
      .map((one) => ({ ...one, since: one.since ?? at }))
      .filter(({ since }) => at - since < ON_THE_WAY_MS);
  // An area that is not known for a moment has them, too.
  for (const key of before.keys()) {
    const gone = goneOf(key, []);
    if (gone.length > 0) lay.set(key, gone);
  }
  const told = areas.map((area) => {
    const key = keyOf(area);
    const gone = goneOf(key, area.still);
    lay.set(key, [...area.still, ...gone]);
    const [left, top] = [Math.min(...gone.map(({ x }) => x)), Math.min(...gone.map(({ y }) => y))];
    const all = {
      x: left,
      y: top,
      w: Math.max(...gone.map(({ x, w }) => x + w)) - left,
      h: Math.max(...gone.map(({ y, h }) => y + h)) - top,
    };
    const boxes = (gone.length > MOST_GONE ? [all] : gone).map(({ x, y, w, h }) => ({
      ...{ x, y, w, h },
      gone: true as const,
    }));
    return boxes.length === 0 ? area : { ...area, still: [...area.still, ...boxes] };
  });
  return { areas: told, lay };
}

/** How far down each area is says nothing new while the page scrolls. */
const withoutTop = (key: string, value: unknown) => (key === "top" ? undefined : value);

interface Watched {
  /** What was sent last. */
  sent?: PageAreas;
  fields?: Box[];
  lay: Lay;
  timer?: ReturnType<typeof setTimeout>;
  /** When the page first changed after it was last asked everything. */
  since?: number;
  /** There is a picture that was sent after it was last asked anything. */
  hasNew?: boolean;
  scrolledAt: number;
  covered?: boolean;
  asking: boolean;
  /** Not to be asked before, and not even quickly. */
  notBefore: number;
  notQuicklyBefore: number;
}

export function createAreaWatch(deps: AreaWatchDeps): AreaWatch {
  const now = deps.now ?? Date.now;
  const tabs = new Map<TabId, Watched>();

  const schedule = (tab: TabId, state: Watched) => {
    clearTimeout(state.timer);
    const at = now();
    state.since ??= at;
    const scrolls = at < state.scrolledAt + SCROLLED_MS;
    const isQuick = scrolls && state.hasNew === true;
    const longest = scrolls ? Infinity : state.since + LONGEST_WAIT_MS;
    const due = isQuick
      ? Math.max(at, state.notQuicklyBefore)
      : Math.max(Math.min(at + REST_MS, longest), state.notBefore);
    state.timer = setTimeout(() => void ask(tab, state, isQuick), due - at);
    state.timer.unref?.();
  };
  const ask = async (tab: TabId, state: Watched, isQuick: boolean) => {
    if (state.asking || state.covered) return;
    state.asking = true;
    state.hasNew = false;
    if (!isQuick) delete state.since;
    const at = now();
    deps.asked(tab, false);
    const answer = await deps.read(tab, isQuick).catch(() => undefined);
    state.asking = false;
    if (tabs.get(tab) !== state || state.covered) return;
    if (answer !== undefined) {
      const { ms, fields = state.fields } = answer;
      const { areas, lay } = withGone(answer.areas, state.lay, at);
      const said = { areas, ...(fields && { fields }) };
      state.lay = lay;
      state.fields = fields;
      state.notBefore = Math.max(state.notBefore, now() + ms / COST_SHARE);
      if (isQuick) state.notQuicklyBefore = now() + ms / SCROLLING_SHARE;
      const text = (areas?: PageAreas) => JSON.stringify(areas, isQuick ? withoutTop : undefined);
      if (text(said) !== text(state.sent)) {
        deps.publish(tab, said);
        state.sent = said;
      }
      deps.asked(tab, true);
    } else {
      state.since ??= now();
      state.notBefore = state.notQuicklyBefore = now() + RETRY_MS;
    }
    if (state.since !== undefined) schedule(tab, state);
    else if ([...state.lay.values()].some((all) => all.some(({ since }) => since !== undefined))) {
      state.timer = setTimeout(() => void ask(tab, state, false), ON_THE_WAY_MS);
      state.timer.unref?.();
    }
  };

  const changed = (tab: TabId) => {
    const state = tabs.get(tab);
    if (state === undefined) return;
    state.hasNew = true;
    if (state.asking) state.since ??= now();
    else schedule(tab, state);
  };

  return {
    begin(tab) {
      const state: Watched = tabs.get(tab) ?? {
        lay: new Map(),
        asking: false,
        notBefore: 0,
        notQuicklyBefore: 0,
        scrolledAt: -Infinity,
      };
      tabs.set(tab, state);
      delete state.sent;
      schedule(tab, state);
    },
    changed,
    scrolled(tab) {
      const state = tabs.get(tab);
      if (state === undefined) return;
      state.scrolledAt = now();
      if (!state.asking) schedule(tab, state);
    },
    covered(tab, covered) {
      const state = tabs.get(tab);
      if (state === undefined) return;
      state.covered = covered;
      delete state.sent;
      if (covered) deps.publish(tab, { areas: [], fields: [] });
      else schedule(tab, state);
    },
    stop(tab) {
      clearTimeout(tabs.get(tab)?.timer);
      tabs.delete(tab);
    },
  };
}
