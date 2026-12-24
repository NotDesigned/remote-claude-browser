/**
 * How large a session's pages are: as the contents of their windows. Claude's side panel
 * (claude-extension.ts) is a page without a window of its own. Its window is wider by it, so that the
 * page beside it keeps its size and still says of itself and the screen what its browser says.
 */
import type { CdpSend, TargetRef } from "../types";

export interface WindowSizeDeps {
  targets: ReadonlyMap<string, TargetRef>;
  send: CdpSend;
  sendBrowser(method: string, params: Record<string, unknown>): Promise<unknown>;
}

export function createWindowSizes({ targets, send, sendBrowser }: WindowSizeDeps) {
  const windowIds = new Map<string, number>();
  const isPanel = (tab: string) => targets.get(tab)?.panel === true;
  return {
    isPanel,
    hasPanel: (tab: string) =>
      [...targets.values()].some((target) => target.panel && target.openerTabId === tab),
    async resize(tab: string, width: number, height: number): Promise<void> {
      if (isPanel(tab)) {
        const size = { width, height, deviceScaleFactor: 0, mobile: false };
        await send(targets.get(tab)!.sessionId, "Emulation.setDeviceMetricsOverride", size);
        return;
      }
      let windowId = windowIds.get(tab);
      if (windowId === undefined) {
        const found = await sendBrowser("Browser.getWindowForTarget", { targetId: tab });
        ({ windowId } = found as { windowId: number });
        windowIds.set(tab, windowId);
      }
      // It is the page that gets this size, and not all of what the window holds.
      await sendBrowser("Browser.setContentsSize", { windowId, width, height });
    },
    forget: (tab: string) => void windowIds.delete(tab),
  };
}
