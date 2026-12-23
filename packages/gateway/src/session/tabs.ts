/**
 * Gateway multi-tab lifecycle. The viewer's half is its tab strip (viewer/src/chrome/tabstrip.tsx).
 *
 * A tab is a top-level `page` target. Every attached page owns a TabHub and continuously
 * ingests its agent stream, including while it is in the background. Only the activated tab's
 * live hub output is published; activation publishes its canonical join payload first.
 *
 * A background tab nobody has looked at for a while can be put to sleep (rest): its page closes,
 * freeing its renderer, and the tab stays in the strip with its address and title, marked
 * `asleep`. Activating it opens the address again in the same place, as a new target.
 */
import { isZoomTitle } from "../browser/browser-zoom";
import { randomUUID } from "node:crypto";
import type { AgentLink } from "../types";
import type { Down, TabMeta, Up } from "@mirror/protocol";

import { assetPath } from "../assets/token";
import { createRewriteStage } from "../assets/rewrite";
import { TabHub, type LiveTreeOptions, type RewriteStage } from "../hub/tabhub";
import type { TargetRef } from "../types";
import type { BrowserHandle, BrowserTargetInfo } from "../browser/launch";
import type { ClientBrowserScope } from "../browser/client-scope";

type TabNavMsg = Extract<Up, { t: "nav" }>;
type TabsMsg = Extract<Down, { t: "tabs" }>;

type TabBrowser = Pick<
  BrowserHandle,
  "send" | "sendBrowser" | "onAttached" | "onDetached" | "onTargetInfoChanged" | "onSessionEvent"
> &
  Partial<Pick<ClientBrowserScope, "temporaryContext" | "isTemporary">>;

const NEW_TAB_URL = "https://claude.ai/";

export interface TabLifecycleOpts {
  browser: TabBrowser;
  agentLink: AgentLink;
  sessionId: string;
  assetTokenKey: Buffer;
  publish(msg: Down): void;
  /** Document health changes also matter for background tabs whose content is not published. */
  onSnapshot?(snapshot: Extract<Down, { t: "snapshot" }>): void;
  rewrite?: RewriteStage;
  debounceMs?: number;
  createHub?: (target: TargetRef) => TabHub;
  onError?: (error: unknown) => void;
  /** Each tab's live tree (MIRROR_LIVE_TREE); absent or false keeps the legacy store. */
  liveTree?: LiveTreeOptions | false;
  /**
   * A tab became active: catch each viewer up on it (viewer-hub's catchUpViewers). Without it,
   * the tab's join payload is broadcast.
   */
  catchUp?(tab: string, hub: TabHub): void;
  /** The clock for how long tabs have been in the background (tests). */
  now?: () => number;
}

export interface TabLifecycle {
  readonly activeTabId: string | undefined;
  readonly size: number;
  hubs(): IterableIterator<TabHub>;
  hubFor(tabId: string): TabHub | undefined;
  /** Current metadata for a newly connected viewer; lifecycle changes still publish globally. */
  tabsMessage(): Promise<TabsMsg>;
  open(url?: string, background?: boolean, temporary?: boolean): Promise<string>;
  handle(msg: TabNavMsg): Promise<void>;
  /** Whether this id is a tab put to sleep: no page behind it until it is activated. */
  isAsleep(tabId: string): boolean;
  /**
   * Background tabs out of sight for at least `idleMs` that could be put to sleep: not temporary
   * (their login would be gone), on http(s), and neither opened by nor the opener of an open page.
   */
  restCandidates(idleMs: number): string[];
  /** The tab was found busy: its time in the background starts again. */
  keepAwake(tabId: string): void;
  /** Closes a background tab's page and keeps the tab asleep in its place. Whether it did. */
  rest(tabId: string): Promise<boolean>;
  /** Adds an asleep tab for an address, at the end of the strip; returns its id. */
  addAsleep(url: string, title?: string): string;
  dispose(): void;
}

interface EvaluationResult {
  result?: { value?: unknown };
}

/** A tab put to sleep: what the strip shows of it, and the address it opens again. */
interface AsleepTab {
  url: string;
  title: string;
  favicon?: string;
}

interface TabState {
  target: TargetRef;
  hub: TabHub;
  faviconLookup?: Promise<string | undefined>;
  favicon?: string | undefined;
  observedTitle?: { url: string; title: string };
}

const FAVICON_EVALUATION_TIMEOUT_MS = 200;
const FAVICON_METADATA_WAIT_MS = 250;

const FAVICON_EXPRESSION = `(() => {
  const icon = document.querySelector('link[rel~="icon" i]');
  return icon instanceof HTMLLinkElement && icon.href
    ? icon.href
    : new URL('/favicon.ico', location.href).href;
})()`;

export function createTabLifecycle(opts: TabLifecycleOpts): TabLifecycle {
  const debounceMs = opts.debounceMs ?? 75;
  if (!Number.isSafeInteger(debounceMs) || debounceMs < 0) {
    throw new RangeError("debounceMs must be a non-negative safe integer");
  }
  if (!Buffer.isBuffer(opts.assetTokenKey) || opts.assetTokenKey.length !== 32) {
    throw new TypeError("Asset token key must be a 32-byte Buffer");
  }
  const assetTokenKey = Buffer.from(opts.assetTokenKey);
  const tabs = new Map<string, TabState>();
  const targetInfo = new Map<string, BrowserTargetInfo>();
  const backgroundTabs = new Set<string>();
  const asleep = new Map<string, AsleepTab>();
  /** Asleep tabs whose page is being opened again: the target that takes their place. */
  const waking = new Map<string, Promise<string>>();
  /** When each awake tab last stopped being the one shown (or opened behind it). */
  const backgroundSince = new Map<string, number>();
  const now = opts.now ?? Date.now;
  const order: string[] = [];
  let activeTabId: string | undefined;
  let disposed = false;
  let broadcastTimer: ReturnType<typeof setTimeout> | undefined;
  let broadcastVersion = 0;
  const titleBinding = `mirrorTitle_${randomUUID().replaceAll("-", "")}`;
  const titleWorld = `${titleBinding}_world`;
  const titleExpression = `(() => {
    if (window.top !== window) return;
    const name = ${JSON.stringify(titleBinding)};
    if (globalThis[name + '_installed']) return;
    globalThis[name + '_installed'] = true;
    let previous = '';
    let watchingHead = false;
    const observer = new MutationObserver(() => { watchHead(); publish(); });
    function publish() {
      const value = JSON.stringify({ url: location.href, title: document.title });
      if (value === previous) return;
      previous = value;
      globalThis[name](value);
    }
    function watchHead() {
      if (watchingHead || !document.head) return;
      watchingHead = true;
      observer.disconnect();
      observer.observe(document.head, { childList: true, characterData: true, subtree: true });
    }
    observer.observe(document, { childList: true, subtree: true });
    watchHead();
    publish();
  })()`;

  const removeTitleListener = opts.browser.onSessionEvent(
    "Runtime.bindingCalled",
    (sessionId, event) => {
      if (disposed || event.name !== titleBinding || event.payload.length > 16384) return;
      const state = [...tabs.values()].find((item) => item.target.sessionId === sessionId);
      if (!state) return;
      try {
        const value = JSON.parse(event.payload) as { url?: unknown; title?: unknown };
        if (typeof value.url !== "string" || typeof value.title !== "string") return;
        // The picture's zoom borrows the title for a moment, which nobody should see.
        if (isZoomTitle(value.title)) return;
        state.observedTitle = { url: value.url, title: value.title.slice(0, 4096) };
        scheduleTabsBroadcast();
      } catch {
        // Only this private isolated-world binding carries document titles.
      }
    },
  );

  const watchTitle = (state: TabState) =>
    observeTitle(state).catch((error: unknown) => {
      // The page went on meanwhile: its next document is watched in its turn (frameNavigated).
      if (!/Cannot find (execution )?context/.test(String(error))) report(error);
    });
  const observeTitle = async (state: TabState): Promise<void> => {
    const session = state.target.sessionId;
    const tree = (await opts.browser.send(session, "Page.getFrameTree")) as {
      frameTree?: { frame?: { id?: string } };
    };
    const frameId = tree.frameTree?.frame?.id;
    if (!frameId) return;
    const world = (await opts.browser.send(session, "Page.createIsolatedWorld", {
      frameId,
      worldName: titleWorld,
    })) as { executionContextId: number };
    await opts.browser.send(session, "Runtime.addBinding", {
      name: titleBinding,
      executionContextId: world.executionContextId,
    });
    const result = (await opts.browser.send(session, "Runtime.evaluate", {
      contextId: world.executionContextId,
      expression: titleExpression,
      timeout: 200,
    })) as { exceptionDetails?: unknown };
    if (result.exceptionDetails) throw new Error("Title observer execution failed");
  };

  // A page whose stream lost an event has to be replayed again from a snapshot.
  const removeLossListener =
    opts.agentLink.onStreamLoss?.((targetId) => {
      if (!disposed) tabs.get(targetId)?.hub.noteStreamLoss();
    }) ?? (() => undefined);

  const removeTitleNavigationListener = opts.browser.onSessionEvent(
    "Page.frameNavigated",
    (sessionId, event) => {
      if (disposed || event.frame.parentId !== undefined) return;
      const state = [...tabs.values()].find((item) => item.target.sessionId === sessionId);
      if (state) void watchTitle(state);
    },
  );

  const report = (error: unknown): void => opts.onError?.(error);
  const sendBrowser = (method: string, params?: Record<string, unknown>): Promise<unknown> => {
    if (opts.browser.sendBrowser === undefined) {
      return Promise.reject(new Error(`browser/root CDP command unavailable: ${method}`));
    }
    return opts.browser.sendBrowser(method, params);
  };

  const faviconFor = async (tabId: string, state: TabState): Promise<string | undefined> => {
    const info = targetInfo.get(tabId);
    let faviconUrl: string | undefined;
    // Share a pending command even after our metadata deadline. A crashed renderer may not
    // answer CDP at all; repeated metadata requests must not keep adding evaluations to it.
    if (state.faviconLookup === undefined) {
      const lookup = (async (): Promise<string | undefined> => {
        try {
          const evaluated = (await opts.browser.send(state.target.sessionId, "Runtime.evaluate", {
            expression: FAVICON_EXPRESSION,
            returnByValue: true,
            timeout: FAVICON_EVALUATION_TIMEOUT_MS,
          })) as EvaluationResult;
          return typeof evaluated.result?.value === "string" ? evaluated.result.value : undefined;
        } catch {
          // Navigations can replace the execution context while the lookup is running.
          return undefined;
        }
      })();
      state.faviconLookup = lookup;
      void lookup.then(() => {
        if (state.faviconLookup === lookup) delete state.faviconLookup;
      });
    }
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      faviconUrl = await Promise.race([
        state.faviconLookup,
        new Promise<undefined>((resolve) => {
          deadline = setTimeout(() => resolve(undefined), FAVICON_METADATA_WAIT_MS);
        }),
      ]);
    } finally {
      if (deadline !== undefined) clearTimeout(deadline);
    }
    if (faviconUrl === undefined && info !== undefined) {
      try {
        faviconUrl = new URL("/favicon.ico", info.url).href;
      } catch {
        return undefined;
      }
    }
    if (faviconUrl === undefined || !/^https?:/i.test(faviconUrl)) return undefined;
    return assetPath({ url: faviconUrl, sessionId: opts.sessionId, tabId }, assetTokenKey);
  };

  const tabEntry = (tabId: string, state: TabState, favicon: string | undefined): TabMeta => {
    const info = targetInfo.get(tabId);
    return {
      id: tabId,
      url: info?.url ?? "",
      title:
        state.observedTitle && state.observedTitle.url === info?.url
          ? state.observedTitle.title
          : (info?.title ?? ""),
      ...(favicon === undefined ? {} : { favicon }),
      active: tabId === activeTabId,
      ...(opts.browser.isTemporary?.(tabId) ? { temp: true } : {}),
    };
  };

  const asleepEntry = (tabId: string, tab: AsleepTab): TabMeta => ({
    id: tabId,
    url: tab.url,
    title: tab.title,
    ...(tab.favicon === undefined ? {} : { favicon: tab.favicon }),
    active: false,
    asleep: true,
  });

  const tabsMessage = async (): Promise<TabsMsg> => {
    if (tabs.size === 0 && asleep.size === 0) await create(undefined);
    const metadata = await Promise.all(
      order.flatMap((tabId) => {
        const sleeping = asleep.get(tabId);
        if (sleeping !== undefined) return [Promise.resolve<TabMeta>(asleepEntry(tabId, sleeping))];
        const state = tabs.get(tabId);
        if (state === undefined) return [];
        return [
          (async () => {
            state.favicon = await faviconFor(tabId, state);
            return tabEntry(tabId, state, state.favicon);
          })(),
        ];
      }),
    );
    return { t: "tabs", tabs: metadata };
  };

  const publishTabs = async (version: number): Promise<void> => {
    const message = await tabsMessage();
    if (disposed || version !== broadcastVersion) return;
    opts.publish(message);
  };

  const scheduleTabsBroadcast = (): void => {
    if (disposed) return;
    const version = ++broadcastVersion;
    if (broadcastTimer !== undefined) clearTimeout(broadcastTimer);
    broadcastTimer = setTimeout(() => {
      broadcastTimer = undefined;
      void publishTabs(version).catch(report);
    }, debounceMs);
    broadcastTimer.unref?.();
  };

  const publishCatchUp = (state: TabState): void => {
    if (opts.catchUp !== undefined && state.hub.treeState !== "off") {
      opts.catchUp(state.target.targetId, state.hub);
      return;
    }
    for (const down of state.hub.joinPayload()) opts.publish(down);
  };

  /** The tab shown is in the foreground; the others are the first to go dormant. */
  const syncForeground = (): void => {
    for (const [id, state] of tabs) {
      state.hub.setForeground(id === activeTabId);
      if (id === activeTabId) backgroundSince.delete(id);
      else if (!backgroundSince.has(id)) backgroundSince.set(id, now());
    }
  };

  const activate = async (tabId: string): Promise<void> => {
    if (asleep.has(tabId)) {
      await wake(tabId);
      return;
    }
    const state = tabs.get(tabId);
    if (state === undefined) throw new Error(`unknown tab ${tabId}`);
    await sendBrowser("Target.activateTarget", { targetId: tabId });
    if (disposed || tabs.get(tabId) !== state) return;
    backgroundTabs.delete(tabId);
    const changed = activeTabId !== tabId;
    activeTabId = tabId;
    syncForeground();
    scheduleTabsBroadcast();
    if (!changed) return;
    announceActive(state);
  };

  /**
   * A viewer only takes a tab's snapshot once it knows that tab is active, and a page's own new
   * window, or its closing, is news to it. Looking up favicons can wait for the debounced
   * broadcast. A tab not attached yet has nothing to catch up on: its first snapshot is published
   * as it arrives, since the tab is already active by then.
   */
  const announceActive = (state: TabState | undefined): void => {
    opts.publish({
      t: "tabs",
      tabs: order.flatMap((id): TabMeta[] => {
        const sleeping = asleep.get(id);
        if (sleeping !== undefined) return [asleepEntry(id, sleeping)];
        const tab = tabs.get(id);
        return tab === undefined ? [] : [tabEntry(id, tab, tab.favicon)];
      }),
    });
    if (state !== undefined) publishCatchUp(state);
  };

  const remove = (tabId: string): { wasActive: boolean; neighbor?: string } => {
    const index = order.indexOf(tabId);
    const wasActive = activeTabId === tabId;
    tabs.get(tabId)?.hub.dispose();
    tabs.delete(tabId);
    backgroundTabs.delete(tabId);
    backgroundSince.delete(tabId);
    targetInfo.delete(tabId);
    // A tab put to sleep keeps its place in the strip.
    if (index >= 0 && !asleep.has(tabId)) order.splice(index, 1);
    const neighbor = wasActive ? (order[index] ?? order[index - 1]) : undefined;
    if (wasActive) activeTabId = undefined;
    scheduleTabsBroadcast();
    return { wasActive, ...(neighbor === undefined ? {} : { neighbor }) };
  };

  const close = async (tabId: string): Promise<void> => {
    // Closed while it opens again: the page that took its place is the tab to close.
    const opening = waking.get(tabId);
    if (opening !== undefined) return close(await opening);
    if (asleep.has(tabId)) {
      asleep.delete(tabId);
      order.splice(order.indexOf(tabId), 1);
      scheduleTabsBroadcast();
      return;
    }
    if (!tabs.has(tabId)) throw new Error(`unknown tab ${tabId}`);
    // The browser must keep a page open: the next tab wakes first, or a new one opens.
    if (tabs.size === 1) {
      const index = order.indexOf(tabId);
      const next = [order[index + 1], order[index - 1]].find(
        (id) => id !== undefined && asleep.has(id),
      );
      if (next !== undefined) await wake(next);
      else await create(undefined);
    }
    const result = (await sendBrowser("Target.closeTarget", { targetId: tabId })) as
      { success?: unknown } | undefined;
    if (result?.success === false) throw new Error(`Target.closeTarget rejected tab ${tabId}`);
    const { neighbor } = remove(tabId);
    if (neighbor !== undefined) await activate(neighbor);
  };

  /** Opens an asleep tab's address again in its place, in front; once, however often it is asked. */
  const wake = (tabId: string): Promise<string> => {
    let opening = waking.get(tabId);
    if (opening === undefined) {
      opening = create(asleep.get(tabId)!.url, false, false, tabId).finally(() =>
        waking.delete(tabId),
      );
      waking.set(tabId, opening);
    }
    return opening;
  };

  const create = async (
    url?: string,
    background = false,
    temporary = false,
    /** An asleep tab whose place the new page takes. */
    replaces?: string,
  ): Promise<string> => {
    let browserContextId: string | undefined;
    if (temporary) {
      if (opts.browser.temporaryContext === undefined)
        throw new Error("This browser has no temporary context");
      browserContextId = await opts.browser.temporaryContext();
    }
    const result = (await sendBrowser("Target.createTarget", {
      url: url === undefined || url.trim() === "" ? NEW_TAB_URL : url,
      ...(browserContextId === undefined ? {} : { browserContextId }),
    })) as { targetId?: unknown } | undefined;
    if (typeof result?.targetId !== "string") {
      throw new Error("Target.createTarget returned no targetId");
    }
    const targetId = result.targetId;
    if (replaces !== undefined && asleep.delete(replaces)) {
      // The page may already be attached, and listed at the end.
      const own = order.indexOf(targetId);
      if (own >= 0) order.splice(own, 1);
      const index = order.indexOf(replaces);
      if (index >= 0) order.splice(index, 1, targetId);
      else order.push(targetId);
    }
    if (!background || !activeTabId) {
      await sendBrowser("Target.activateTarget", { targetId: result.targetId });
      if (disposed) return result.targetId;
      const changed = activeTabId !== result.targetId;
      activeTabId = result.targetId;
      syncForeground();
      backgroundTabs.delete(result.targetId);
      // As activate() does: viewers learn of the switch now, not after the debounced broadcast.
      if (changed) announceActive(tabs.get(result.targetId));
    } else {
      backgroundTabs.add(result.targetId);
      if (!backgroundSince.has(targetId)) backgroundSince.set(targetId, now());
    }
    scheduleTabsBroadcast();
    return result.targetId;
  };

  const rest = async (tabId: string): Promise<boolean> => {
    const state = tabs.get(tabId);
    if (disposed || state === undefined || !restCandidates(0).includes(tabId)) return false;
    const info = targetInfo.get(tabId)!;
    const entry = tabEntry(tabId, state, state.favicon);
    asleep.set(tabId, {
      url: info.url,
      title: entry.title,
      ...(entry.favicon === undefined ? {} : { favicon: entry.favicon }),
    });
    let closed = false;
    try {
      const result = (await sendBrowser("Target.closeTarget", { targetId: tabId })) as
        { success?: unknown } | undefined;
      closed = result?.success !== false;
    } finally {
      if (!closed) asleep.delete(tabId);
    }
    if (!closed) return false;
    if (tabs.get(tabId) === state) remove(tabId);
    scheduleTabsBroadcast();
    return true;
  };

  const restCandidates = (idleMs: number): string[] => {
    // The page shown stays open, and so the browser always has a page.
    if (activeTabId === undefined || tabs.size < 2) return [];
    const at = now();
    const openers = new Set(
      [...tabs.values()].flatMap(({ target }) =>
        target.openerTabId !== undefined && tabs.has(target.openerTabId)
          ? [target.openerTabId]
          : [],
      ),
    );
    return [...tabs].flatMap(([id, { target }]) => {
      const since = backgroundSince.get(id);
      const url = targetInfo.get(id)?.url;
      const ok =
        id !== activeTabId &&
        since !== undefined &&
        at - since >= idleMs &&
        url !== undefined &&
        /^https?:/i.test(url) &&
        opts.browser.isTemporary?.(id) !== true &&
        !openers.has(id) &&
        !(target.openerTabId !== undefined && tabs.has(target.openerTabId));
      return ok ? [id] : [];
    });
  };

  opts.browser.onTargetInfoChanged((info) => {
    if (disposed) return;
    targetInfo.set(info.targetId, info);
    if (tabs.has(info.targetId)) scheduleTabsBroadcast();
  });

  opts.browser.onDetached((target) => {
    if (disposed) return;
    if (target.type !== "page") {
      targetInfo.delete(target.targetId);
      return;
    }
    const state = tabs.get(target.targetId);
    if (state?.target.sessionId !== target.sessionId) return;
    const { neighbor } = remove(target.targetId);
    if (neighbor !== undefined) {
      // A window that closes itself, as one that only starts a download does, returns to its opener.
      const opener = state.target.openerTabId;
      void activate(opener !== undefined && tabs.has(opener) ? opener : neighbor).catch(report);
    } else if (tabs.size === 0) void create(undefined).catch(report);
  });

  opts.browser.onAttached((target) => {
    if (disposed || target.type !== "page") return;
    const previous = tabs.get(target.targetId);
    if (previous?.target.sessionId === target.sessionId) return;
    if (previous !== undefined) {
      // The old hub's snapshot retries would otherwise reach the agent behind the new session.
      previous.hub.dispose();
      tabs.delete(target.targetId);
    }

    const hub =
      opts.createHub?.(target) ??
      new TabHub({
        sessionId: opts.sessionId,
        tabId: target.targetId,
        // Asset isolation is part of constructing a browser tab, not optional wiring in
        // an entrypoint. Each tab also owns its rewriter's document URL lifetime.
        rewrite: opts.rewrite ?? createRewriteStage(assetTokenKey),
        liveTree: opts.liveTree ?? false,
      });
    const state = { target, hub };
    tabs.set(target.targetId, state);
    void watchTitle(state);
    if (!order.includes(target.targetId)) order.push(target.targetId);
    activeTabId ??= target.targetId;
    // A page's new window comes to the front, as it would in any browser.
    if (target.openerTabId !== undefined && activeTabId !== target.targetId) {
      if (backgroundTabs.has(target.openerTabId)) backgroundTabs.add(target.targetId);
      else void activate(target.targetId).catch(report);
    }
    hub.setForeground(activeTabId === target.targetId);
    if (activeTabId !== target.targetId && !backgroundSince.has(target.targetId))
      backgroundSince.set(target.targetId, now());
    // A verify snapshot that showed the tree was wrong is sent as ingest's messages are.
    hub.onDown((down) => {
      if (disposed || tabs.get(target.targetId) !== state) return;
      if (activeTabId === target.targetId && hub.mode === "dom") opts.publish(down);
    });
    hub.onNeedSnapshot(() =>
      opts.agentLink.sendCmd(target.targetId, { cmd: "snapshot" }).then((result) => {
        if (!result.ok) throw new Error(result.err ?? "snapshot command failed");
      }),
    );
    scheduleTabsBroadcast();

    void (async () => {
      try {
        for await (const msg of opts.agentLink.msgs(target.targetId)) {
          if (disposed || tabs.get(target.targetId) !== state) return;
          for (const down of hub.ingest(msg)) {
            if (down.t === "snapshot") opts.onSnapshot?.(down);
            // Pixel views still need the authoritative viewport epoch to acknowledge geometry.
            // Keep ordinary DOM updates suppressed while allowing that control-plane snapshot.
            if (
              activeTabId === target.targetId &&
              (hub.mode === "dom" || (down.t === "snapshot" && down.reason === "viewport"))
            ) {
              opts.publish(down);
            }
          }
        }
      } catch (error) {
        if (!disposed && tabs.get(target.targetId) === state) report(error);
      }
    })();
  });

  return {
    get activeTabId() {
      return activeTabId;
    },
    get size() {
      return tabs.size;
    },
    *hubs() {
      for (const { hub } of tabs.values()) yield hub;
    },
    hubFor(tabId) {
      return tabs.get(tabId)?.hub;
    },
    tabsMessage,
    open: (url, background, temporary) => create(url, background, temporary),
    isAsleep: (tabId) => asleep.has(tabId),
    restCandidates,
    keepAwake(tabId) {
      if (backgroundSince.has(tabId)) backgroundSince.set(tabId, now());
    },
    rest,
    addAsleep(url, title = "") {
      const id = `asleep-${randomUUID()}`;
      asleep.set(id, { url, title });
      order.push(id);
      scheduleTabsBroadcast();
      return id;
    },
    async handle(msg) {
      switch (msg.action) {
        case "newtab":
          await create(msg.url, false, msg.temp === true);
          return;
        case "close":
          await close(msg.tab);
          return;
        case "activate":
          await activate(msg.tab);
          return;
        case "go":
        case "back":
        case "fwd":
        case "reload":
          throw new Error(`navigation action ${msg.action} is handled by browser/nav.ts`);
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      removeTitleListener();
      removeTitleNavigationListener();
      removeLossListener();
      broadcastVersion += 1;
      if (broadcastTimer !== undefined) clearTimeout(broadcastTimer);
      broadcastTimer = undefined;
      for (const { hub } of tabs.values()) hub.dispose();
      tabs.clear();
      backgroundTabs.clear();
      asleep.clear();
      backgroundSince.clear();
      targetInfo.clear();
      order.splice(0);
      activeTabId = undefined;
    },
  };
}
