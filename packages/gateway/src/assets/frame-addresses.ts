/**
 * Which frame shows which address, noted from what Chromium tells of every navigation. Asked for its
 * frames, a page answers only when its main thread is free, and each picture and font of a page that
 * was still starting waited for that.
 */
import type { BrowserHandle } from "../browser/launch";

/** A frame, and the session that answers for it. */
export interface Frame {
  sessionId: string;
  frameId: string;
}

/** The frame that shows an asset's document, and the tab's main frame. */
export interface AssetFrames {
  owner: Frame;
  main: Frame;
}

/** Frames past this many are not noted, and asked for as before. */
const MAX_FRAMES = 256;
/** A page that routes by itself has many addresses in one document, and its assets name any. */
const MAX_ADDRESSES = 64;

export const withoutFragment = (address: string): string => address.replace(/#.*/s, "");

export type FrameAddresses = ReturnType<typeof createFrameAddresses>;

export function createFrameAddresses(
  browser: Pick<BrowserHandle, "onSessionEvent" | "onDetached">,
) {
  /** By session: its frames, each with the addresses its document has had. */
  const sessions = new Map<
    string,
    Map<string, { parentId: string | undefined; addresses: Set<string> }>
  >();
  /** The main frame of each page's session. */
  const mains = new Map<string, string>();

  browser.onSessionEvent("Page.frameNavigated", (sessionId, { frame }) => {
    let frames = sessions.get(sessionId);
    if (!frames) sessions.set(sessionId, (frames = new Map()));
    // The session's own frame: its new document took all the others along.
    if (frame.parentId === undefined || !frames.has(frame.parentId)) frames.clear();
    if (frame.parentId === undefined) mains.set(sessionId, frame.id);
    if (frames.size < MAX_FRAMES || frames.has(frame.id))
      frames.set(frame.id, {
        parentId: frame.parentId,
        addresses: new Set([withoutFragment(frame.url)]),
      });
  });
  // Removed, or shown by another process from now on. One put back is another frame, though it shows
  // the same address, and what was in the old one is gone with it.
  browser.onSessionEvent("Page.frameDetached", (sessionId, { frameId }) => {
    const frames = sessions.get(sessionId);
    const drop = (id: string) => {
      frames?.delete(id);
      for (const [inner, { parentId }] of frames ?? []) if (parentId === id) drop(inner);
    };
    drop(frameId);
  });
  browser.onSessionEvent("Page.navigatedWithinDocument", (sessionId, { frameId, url }) => {
    const addresses = sessions.get(sessionId)?.get(frameId)?.addresses;
    if (!addresses) return;
    addresses.add(withoutFragment(url));
    if (addresses.size > MAX_ADDRESSES) addresses.delete(addresses.values().next().value!);
  });
  browser.onDetached(({ sessionId }) => {
    sessions.delete(sessionId);
    mains.delete(sessionId);
  });

  const showing = (sessionId: string, address: string): Frame | undefined => {
    for (const [frameId, { addresses }] of sessions.get(sessionId) ?? [])
      if (addresses.has(address)) return { sessionId, frameId };
    return undefined;
  };
  return {
    /** Whether a frame of the session shows the address, or its document has had it. */
    shows: (sessionId: string, address: string): boolean =>
      showing(sessionId, withoutFragment(address)) !== undefined,
    /**
     * The frames for an asset of a tab whose page has the session `page`, and whose frames have
     * `others`; undefined when only the page can tell.
     */
    forAsset(page: string, others: readonly string[], address?: string): AssetFrames | undefined {
      const frameId = mains.get(page);
      if (frameId === undefined) return undefined;
      const main = { sessionId: page, frameId };
      if (address === undefined) return { owner: main, main };
      const wanted = withoutFragment(address);
      for (const sessionId of [page, ...others]) {
        const owner = showing(sessionId, wanted);
        if (owner) return { owner, main };
      }
      return undefined;
    },
  };
}
