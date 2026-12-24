/**
 * Browser-level page zoom, which is what lets the picture reach device resolution.
 *
 * The picture has the pixels of the window. A window twice as wide at 200% zoom shows the page
 * exactly as a 2x display does: same layout, same devicePixelRatio, hairlines and native menus
 * included. Emulated density draws none of these: the page lays out at 1x and is then enlarged.
 *
 * Zoom normally belongs to a site across the whole profile, which would reshape every other session's
 * page. Only an extension can limit it to one tab, and CDP has no command for that, so the gateway
 * asks its own extension's worker (extension.ts). A window for a tab of its own is the same case.
 */
import { withDeadline } from "../deadline";
import type { CdpSend, TargetRef } from "../types";
import type { Bounds } from "./pixel-window";

/** Chromium's zoom steps. */
export const ZOOM_LEVELS = [1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3] as const;
const MAX_ZOOMED_SIDE = 3840;
/** The worker answers within milliseconds; one that has crashed never does. */
const ANSWER_MS = 3_000;

/** The largest step not above the viewer's density that keeps the picture encodable. */
export function zoomLevelFor(dpr: number, w: number, h: number): number {
  let chosen = 1;
  for (const level of ZOOM_LEVELS)
    if (level <= dpr + 0.01 && w * level <= MAX_ZOOMED_SIDE && h * level <= MAX_ZOOMED_SIDE)
      chosen = level;
  return chosen;
}

/** The extension's part. Only the debugging targets' list knows which tab a CDP target is. */
export const ZOOM_WORKER = `
let turn = Promise.resolve();
// One at a time: the settings of a second would make a zoom of the whole site look like the tab's own.
const inTurn = (task) => async (targetId, ...rest) => {
  const run = async () => {
    const targets = await chrome.debugger.getTargets();
    const { tabId } = targets.find(({ id }) => id === targetId) ?? {};
    if (tabId === undefined) throw new Error("The page has no tab the extension can see");
    await task(tabId, ...rest);
  };
  await (turn = turn.catch(() => {}).then(run));
};
globalThis.ownWindow = inTurn(async (tabId, bounds) => {
  const { windowId } = await chrome.tabs.get(tabId);
  const { length } = await chrome.tabs.query({ windowId });
  if (length > 1) await chrome.windows.create({ tabId, focused: false, ...bounds });
});
globalThis.zoomPage = inTurn(async (tabId, level) => {
  // A page that comes in between ends the tab's own zoom, and the level goes to its whole site, in
  // every session of the profile and for good. It is taken back there, as is one from before.
  const ownZoom = async (id) => (await chrome.tabs.getZoomSettings(id)).scope === "per-tab";
  const freeSite = async (id) => {
    if (!(await ownZoom(id)) && (await chrome.tabs.getZoom(id)) !== 1)
      await chrome.tabs.setZoom(id, 0);
  };
  await freeSite(tabId);
  for (let turn = 0; turn < 3; turn++) {
    await chrome.tabs.setZoomSettings(tabId, { mode: "automatic", scope: "per-tab" });
    await chrome.tabs.setZoom(tabId, level);
    if (await ownZoom(tabId)) return;
    // The tab may be on yet another site by now, so any tab of the one that has it will do.
    for (const { id } of await chrome.tabs.query({})) await freeSite(id).catch(() => {});
  }
  throw new Error("The tab does not keep a zoom of its own");
});
`;

const DRAWN = `async (frames, level) => {
  const frame = () => new Promise((drawn) => requestAnimationFrame(drawn));
  while (level !== null && Math.abs(devicePixelRatio - level) >= 0.01) await frame();
  for (let count = 0; count < frames; count++) await frame();
}`;

/**
 * Where the reader is, before the page takes another shape: what lies in the middle, from the innermost
 * element to what scrolls it, or the end of that. Kept in the private world.
 */
const NOTE_PLACE = `() => {
  const scrolls = (box) =>
    box.scrollHeight > box.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(box).overflowY);
  const around = [];
  let box = document.elementFromPoint(innerWidth / 2, innerHeight * 0.4);
  for (; box && !scrolls(box); box = box.parentElement)
    around.push([box, box.getBoundingClientRect().top]);
  box ??= document.scrollingElement;
  if (!box) return;
  const atEnd = box.scrollTop > 0 && box.scrollHeight - box.clientHeight - box.scrollTop < 2;
  globalThis.readersPlace = { box, around, atEnd };
}`;
const TAKE_PLACE = `async () => {
  const { box, around, atEnd } = globalThis.readersPlace ?? {};
  delete globalThis.readersPlace;
  const frame = () => new Promise((drawn) => requestAnimationFrame(drawn));
  await frame();
  if (!box?.isConnected) return;
  // A list that loads as it scrolls may have let go of the innermost ones meanwhile.
  const [element, top] = around.find(([element]) => element.isConnected) ?? [];
  const before = box.scrollTop;
  if (atEnd) box.scrollTo({ top: box.scrollHeight, behavior: "instant" });
  else if (element)
    box.scrollBy({ top: element.getBoundingClientRect().top - top, behavior: "instant" });
  if (box.scrollTop === before) return;
  await frame();
  await frame();
}`;

type Page = Pick<TargetRef, "targetId" | "sessionId">;

export interface BrowserZoom {
  /** Zooms this page's tab alone, until its next document. The page takes it a moment later. */
  set(page: Page, level: number): Promise<void>;
  /** Moves a page's tab out of a window it shares with others, into a new one. */
  ownWindow(targetId: string, bounds: Required<Bounds>): Promise<void>;
  /**
   * Resolves once the page has drawn this many frames, at a zoom that was set if one is given. It
   * reports the zoom as its density, as the window has a density of 1. Rejects when the page goes
   * first.
   */
  drawn(page: Page, frames: number, level?: number): Promise<unknown>;
  /** Notes where the reader is, as another zoom makes the page wider for a moment. */
  notePlace(page: Page): Promise<unknown>;
  /** Scrolls back to there, and resolves once that is drawn. */
  takePlace(page: Page): Promise<unknown>;
}

export interface BrowserZoomDeps {
  /** Attaches to the extension's worker; undefined while that is not there. */
  attach(): Promise<string | undefined>;
  send: CdpSend;
  /** Runs a function in the private world of a page's frame, and waits for its promise. */
  inPage(
    sessionId: string,
    functionDeclaration: string,
    options: { frameId: string; args: readonly unknown[] },
  ): Promise<unknown>;
}

export function createBrowserZoom({ attach, send, inPage }: BrowserZoomDeps): BrowserZoom {
  let session: Promise<string | undefined> | undefined;
  const ask = async (expression: string): Promise<void> => {
    const worker = await (session ??= attach());
    if (worker === undefined) throw new Error("The extension's worker is not there");
    const { exceptionDetails: failed } = (await send(worker, "Runtime.evaluate", {
      expression,
      awaitPromise: true,
    })) as { exceptionDetails?: { text: string; exception?: { description?: string } } };
    if (failed) throw new Error(failed.exception?.description ?? failed.text);
  };
  const call = async (name: string, targetId: string, argument: unknown): Promise<void> => {
    const expression = `${name}(${JSON.stringify(targetId)}, ${JSON.stringify(argument)})`;
    // A worker that crashed was loaded again: its old session says nothing about the new one.
    for (let again = session !== undefined; ; again = false)
      try {
        return await withDeadline(ask(expression), ANSWER_MS, "The extension does not answer");
      } catch (error) {
        session = undefined;
        if (!again) throw error;
      }
  };
  // A page's main frame has the id of its target.
  const inMainFrame = ({ targetId, sessionId }: Page, source: string, ...args: unknown[]) =>
    inPage(sessionId, source, { frameId: targetId, args });
  return {
    set: ({ targetId }, level) => call("zoomPage", targetId, level),
    ownWindow: (targetId, bounds) => call("ownWindow", targetId, bounds),
    drawn: (page, frames, level) => inMainFrame(page, DRAWN, frames, level ?? null),
    notePlace: (page) => inMainFrame(page, NOTE_PLACE),
    takePlace: (page) => inMainFrame(page, TAKE_PLACE),
  };
}
