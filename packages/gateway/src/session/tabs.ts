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
import { randomUUID } from "node:crypto";
import type { AgentLink } from "../types";
import type { Down, TabMeta, Up } from "@mirror/protocol";

import { assetPath } from "../assets/token";
import { createRewriteStage } from "../assets/rewrite";
import { withDeadline } from "../deadline";
import { TabHub, type LiveTreeOptions, type RewriteStage } from "../hub/tabhub";
import type { TargetRef } from "../types";
import type { BrowserHandle, BrowserTargetInfo } from "../browser/launch";
import type { ClientBrowserScope } from "../browser/client-scope";
import type { TabGroups } from "../browser/tab-groups";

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
  /**
   * Each new state of a tab, before it is published. A background tab's is not, but its size and its
   * health are settled by it all the same.
   */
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
  /** A tab came to the front. */
  onFront?(tab: string): void;
  /** The browser's tab groups, as they are now (`regroup` tells that they changed). */
  groups?: TabGroups;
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
  /**
   * One tab command. They run one at a time in the order they came, so the last one asked for is the
   * last one done. `before` runs in the same turn, ahead of the command.
   */
  handle(msg: TabNavMsg, before?: () => Promise<void>): Promise<void>;
  /** Resolves once the changes of the tabs that are under way are done. */
  settled(): Promise<void>;
  /** An activation that will not be carried out: the next list answers it, naming the tab in front. */
  refuse(msg: TabNavMsg): void;
  /** The browser's tab groups changed. */
  regroup(): void;
  /** Whether this id is a tab without a page of its own: asleep, or since woken under another id. */
  standsForTab(tabId: string): boolean;
  /**
   * Background tabs out of sight for at least `idleMs` that could be put to sleep: not temporary
   * (their login would be gone), on http(s), in no tab group (the tab would leave it, and with it
   * Claude's hands), and neither opened by nor the opener of an open page.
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

const TURN_MS = 10_000;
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
  const asleep = new Map<string, AsleepTab>();
  /** The target that took the place of a tab woken from sleep, for who still knows it by its old id. */
  const woken = new Map<string, string>();
  /** When each awake tab last stopped being the one shown (or opened behind it). */
  const backgroundSince = new Map<string, number>();
  const now = opts.now ?? Date.now;
  const report = (error: unknown): void => opts.onError?.(error);
  const order: string[] = [];
  const groups: TabGroups = opts.groups ?? new Map();
  /** The page a tab stands for in the browser: a side panel is no tab there. */
  const pageOf = (tabId: string): string => {
    const target = tabs.get(tabId)?.target;
    return target?.panel ? target.openerTabId! : tabId;
  };
  const groupOf = (tabId: string) => groups.get(pageOf(tabId));
  /** The groups of this session's tabs, as they were last announced. */
  let grouped = "[]";
  let activeTabId: string | undefined;
  /** The tab viewers were last told to show, and sent the state of. */
  let shownTabId: string | undefined;
  /** The tab to show next, once the one in front is gone. */
  let successor: string | undefined;
  /** The viewer's number of the last activation answered (`nav`), which every list carries. */
  let answered = 0;
  let disposed = false;
  let turn: Promise<unknown> = Promise.resolve();
  /** One change of the tabs at a time; a browser that does not answer one holds up the next so long. */
  const inTurn = <T>(task: () => Promise<T>): Promise<T> => {
    const done = turn.then(task);
    turn = turn.then(() => withDeadline(done, TURN_MS, "tab command").catch(() => undefined));
    return done;
  };
  /** What a page did to the tabs, rather than a viewer: a window of its own, or its end. */
  const afterPage = (task: () => Promise<unknown>): void =>
    void inTurn(async () => {
      if (!disposed) await task();
    }).catch(report);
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
    const group = groupOf(tabId);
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
      ...(state.target.panel ? { panel: true } : {}),
      ...(group ? { group } : {}),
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

  /** The tabs as they are at this moment, with the favicons known so far. */
  const listed = (): TabsMsg => ({
    t: "tabs",
    tabs: order.flatMap((id): TabMeta[] => {
      const sleeping = asleep.get(id);
      if (sleeping !== undefined) return [asleepEntry(id, sleeping)];
      const state = tabs.get(id);
      return state === undefined ? [] : [tabEntry(id, state, state.favicon)];
    }),
    answered,
  });

  const tabsMessage = async (): Promise<TabsMsg> => {
    if (order.length === 0)
      await inTurn(async () => {
        if (order.length === 0) await create(undefined);
      });
    await Promise.all(
      [...tabs].map(async ([id, state]) => {
        state.favicon = await faviconFor(id, state);
      }),
    );
    return listed();
  };

  const publishTabs = async (version: number): Promise<void> => {
    const message = await tabsMessage();
    if (disposed || version !== broadcastVersion) return;
    // Between two tabs in front: the next one announces itself (bringToFront).
    if (activeTabId === undefined) return;
    opts.publish(message);
  };

  const scheduleTabsBroadcast = (): void => {
    if (disposed) return;
    // One that waits already is not put off: a title that never stops moving would hold back the rest.
    if (broadcastTimer !== undefined) return;
    broadcastTimer = setTimeout(() => {
      broadcastTimer = undefined;
      void publishTabs(++broadcastVersion).catch(report);
    }, debounceMs);
    broadcastTimer.unref?.();
  };

  /**
   * Puts the tabs of each group beside each other, in the browser's order, where the first of them
   * is. A panel stays right of its page: both have the same place, and sorting keeps their order.
   */
  const arrange = (): void => {
    const ranks = [...groups.keys()];
    const starts = new Map<number, number>();
    const placed = order.map((tab, index) => {
      const group = groupOf(tab);
      if (group && !starts.has(group.id)) starts.set(group.id, index);
      const start = group ? starts.get(group.id)! : index;
      return { tab, start, rank: ranks.indexOf(pageOf(tab)) };
    });
    placed.sort((a, b) => a.start - b.start || a.rank - b.rank);
    order.splice(0, order.length, ...placed.map(({ tab }) => tab));
  };

  /** Whether the groups of these tabs are others than the last list said. */
  const groupsChanged = (): boolean => {
    const before = grouped;
    grouped = JSON.stringify(order.filter(groupOf).map((tab) => [tab, groupOf(tab)]));
    return grouped !== before;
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

  /**
   * Shows a tab in the browser and to the viewers; `number` is the activation this answers. One that
   * was only just created may not be attached yet: its first snapshot is published as it arrives,
   * since the tab is already active by then.
   */
  const bringToFront = async (tabId: string, number?: number): Promise<void> => {
    const attached = tabs.has(tabId);
    await sendBrowser("Target.activateTarget", { targetId: tabId });
    if (disposed || (attached && !tabs.has(tabId))) return;
    activeTabId = tabId;
    if (number !== undefined) answered = number;
    syncForeground();
    opts.onFront?.(tabId);
    scheduleTabsBroadcast();
    const changed = shownTabId !== tabId;
    shownTabId = tabId;
    // Now, not after the debounced broadcast: a viewer only takes a tab's snapshot once it knows
    // that tab is active, and a page's own new window, or its closing, is news to it.
    if (changed || number !== undefined) opts.publish(listed());
    const state = tabs.get(tabId);
    // One in the picture is shown by that.
    if (changed && state?.hub.mode === "dom") publishCatchUp(state);
  };

  const activate = async (tabId: string, number?: number): Promise<void> => {
    const target = woken.get(tabId) ?? tabId;
    if (asleep.has(target)) await wake(target, number);
    // Closed meanwhile otherwise: the list says so.
    else if (tabs.has(target)) await bringToFront(target, number);
  };

  /** Whatever came of an activation, a list says at once which tab is in front after it. */
  const answer = ({ number }: TabNavMsg): void => {
    if (number === undefined || number === answered) return;
    answered = number;
    // With no tab in front, the next one to come there brings the list.
    if (activeTabId !== undefined) opts.publish(listed());
  };

  /** Gives the front to another tab once the one that had it is gone. */
  const fillFront = async (): Promise<void> => {
    if (activeTabId !== undefined) return;
    const next = successor !== undefined && order.includes(successor) ? successor : order[0];
    if (next === undefined) await create(undefined);
    else await activate(next);
  };

  const remove = (tabId: string): void => {
    const index = order.indexOf(tabId);
    const opener = tabs.get(tabId)?.target.openerTabId;
    tabs.get(tabId)?.hub.dispose();
    tabs.delete(tabId);
    backgroundSince.delete(tabId);
    targetInfo.delete(tabId);
    // A tab put to sleep keeps its place in the strip.
    if (index >= 0 && !asleep.has(tabId)) order.splice(index, 1);
    // Or it was the one to come there, of several that close at once.
    if (activeTabId === tabId || (activeTabId === undefined && successor === tabId)) {
      activeTabId = undefined;
      // A window that closes, as one that only starts a download does by itself, returns to its opener.
      successor =
        opener !== undefined && tabs.has(opener) ? opener : (order[index] ?? order[index - 1]);
    }
    scheduleTabsBroadcast();
  };

  const close = async (id: string): Promise<void> => {
    const tabId = woken.get(id) ?? id;
    if (asleep.has(tabId)) {
      asleep.delete(tabId);
      order.splice(order.indexOf(tabId), 1);
      scheduleTabsBroadcast();
      return;
    }
    // Closed already, as by a second press on its button.
    if (!tabs.has(tabId)) return;
    // The browser must keep a page open: the next tab wakes first, or a new one opens.
    if (tabs.size === 1) {
      const index = order.indexOf(tabId);
      const next = [order[index + 1], order[index - 1]].find(
        (other) => other !== undefined && asleep.has(other),
      );
      if (next !== undefined) await wake(next);
      else await create(undefined);
    }
    const result = (await sendBrowser("Target.closeTarget", { targetId: tabId })) as
      { success?: unknown } | undefined;
    if (result?.success === false) throw new Error(`Target.closeTarget rejected tab ${tabId}`);
    if (tabs.has(tabId)) remove(tabId);
    await fillFront();
  };

  /** Opens an asleep tab's address again in its place, in front. */
  const wake = (tabId: string, number?: number): Promise<void> =>
    create(asleep.get(tabId)!.url, { replaces: tabId, number });

  const create = async (
    url: string | undefined,
    {
      temporary = false,
      replaces,
      number,
    }: {
      temporary?: boolean;
      /** An asleep tab whose place the new page takes. */
      replaces?: string;
      /** The activation this answers. */
      number?: number | undefined;
    } = {},
  ): Promise<void> => {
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
      for (const [old, target] of woken) if (target === replaces) woken.set(old, targetId);
      woken.set(replaces, targetId);
      // The page may already be attached, and listed at the end.
      const own = order.indexOf(targetId);
      if (own >= 0) order.splice(own, 1);
      const index = order.indexOf(replaces);
      if (index >= 0) order.splice(index, 1, targetId);
      else order.push(targetId);
    }
    await bringToFront(targetId, number);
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
        !groups.has(id) &&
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
    remove(target.targetId);
    afterPage(fillFront);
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
    if (!order.includes(target.targetId)) {
      // A side panel stands beside the page it works on.
      const place = target.panel ? order.indexOf(target.openerTabId!) + 1 : order.length;
      order.splice(place, 0, target.targetId);
      arrange();
      // The list that comes with it says its group.
      groupsChanged();
    }
    activeTabId ??= target.targetId;
    // A page's new window comes to the front, as it would in any browser.
    if (target.openerTabId !== undefined && !target.behind)
      afterPage(() => activate(target.targetId));
    hub.setForeground(activeTabId === target.targetId);
    if (activeTabId !== target.targetId && !backgroundSince.has(target.targetId))
      backgroundSince.set(target.targetId, now());
    // A verify snapshot that showed the tree was wrong is sent as ingest's messages are.
    hub.onDown((down) => {
      if (disposed || tabs.get(target.targetId) !== state) return;
      if (down.t === "snapshot") opts.onSnapshot?.(down);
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
    regroup() {
      arrange();
      // As a rule they are another session's on the same browser.
      if (!groupsChanged()) return;
      scheduleTabsBroadcast();
    },
    standsForTab: (tabId) => asleep.has(tabId) || woken.has(tabId),
    restCandidates,
    keepAwake(tabId) {
      if (backgroundSince.has(tabId)) backgroundSince.set(tabId, now());
    },
    rest: (tabId) => inTurn(() => rest(tabId)),
    addAsleep(url, title = "") {
      const id = `asleep-${randomUUID()}`;
      asleep.set(id, { url, title });
      order.push(id);
      scheduleTabsBroadcast();
      return id;
    },
    handle: (msg, before) =>
      inTurn(async () => {
        await before?.();
        switch (msg.action) {
          case "newtab":
            await create(msg.url, { temporary: msg.temp === true });
            return;
          case "close":
            await close(msg.tab);
            return;
          case "activate":
            try {
              await activate(msg.tab, msg.number);
            } finally {
              answer(msg);
            }
            return;
          case "go":
          case "back":
          case "fwd":
          case "reload":
          case "claude":
          case "ungroup":
            throw new Error(`navigation action ${msg.action} is not a tab command`);
        }
      }),
    settled: () => inTurn(async () => undefined),
    refuse: (msg) => void inTurn(async () => answer(msg)),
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
      asleep.clear();
      woken.clear();
      backgroundSince.clear();
      targetInfo.clear();
      order.splice(0);
      activeTabId = undefined;
    },
  };
}
