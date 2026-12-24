/**
 * How large a session's pages are. A page fills its browser window, but for Claude's side panel
 * (claude-extension.ts): the panel has no window of its own, and takes some of the one its page is in.
 */
import type { Viewport } from "@mirror/protocol";
import type { CdpSend, TargetRef } from "../types";
import { pageMetrics, type PagePlatform } from "./screen-metrics";

/** What Chromium's side panel takes of its window's width, borders included. */
const SIDE_PANEL_WIDTH = 386;

export interface WindowSizeDeps extends PagePlatform {
  targets: ReadonlyMap<string, TargetRef>;
  send: CdpSend;
  sendBrowser(method: string, params: Record<string, unknown>): Promise<unknown>;
}

export function createWindowSizes(deps: WindowSizeDeps) {
  const windowIds = new Map<string, number>();
  const isPanel = (tab: string) => deps.targets.get(tab)?.panel === true;
  const hasPanel = (tab: string) =>
    [...deps.targets.values()].some((target) => target.panel && target.openerTabId === tab);
  const windowOf = async (tab: string): Promise<number> => {
    let windowId = windowIds.get(tab);
    if (windowId === undefined) {
      ({ windowId } = (await deps.sendBrowser("Browser.getWindowForTarget", {
        targetId: tab,
      })) as { windowId: number });
      windowIds.set(tab, windowId);
    }
    return windowId;
  };
  /** The page goes on at this size, whatever happens to its window. */
  const keep = async (tab: string, size: Viewport): Promise<void> => {
    const session = deps.targets.get(tab)?.sessionId;
    if (session === undefined) return;
    const { fitsWindow, override } = pageMetrics({ ...size, zoom: 1, grabbing: false }, deps);
    // A page that fits its window has the density of that, whatever the viewer's is.
    const metrics = fitsWindow ? { ...override, deviceScaleFactor: 0 } : override;
    await deps.send(session, "Emulation.setDeviceMetricsOverride", metrics);
  };
  return {
    keep,
    isPanel,
    /** Whether something else is in the tab's window with it. */
    shared: (tab: string) => isPanel(tab) || hasPanel(tab),
    /** Gives the page this size: that of its window's contents, where it has them to itself. */
    async resize(tab: string, width: number, height: number): Promise<void> {
      const size = { w: width, h: height, dpr: 1 };
      if (isPanel(tab)) return keep(tab, size);
      const beside = hasPanel(tab);
      await deps.sendBrowser("Browser.setContentsSize", {
        windowId: await windowOf(tab),
        // The window is as large as without the panel: a site sees that, and the screen's size.
        width: beside ? Math.max(1, width - SIDE_PANEL_WIDTH) : width,
        height,
      });
      if (beside) await keep(tab, size);
    },
    forget: (tab: string) => void windowIds.delete(tab),
  };
}
