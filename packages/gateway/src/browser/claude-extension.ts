/**
 * Anthropic's extension "Claude" in the browser of a profile that has it switched on. The runtime
 * has the browser install it (deploy/browser-filesystem.sh); the gateway only presses its button
 * and shows what it opens.
 *
 * Its side panel works on the tab it was opened for, and in a tab of its own it only says that it is
 * not available there. So the browser really opens it, beside that tab in the same window, and the
 * workbench lists it as a tab.
 */
import { setTimeout as delay } from "node:timers/promises";
import type { Extension } from "./extension";
import type { BrowserHandle } from "./launch";

const CLAUDE_EXTENSION_ID = "fcoeoabgfenejglbffodgkkbkcdhcgfn";
/** From the press to the panel; a fifth of a second is usual, and its worker may have to start. */
const PANEL_WAIT_MS = 5_000;
const POLL_MS = 50;

export interface ClaudeExtension {
  /**
   * Presses its button for the page its window shows and returns its panel's target. Fails at once
   * while the browser is still fetching the extension, as on its first start with it.
   */
  openPanel(targetId: string): Promise<string>;
  /** Of a tab: the pages beside it in its window, and whether it is the one the window shows. */
  placeOf(targetId: string): Promise<{ beside: string[]; front: boolean }>;
}

// These run in the gateway's own extension: only an extension knows which target is which tab.
const PLACE = `async (id) => {
  const pages = new Map((await chrome.debugger.getTargets()).map((t) => [t.tabId, t.id]));
  const tab = [...pages].find(([, page]) => page === id)[0];
  const { windowId, active } = await chrome.tabs.get(tab);
  const others = (await chrome.tabs.query({ windowId })).filter((other) => other.id !== tab);
  return { front: active, beside: others.map((other) => pages.get(other.id)) };
}`;
/** The panel is in no tab; its address names the one it works on. */
const PANEL = `async (id, page) => {
  const { enabled } = await chrome.management.get(id).catch(() => ({ enabled: false }));
  const targets = await chrome.debugger.getTargets();
  const { tabId } = targets.find((target) => target.id === page);
  const panel = targets.find((target) => target.tabId === undefined && target.type === "page" &&
    target.url.startsWith("chrome-extension://" + id + "/") &&
    new URL(target.url).searchParams.get("tabId") === String(tabId));
  return { installed: enabled, panel: panel?.id };
}`;

export function createClaudeExtension(
  browser: Pick<BrowserHandle, "sendBrowser">,
  own: Pick<Extension, "call">,
  id = CLAUDE_EXTENSION_ID,
): ClaudeExtension {
  const send = browser.sendBrowser!;
  const windowOf = async (targetId: string) =>
    ((await send("Browser.getWindowForTarget", { targetId })) as { windowId: number }).windowId;
  /** Chromium takes the press for a target of the type "tab", which it relates to no page's. */
  const tabOf = async (page: string): Promise<string> => {
    const { targetInfos } = (await send("Target.getTargets", { filter: [{ type: "tab" }] })) as {
      targetInfos: { targetId: string; embedderData?: { tabActive?: boolean } }[];
    };
    const wanted = await windowOf(page);
    let found: string | undefined;
    for (const { targetId, embedderData } of targetInfos) {
      if ((await windowOf(targetId).catch(() => undefined)) !== wanted) continue;
      if (embedderData?.tabActive) return targetId;
      found ??= targetId;
    }
    if (found === undefined) throw new Error("The page is in no window");
    return found;
  };
  return {
    placeOf: (target) => own.call(PLACE, target) as ReturnType<ClaudeExtension["placeOf"]>,
    async openPanel(page) {
      const look = () =>
        own.call(PANEL, id, page) as Promise<{ installed: boolean; panel?: string }>;
      // Pressing the button of an extension that is not there crashes the browser.
      if (!(await look()).installed) throw new Error("The Claude extension is not installed");
      // Also with the panel there already, which its window may have stopped showing: it is the same.
      await send("Extensions.triggerAction", { id, targetId: await tabOf(page) });
      for (const until = Date.now() + PANEL_WAIT_MS; Date.now() < until; await delay(POLL_MS)) {
        const { panel } = await look();
        if (panel !== undefined) return panel;
      }
      throw new Error("The Claude extension opened no panel");
    },
  };
}
