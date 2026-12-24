// A page that is really hidden and shown again, as by a minimised window: `document.hidden`, no
// frames and slow timers. Playwright keeps every page visible, and no public option turns it off.
import type { Page } from "playwright";

export async function pageVisibility(page: Page) {
  const { _connection: connection } = page as unknown as {
    _connection: {
      toImpl(page: Page): {
        delegate: {
          _mainFrameSession: {
            _client: { send(method: string, params: { enabled: boolean }): Promise<unknown> };
          };
        };
      };
    };
  };
  const own = connection.toImpl(page).delegate._mainFrameSession._client;
  await own.send("Emulation.setFocusEmulationEnabled", { enabled: false });
  const cdp = await page.context().newCDPSession(page);
  const { windowId } = await cdp.send("Browser.getWindowForTarget");
  const set = async (hidden: boolean) => {
    const windowState = hidden ? "minimized" : "normal";
    await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState } });
    await page.waitForFunction((wanted) => document.hidden === wanted, hidden, { polling: 10 });
  };
  return { hide: () => set(true), show: () => set(false) };
}
