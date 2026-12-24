import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { createBrowserZoom, ZOOM_WORKER, zoomLevelFor } from "./browser-zoom";

describe("zoom levels", () => {
  it("follows the display density without going over it", () => {
    expect(zoomLevelFor(1, 1440, 900)).toBe(1);
    expect(zoomLevelFor(1.25, 1920, 1080)).toBe(1.25);
    expect(zoomLevelFor(2, 1440, 900)).toBe(2);
    expect(zoomLevelFor(2.625, 400, 800)).toBe(2.5);
    expect(zoomLevelFor(3, 390, 780)).toBe(3);
    expect(zoomLevelFor(4, 390, 780)).toBe(3);
  });

  it("stops where the picture would get too large to encode", () => {
    expect(zoomLevelFor(2, 2560, 1440)).toBe(1.5);
    expect(zoomLevelFor(2, 3840, 2160)).toBe(1);
  });
});

const PAGE = { targetId: "page", sessionId: "page-session" };

/** The gateway's part and the extension's, with the page's private world left out. */
function setup(tabs = [{ id: "other", tabId: 1 }, { id: "page", tabId: 9 }, { id: "worker" }]) {
  const calls: unknown[][] = [];
  const site = { level: 1 };
  /** So many times a new page ends the tab's own zoom just before a level is set. */
  const newPages = { left: 0 };
  let own: number | undefined;
  /** The tabs of the window that every tab is in. */
  const inWindow = [{ id: 1 }, { id: 9 }];
  const workers = new Map<string, vm.Context>();
  const load = (session: string) => {
    const context = vm.createContext({
      chrome: {
        debugger: { getTargets: async () => tabs },
        tabs: {
          async setZoomSettings(...args: unknown[]) {
            calls.push(["settings", ...args]);
            own = site.level;
          },
          async setZoom(tabId: number, level: number) {
            calls.push(["zoom", tabId, level]);
            if (level > 0 && newPages.left-- > 0) own = undefined;
            if (own === undefined) site.level = level || 1;
            else own = level || 1;
          },
          getZoomSettings: async () => ({ scope: own === undefined ? "per-origin" : "per-tab" }),
          getZoom: async () => own ?? site.level,
          get: async () => ({ windowId: 4 }),
          query: async ({ windowId }: { windowId?: number }) =>
            windowId === undefined ? [{ id: 9 }] : inWindow,
        },
        windows: { create: async (options: object) => void calls.push(["window", options]) },
      },
    });
    vm.runInContext(ZOOM_WORKER, context);
    workers.set(session, context);
  };
  const attach = vi.fn(async () => [...workers.keys()].at(-1));
  const inPage = vi.fn(async () => undefined);
  const zoom = createBrowserZoom({
    attach,
    inPage,
    async send(session, _method, params) {
      const context = workers.get(session);
      if (context === undefined) throw new Error("Session closed");
      try {
        await (vm.runInContext(params!.expression as string, context) as Promise<void>);
        return {};
      } catch (error) {
        const { message } = error as Error;
        return { exceptionDetails: { text: "Uncaught", exception: { description: message } } };
      }
    },
  });
  return {
    inWindow,
    zoom,
    calls,
    site,
    newPages,
    zoomOfTab: () => own,
    workers,
    load,
    attach,
    inPage,
  };
}

describe("browser zoom through the extension", () => {
  it("zooms only the tab of the page asked for", async () => {
    const { zoom, calls, load, attach } = setup();
    load("worker-1");
    await zoom.set(PAGE, 2);
    await zoom.set(PAGE, 1);
    expect(JSON.parse(JSON.stringify(calls))).toEqual([
      ["settings", 9, { mode: "automatic", scope: "per-tab" }],
      ["zoom", 9, 2],
      ["settings", 9, { mode: "automatic", scope: "per-tab" }],
      ["zoom", 9, 1],
    ]);
    expect(attach).toHaveBeenCalledTimes(1);
  });

  it("never leaves a zoom on the whole site, however pages come in between", async () => {
    const { zoom, site, newPages, zoomOfTab, load } = setup();
    load("worker-1");
    newPages.left = 1;
    await zoom.set(PAGE, 2);
    expect([zoomOfTab(), site.level]).toEqual([2, 1]);

    newPages.left = 20;
    await expect(zoom.set(PAGE, 2)).rejects.toThrow("a zoom of its own");
    expect(site.level).toBe(1);
  });

  it("leaves none there either when the next page asks for its zoom meanwhile", async () => {
    const { zoom, site, newPages, zoomOfTab, load } = setup();
    load("worker-1");
    for (let steps = 0; steps < 40; steps++) {
      newPages.left = 1;
      const first = zoom.set(PAGE, 2);
      for (let step = 0; step < steps; step++) await Promise.resolve();
      await Promise.all([first, zoom.set(PAGE, 2)]);
      expect([steps, zoomOfTab(), site.level]).toEqual([steps, 2, 1]);
    }
  });

  it("moves a tab out of a window it shares, and leaves one that has its own", async () => {
    const { zoom, calls, inWindow, load } = setup();
    load("worker-1");
    const bounds = { left: 5, top: 5, width: 800, height: 600 };
    await zoom.ownWindow("page", bounds);
    const moved = ["window", { tabId: 9, focused: false, ...bounds }];
    expect(JSON.parse(JSON.stringify(calls))).toEqual([moved]);
    inWindow.shift();
    await zoom.ownWindow("page", bounds);
    expect(calls).toHaveLength(1);
  });

  it("frees a site from a zoom it was left with", async () => {
    const { zoom, site, zoomOfTab, load } = setup();
    load("worker-1");
    site.level = 2;
    await zoom.set(PAGE, 1.5);
    expect([zoomOfTab(), site.level]).toEqual([1.5, 1]);
  });

  it("finds the worker again after it crashed and was loaded anew", async () => {
    const { zoom, calls, workers, load } = setup();
    load("worker-1");
    await zoom.set(PAGE, 2);
    workers.delete("worker-1");
    load("worker-2");
    await zoom.set(PAGE, 1.5);
    expect(calls.at(-1)).toEqual(["zoom", 9, 1.5]);
  });

  it("says so when there is no worker, or no tab", async () => {
    const { zoom, load } = setup([]);
    await expect(zoom.set(PAGE, 2)).rejects.toThrow("worker is not there");
    load("worker-1");
    await expect(zoom.set(PAGE, 2)).rejects.toThrow("no tab");
  });

  it("asks the page's own document, in a private world, whether it is drawn at the zoom", async () => {
    const { zoom, inPage } = setup();
    await zoom.drawn(PAGE, 3, 2);
    const [session, source, options] = inPage.mock.calls[0] as unknown as [string, string, unknown];
    expect(session).toBe("page-session");
    expect(options).toEqual({ frameId: "page", args: [3, 2] });

    // A page that takes the zoom with its second frame.
    let frames = 0;
    const page = {
      devicePixelRatio: 1,
      requestAnimationFrame(draw: () => void) {
        if (++frames === 2) page.devicePixelRatio = 2;
        setImmediate(draw);
      },
    };
    const drawn = vm.runInNewContext(`(${source})`, page) as (
      frames: number,
      level: number | null,
    ) => Promise<void>;
    await drawn(3, 2);
    expect(frames).toBe(5);
    await drawn(3, null);
    expect(frames).toBe(8);
  });
});
