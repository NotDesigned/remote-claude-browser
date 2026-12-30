/**
 * Gateway navigation controls.
 * (The viewer side is viewer/src/chrome/urlbar.tsx; the two meet only at the wire.)
 *
 * Map `nav` Up msgs -> Page.navigate / getNavigationHistory + navigateToHistoryEntry /
 * Page.reload; emit `chrome` Down msgs from Page.frameNavigated / navigatedWithinDocument /
 * lifecycleEvent / frameStoppedLoading (loading spinner). navigatedWithinDocument (SPA routing)
 * updates the bar WITHOUT an epoch bump. Normalize user input (add scheme).
 */
import type { Down, Up } from "@mirror/protocol";
import type { Protocol } from "puppeteer-core";

import type { CdpSend, TargetRef } from "../types";
import type { BrowserHandle } from "./launch";

type NavMsg = Extract<Up, { t: "nav" }>;
export type ChromeMsg = Extract<Down, { t: "chrome" }>;

type SessionResolver = (tabId: string) => string | undefined;

interface HistoryEntry {
  id: number;
  url: string;
}

interface NavigationHistory {
  currentIndex: number;
  entries: HistoryEntry[];
}

interface FrameTreeResult {
  frameTree?: { frame?: { id?: unknown; url?: unknown; urlFragment?: unknown } };
}

/** What takes no longer than this needs no sign that it is under way. */
const SOON_MS = 200;

interface PageState {
  target: TargetRef;
  mainFrameId: string;
  url: string;
  /**
   * The address failed to load, and the page in the browser is Chromium's error page. It stays while
   * the address is tried again, which Chromium also does by itself: it then says nothing of another
   * failure.
   */
  failed: boolean;
  loading: boolean;
  /** How many navigations have begun: of an earlier one the address bar says nothing more. */
  begun: number;
  canBack: boolean;
  canFwd: boolean;
  queue: Promise<void>;
}

export interface NavigationController {
  handle(msg: NavMsg): Promise<void>;
  /**
   * Leaves a page, or closes it, with `go` once it is `ready` to be left. Until then it shows as loading,
   * unless that is at once: the press would seem to have done nothing.
   */
  leave(tab: string, ready: Promise<void>, go: () => Promise<void>): Promise<void>;
  /** Where each page is, as a newly connected viewer needs it: it heard none of what was told. */
  states(): ChromeMsg[];
  dispose(): void;
}

/** Workbench navigation opens web pages; local files and browser internals are not destinations. */
export function normalizeNavigationUrl(input: string): string {
  const url = input.trim();
  if (url === "") throw new Error("navigation URL is required");
  // `nas.example:5001` is a host with its port, though it reads like an address with a scheme.
  const hostAndPort = /^[a-z\d.-]+:\d+(?=[/?#]|$)/i.test(url);
  if (!hostAndPort && /^[a-z][a-z\d+.-]*:/i.test(url)) {
    if (/^https?:\/\//i.test(url) || url === "about:blank") return url;
    throw new Error("只能打开 HTTP 或 HTTPS 网页");
  }
  if (url.startsWith("//")) return `https:${url}`;
  return `https://${url}`;
}

function navigationHistory(value: unknown): NavigationHistory {
  if (typeof value !== "object" || value === null) {
    throw new Error("Page.getNavigationHistory returned no result");
  }
  const result = value as { currentIndex?: unknown; entries?: unknown };
  if (!Number.isInteger(result.currentIndex) || !Array.isArray(result.entries)) {
    throw new Error("Page.getNavigationHistory returned an invalid history");
  }
  const entries = result.entries.map((entry) => {
    if (typeof entry !== "object" || entry === null) {
      throw new Error("Page.getNavigationHistory returned an invalid entry");
    }
    const candidate = entry as { id?: unknown; url?: unknown };
    if (!Number.isInteger(candidate.id) || typeof candidate.url !== "string") {
      throw new Error("Page.getNavigationHistory returned an invalid entry");
    }
    return { id: candidate.id as number, url: candidate.url };
  });
  const currentIndex = result.currentIndex as number;
  if (currentIndex < 0 || currentIndex >= entries.length) {
    throw new Error("Page.getNavigationHistory returned an invalid current index");
  }
  return { currentIndex, entries };
}

async function navigateHistory(send: CdpSend, sessionId: string, offset: -1 | 1): Promise<void> {
  const history = navigationHistory(await send(sessionId, "Page.getNavigationHistory"));
  const entry = history.entries[history.currentIndex + offset];
  if (entry === undefined) return;
  await send(sessionId, "Page.navigateToHistoryEntry", { entryId: entry.id });
}

export function createNavHandler(
  send: CdpSend,
  resolveSession: SessionResolver = (tabId) => tabId,
): (msg: NavMsg) => Promise<void> {
  return async (msg) => {
    const sessionId = resolveSession(msg.tab);
    if (sessionId === undefined) throw new Error(`unknown navigation tab ${msg.tab}`);

    switch (msg.action) {
      case "go": {
        const result = (await send(sessionId, "Page.navigate", {
          url: normalizeNavigationUrl(msg.url ?? ""),
        })) as { errorText?: unknown; isDownload?: unknown } | undefined;
        // A download is reported as an aborted navigation, and this page simply stays.
        if (result?.isDownload === true) return;
        if (typeof result?.errorText === "string" && result.errorText !== "") {
          throw new Error(`Page.navigate failed: ${result.errorText}`);
        }
        return;
      }
      case "back":
        await navigateHistory(send, sessionId, -1);
        return;
      case "fwd":
        await navigateHistory(send, sessionId, 1);
        return;
      case "reload":
        await send(sessionId, "Page.reload");
        return;
      case "newtab":
      case "close":
      case "claude":
      case "ungroup":
      case "activate":
        // Tab commands (session/tabs.ts) handle these. Keeping them out of Page navigation keeps
        // this path from guessing at target lifecycle before the browser's bookkeeping completes.
        throw new Error(
          `navigation action ${msg.action} is handled by tab commands, not navigation`,
        );
    }
  };
}

function frameUrl(frame: Protocol.Page.Frame): string {
  // Like a browser's own address bar, keep what failed rather than chrome-error://chromewebdata/.
  return frame.unreachableUrl ?? `${frame.url}${frame.urlFragment ?? ""}`;
}

/**
 * Owns the targetId -> flat-session mapping and the Page event lane for navigation chrome.
 * Same-document navigation only changes URL/history state and emits `chrome`; it deliberately
 * has no AgentLink/TabHub dependency, so an SPA pushState cannot bump epoch or request snapshot.
 */
export function createNavigationController(
  browser: Pick<BrowserHandle, "send" | "onAttached" | "onDetached" | "onSessionEvent">,
  emit: (msg: ChromeMsg) => void,
): NavigationController {
  const pagesByTab = new Map<string, PageState>();
  const pagesBySession = new Map<string, PageState>();
  const unsubscribers: (() => void)[] = [];
  let disposed = false;

  const messageOf = (state: PageState): ChromeMsg => ({
    t: "chrome",
    tab: state.target.targetId,
    url: state.url,
    loading: state.loading,
    canBack: state.canBack,
    canFwd: state.canFwd,
    ...(state.failed ? { failed: true } : {}),
  });
  const emitState = (state: PageState): void => {
    if (!disposed) emit(messageOf(state));
  };

  const refreshHistory = async (state: PageState, useHistoryUrl = false): Promise<void> => {
    const history = navigationHistory(
      await browser.send(state.target.sessionId, "Page.getNavigationHistory"),
    );
    state.canBack = history.currentIndex > 0;
    state.canFwd = history.currentIndex + 1 < history.entries.length;
    if (useHistoryUrl) state.url = history.entries[history.currentIndex]?.url ?? state.url;
  };

  const enqueue = (state: PageState, task: () => Promise<void>): void => {
    state.queue = state.queue
      .then(async () => {
        if (disposed || pagesBySession.get(state.target.sessionId) !== state) return;
        await task();
      })
      // A target can disappear between notification and history lookup. Chrome updates are
      // best-effort event delivery; command handling still propagates its errors to the caller.
      .catch(() => undefined);
  };

  unsubscribers.push(
    browser.onSessionEvent("Page.frameStartedNavigating", (sessionId, event) => {
      const state = pagesBySession.get(sessionId);
      if (!state || event.frameId !== state.mainFrameId) return;
      // An OAuth callback on localhost can spend a long time failing to connect. Expose the
      // destination before that request finishes so its code can reach the owning CPA now.
      state.url = event.url;
      if (!event.navigationType.startsWith("reload")) state.failed = false;
      state.loading = true;
      state.begun += 1;
      emitState(state);
    }),
    browser.onSessionEvent("Page.frameStoppedLoading", (sessionId, event) => {
      const state = pagesBySession.get(sessionId);
      if (state === undefined || event.frameId !== state.mainFrameId) return;
      const { begun } = state;
      enqueue(state, async () => {
        // A page that came has said so (load). After a download, or when the person stays after all,
        // the tab still has the page it had.
        if (!state.loading || state.begun !== begun) return;
        state.loading = false;
        await refreshHistory(state, true).catch(() => undefined);
        emitState(state);
      });
    }),
    browser.onSessionEvent("Page.frameNavigated", (sessionId, event) => {
      const state = pagesBySession.get(sessionId);
      if (state === undefined || event.frame.parentId !== undefined) return;
      enqueue(state, async () => {
        state.mainFrameId = event.frame.id;
        state.url = frameUrl(event.frame);
        state.failed = event.frame.unreachableUrl !== undefined;
        state.loading = true;
        await refreshHistory(state).catch(() => undefined);
        emitState(state);
      });
    }),
    browser.onSessionEvent("Page.navigatedWithinDocument", (sessionId, event) => {
      const state = pagesBySession.get(sessionId);
      if (state === undefined) return;
      enqueue(state, async () => {
        // Check inside the per-page queue: frameNavigated/getFrameTree immediately before this
        // event may be the operation that discovers the main-frame id.
        if (event.frameId !== state.mainFrameId) return;
        state.url = event.url;
        await refreshHistory(state).catch(() => undefined);
        emitState(state);
      });
    }),
    browser.onSessionEvent("Page.lifecycleEvent", (sessionId, event) => {
      const state = pagesBySession.get(sessionId);
      if (state === undefined || (event.name !== "init" && event.name !== "load")) {
        return;
      }
      enqueue(state, async () => {
        if (event.frameId !== state.mainFrameId) return;
        state.loading = event.name === "init";
        await refreshHistory(state).catch(() => undefined);
        emitState(state);
      });
    }),
  );

  browser.onDetached((target) => {
    const state = pagesByTab.get(target.targetId);
    if (state?.target.sessionId !== target.sessionId) return;
    pagesByTab.delete(target.targetId);
    pagesBySession.delete(target.sessionId);
  });

  browser.onAttached((target) => {
    if (disposed || target.type !== "page") return;
    const previous = pagesByTab.get(target.targetId);
    if (previous !== undefined) pagesBySession.delete(previous.target.sessionId);

    const state: PageState = {
      target,
      // Its target's until the page says otherwise, which takes until its site has answered.
      mainFrameId: target.targetId,
      url: "",
      failed: false,
      loading: false,
      begun: 0,
      canBack: false,
      canFwd: false,
      queue: Promise.resolve(),
    };
    pagesByTab.set(target.targetId, state);
    pagesBySession.set(target.sessionId, state);
    enqueue(state, async () => {
      await browser.send(target.sessionId, "Page.enable");
      await browser.send(target.sessionId, "Page.setLifecycleEventsEnabled", { enabled: true });
      const result = (await browser.send(target.sessionId, "Page.getFrameTree")) as FrameTreeResult;
      const frame = result.frameTree?.frame;
      if (typeof frame?.id === "string") state.mainFrameId = frame.id;
      // One that a page opened has said where it is going (frameStartedNavigating).
      if (state.begun === 0) {
        if (typeof frame?.url === "string") {
          state.url = `${frame.url}${typeof frame.urlFragment === "string" ? frame.urlFragment : ""}`;
        }
        // Its site has not answered yet: a new tab says where it is going, and that it is on its way.
        const { address = "" } = target;
        if (/^https?:/i.test(address) && !/^(https?|chrome-error):/i.test(state.url)) {
          state.url = address;
          state.loading = true;
        }
      }
      await refreshHistory(state, state.url === "").catch(() => undefined);
      emitState(state);
    });
  });

  const handle = createNavHandler(browser.send, (tabId) => pagesByTab.get(tabId)?.target.sessionId);
  return {
    handle,
    async leave(tab, ready, go) {
      const state = pagesByTab.get(tab);
      if (state === undefined) return ready.then(go);
      const { begun } = state;
      let isSaid = false;
      const timer = setTimeout(() => {
        isSaid = true;
        if (!disposed) emit({ ...messageOf(state), loading: true });
      }, SOON_MS);
      try {
        await ready;
        clearTimeout(timer);
        await go();
      } finally {
        clearTimeout(timer);
        // Nothing came of it, as with no earlier page to go back to: otherwise the next page says more.
        if (isSaid && pagesByTab.get(tab) === state && state.begun === begun) emitState(state);
      }
    },
    states: () => [...pagesByTab.values()].filter(({ url }) => url !== "").map(messageOf),
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const unsubscribe of unsubscribers) unsubscribe();
      pagesByTab.clear();
      pagesBySession.clear();
    },
  };
}
