import { vi } from "vitest";
import type { TargetRef } from "../types";
import type { BrowserHandle } from "./launch";

/**
 * A Chrome with one window per createTarget. While `state.stuck` it refuses to close them, and
 * without `state.extensions` to install one.
 */
export function fakeChrome() {
  const attached = new Set<(target: TargetRef) => void>();
  const detached = new Set<(target: TargetRef) => void>();
  const pages = new Map<string, TargetRef>();
  const state = { stuck: false, extensions: true };
  const sendBrowser = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
    if (method === "Target.createTarget") {
      const targetId = `page-${pages.size + 1}`;
      const target: TargetRef = { targetId, sessionId: `cdp-${targetId}`, type: "page" };
      pages.set(targetId, target);
      for (const callback of attached) callback(target);
      return { targetId };
    }
    if (method === "Target.closeTarget") {
      if (state.stuck) return { success: false };
      const target = pages.get(String(params.targetId))!;
      for (const callback of detached) callback(target);
      return { success: true };
    }
    if (method === "Extensions.loadUnpacked" && !state.extensions)
      throw new Error("No extensions here");
    return {};
  });
  const close = vi.fn(async () => {});
  const browser = {
    send: async () => ({}),
    sendBrowser,
    onAttached: (callback: (target: TargetRef) => void) => attached.add(callback),
    onDetached: (callback: (target: TargetRef) => void) => detached.add(callback),
    onTargetInfoChanged: () => {},
    onSessionEvent: () => () => {},
    onBrowserEvent: () => () => {},
    close,
    kill: close,
  } as unknown as BrowserHandle;
  return { browser, state, sendBrowser, close };
}
