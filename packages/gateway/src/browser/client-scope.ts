/** Per-client CDP facade over a shared Chrome/Profile. Ownership is enforced before dispatch. */
import type { TargetRef } from "../types";
import type { ClaudeExtension } from "./claude-extension";
import type { Extension } from "./extension";
import type {
  BrowserHandle,
  BrowserSessionEventMap,
  BrowserTargetInfo,
  FlatSessionEventMap,
} from "./launch";

export interface ClientBrowserScope extends BrowserHandle {
  readonly sid: string;
  ownsTarget(targetId: string): boolean;
  targets(): TargetRef[];
  /**
   * The session's temporary browser context, created on first use: the same Chromium (so the same
   * exit, identity and recorder) with its own empty cookie jar and storage. Target.createTarget
   * accepts its id as browserContextId; it is disposed with its last page, with the scope, or when
   * the gateway's CDP connection ends.
   */
  temporaryContext(): Promise<string>;
  /** Whether a target of this scope lives in a temporary context. */
  isTemporary(targetId: string): boolean;
  /** Opens Claude's side panel for the page its window shows, and returns it: a page of its own. */
  openClaudePanel(targetId: string): Promise<string>;
  /** Ends the tab group of a page, or of the page a panel works on. */
  ungroup(targetId: string): Promise<void>;
  /** The person did something in this page. */
  used(targetId: string): void;
  /** Stop facade callbacks without closing the physical browser or releasing live ownership. */
  dispose(): void;
}

export interface ClientBrowserPool {
  /** A session's facade. Pages become its own only by creating them or by being opened from them. */
  scope(sid: string): ClientBrowserScope;
  ownerOf(targetId: string): string | undefined;
  /** Whether a target lives in a temporary context one of the scopes created. */
  isTemporary(targetId: string): boolean;
  /** Whether a browser context is one of the scopes' temporary contexts. */
  isTemporaryContext(browserContextId: string | undefined): boolean;
  /** Unsubscribe and forget pool bookkeeping; the caller still owns physical Chrome shutdown. */
  dispose(): void;
}

interface ScopeState {
  sid: string;
  facade: ClientBrowserScope;
  disposed: boolean;
  closing: boolean;
  attached: Set<(target: TargetRef) => void>;
  detached: Set<(target: TargetRef) => void>;
  metadata: Set<(info: BrowserTargetInfo) => void>;
  unsubscribe: Set<() => void>;
  pendingCreates: Map<string, { resolve(): void; reject(error: Error): void }>;
  creates: Set<Promise<unknown>>;
  /** The scope's temporary context while it is usable (being created, or created). */
  temporary?: Promise<string>;
  temporaryId?: string;
  closePromise?: Promise<void>;
}

/** A temporary browser context a scope created; only its scope may open pages in it. */
interface TemporaryContext {
  sid: string;
  /** Its pages: created roots from the acknowledgement on, and popups from their attach. */
  pages: Set<string>;
  /** createTarget calls in flight for it. */
  creating: number;
  disposing?: Promise<void>;
}

const CREATE_ATTACH_TIMEOUT_MS = 10_000;
const LOGIN_CHECK_MS = 5_000;
/** Fits every new window in the part of the screen left of the picture slots. */
const WINDOW_OFFSET_STEP = 10;
const WINDOW_OFFSETS = 24;

export interface ClientBrowserPoolOptions {
  /** Someone signed in, so pages waiting on a sign-in screen can leave it. */
  onSignedIn?(): void;
  /** Each check of the login cookie: whether it is signed in, and whether the login changed. */
  onLoginState?(signedIn: boolean, changed: boolean): void;
  /** New windows open this size, as a maximised window on the account's screen would be. */
  windowSize?: { width: number; height: number };
  /** The gateway's extension, where the browser has it: it tells where a tab is (adopt). */
  placeOf?: Extension["placeOf"] | undefined;
  ungroup?: Extension["ungroup"] | undefined;
  /** The Claude extension, where the profile has it. */
  claude?: ClaudeExtension | undefined;
}

export function createClientBrowserPool(
  browser: BrowserHandle,
  options: ClientBrowserPoolOptions = {},
): ClientBrowserPool {
  const targets = new Map<string, TargetRef>();
  const sessions = new Map<string, string>();
  const infos = new Map<string, BrowserTargetInfo>();
  let openedWindows = 0;
  const owners = new Map<string, string>();
  // A createTarget acknowledgement reserves a page even before its flat session attaches.
  const createdRoots = new Set<string>();
  // A disposed facade's late create result must not appear in a replacement with the same SID.
  const retiredTargets = new Set<string>();
  const scopes = new Map<string, ScopeState>();
  const temporaryContexts = new Map<string, TemporaryContext>();
  /** Claude's side panels, and the page each works on. */
  const panels = new Map<string, string>();
  /** The panels on their way, by the page they were asked for. */
  const openingPanels = new Map<string, Promise<string>>();
  /** The pages and panels somebody brought to the front or did something in, the last one last. */
  const used = new Set<string>();
  const noteUse = (targetId: string) => {
    used.delete(targetId);
    used.add(targetId);
  };
  let disposed = false;

  const contextOf = (targetId: string): string | undefined =>
    targets.get(targetId)?.browserContextId ?? infos.get(targetId)?.browserContextId;
  const isTemporaryContext = (id: string | undefined) =>
    id !== undefined && temporaryContexts.has(id);
  const isTemporary = (targetId: string): boolean => {
    if (isTemporaryContext(contextOf(targetId))) return true;
    for (const context of temporaryContexts.values()) if (context.pages.has(targetId)) return true;
    return false;
  };
  /**
   * Disposing a context closes whatever is left in it. Its entry stays until Chromium answers, so a
   * late detach of one of its pages is still recognised as temporary.
   */
  const disposeContext = (id: string): Promise<void> => {
    const context = temporaryContexts.get(id);
    if (!context) return Promise.resolve();
    if (context.disposing) return context.disposing;
    const state = scopes.get(context.sid);
    if (state?.temporaryId === id) {
      // A new temporary tab after this one gets a new, empty context.
      delete state.temporary;
      delete state.temporaryId;
    }
    context.disposing = (async () => {
      try {
        if (!disposed) await poolSend("Target.disposeBrowserContext", { browserContextId: id });
      } catch {
        // The browser is gone, or the context already went with its last window.
      } finally {
        temporaryContexts.delete(id);
      }
    })();
    return context.disposing;
  };
  /** A temporary context goes as soon as it holds no page and none is being opened in it. */
  const disposeIfEmpty = (id: string | undefined): void => {
    if (id === undefined) return;
    const context = temporaryContexts.get(id);
    if (context && !context.disposing && context.pages.size === 0 && context.creating === 0)
      void disposeContext(id);
  };

  const liveScope = (sid: string) => {
    const state = scopes.get(sid);
    return state === undefined || state.disposed ? undefined : state;
  };
  const emitAttached = (sid: string, target: TargetRef) => {
    const state = liveScope(sid);
    if (!state || state.closing) return;
    for (const callback of state.attached) callback(target);
    const info = infos.get(target.targetId);
    if (info) for (const callback of state.metadata) callback(info);
  };
  const inheritedOwner = (target: TargetRef): string | undefined => {
    const parent = target.type === "iframe" ? target.parentTargetId : target.openerTabId;
    return parent === undefined || retiredTargets.has(parent) ? undefined : owners.get(parent);
  };
  const claim = (sid: string, targetId: string): void => {
    const previous = owners.get(targetId);
    if (previous !== undefined && previous !== sid)
      throw new Error("Browser target belongs to another client session");
    if (previous === sid) return;
    owners.set(targetId, sid);
    const target = targets.get(targetId);
    if (target) emitAttached(sid, target);
    // A child can attach before the new root's createTarget acknowledgement.
    for (const child of targets.values()) {
      if (!owners.has(child.targetId) && inheritedOwner(child) === sid) claim(sid, child.targetId);
    }
  };

  /**
   * Finds the session of a page that names no opener: a link pressed with the middle button or with
   * Ctrl, or what the Claude extension opens. It is taken for opened from the panel, or a page, of its
   * window, else from the page or panel used last.
   */
  const adopt = async (target: TargetRef): Promise<void> => {
    const orphan = () =>
      !disposed &&
      targets.get(target.targetId) === target &&
      !owners.has(target.targetId) &&
      !retiredTargets.has(target.targetId);
    // A page this gateway asked for attaches before the acknowledgement that names it.
    await Promise.allSettled([...scopes.values()].flatMap((state) => [...state.creates]));
    if (!orphan()) return;
    // A temporary context is one session's, and no extension runs in it to tell more.
    const apart = temporaryContexts.get(target.browserContextId ?? "")?.pages;
    const { beside, front } = apart
      ? { beside: [...apart], front: false }
      : // Nobody would ever see or close a page left over because the extension is starting again.
        await options.placeOf!(target.targetId).catch(() => ({ beside: [], front: false }));
    const lately = [...used].reverse();
    const opener = [
      ...[...panels].filter(([, page]) => beside.includes(page)).map(([panel]) => panel),
      ...lately.filter((id) => beside.includes(id)),
      ...beside,
      ...(apart ? [] : lately),
    ].find((id) => owners.has(id) && !retiredTargets.has(id));
    if (!orphan() || opener === undefined) return;
    target.openerTabId = opener;
    if (!front) target.behind = true;
    claim(owners.get(opener)!, target.targetId);
  };
  // What is there already, such as the window Chromium starts with, belongs to nobody.
  let started = false;
  browser.onAttached((target) => {
    if (disposed) return;
    const previous = targets.get(target.targetId);
    if (previous?.sessionId === target.sessionId) return;
    if (previous) sessions.delete(previous.sessionId);
    targets.set(target.targetId, target);
    sessions.set(target.sessionId, target.targetId);
    if (target.type === "page" && target.browserContextId !== undefined)
      temporaryContexts.get(target.browserContextId)?.pages.add(target.targetId);
    const worksOn = panels.get(target.targetId);
    if (worksOn !== undefined) {
      target.openerTabId = worksOn;
      target.panel = true;
      // Whoever asked for it brings it to the front.
      target.behind = true;
      // Nor does it report where a side panel is.
      const { targetId, address: url = "" } = target;
      infos.set(targetId, { targetId, type: "page", url, title: "" });
    }
    if (retiredTargets.has(target.targetId)) return;
    const owner = owners.get(target.targetId);
    if (owner !== undefined) {
      emitAttached(owner, target);
      liveScope(owner)?.pendingCreates.get(target.targetId)?.resolve();
    } else {
      const parentOwner = inheritedOwner(target);
      if (parentOwner === undefined) {
        const placed = options.placeOf !== undefined || isTemporary(target.targetId);
        if (placed && started && target.type === "page") void adopt(target).catch(() => undefined);
        return;
      }
      if (target.type !== "page") {
        claim(parentOwner, target.targetId);
        return;
      }
      // A session starts reading a claimed page at once. Every other listener for this attach has to
      // have run first, or the agent link has nothing to give it and the page stays unmirrored.
      queueMicrotask(() => {
        if (disposed || targets.get(target.targetId) !== target) return;
        if (!owners.has(target.targetId)) claim(parentOwner, target.targetId);
      });
    }
  });
  started = true;
  browser.onDetached((target) => {
    if (disposed || targets.get(target.targetId)?.sessionId !== target.sessionId) return;
    const owner = owners.get(target.targetId);
    const retired = retiredTargets.has(target.targetId);
    const context = target.type === "page" ? contextOf(target.targetId) : undefined;
    targets.delete(target.targetId);
    sessions.delete(target.sessionId);
    infos.delete(target.targetId);
    owners.delete(target.targetId);
    createdRoots.delete(target.targetId);
    retiredTargets.delete(target.targetId);
    panels.delete(target.targetId);
    used.delete(target.targetId);
    if (owner !== undefined && !retired) {
      const state = liveScope(owner);
      if (state) {
        state.pendingCreates.get(target.targetId)?.reject(new Error("Created page detached"));
        for (const callback of state.detached) callback(target);
      }
    }
    if (target.type === "page") {
      for (const [id, temporary] of temporaryContexts)
        if (temporary.pages.delete(target.targetId)) disposeIfEmpty(id);
      disposeIfEmpty(context);
    }
  });
  browser.onTargetInfoChanged((info) => {
    if (disposed) return;
    infos.set(info.targetId, info);
    if (retiredTargets.has(info.targetId)) return;
    const owner = owners.get(info.targetId);
    if (owner !== undefined) {
      const state = liveScope(owner);
      if (state && targets.has(info.targetId))
        for (const callback of state.metadata) callback(info);
      return;
    }
    // Some Chromium notifications report opener metadata after attachment.
    const target = targets.get(info.targetId);
    if (target && (info.openerTabId !== undefined || info.parentTargetId !== undefined)) {
      if (info.openerTabId !== undefined) target.openerTabId = info.openerTabId;
      if (info.parentTargetId !== undefined) target.parentTargetId = info.parentTargetId;
      const parentOwner = inheritedOwner(target);
      if (parentOwner !== undefined) claim(parentOwner, target.targetId);
    }
  });

  const poolSend = (method: string, params?: Record<string, unknown>) => {
    if (!browser.sendBrowser) return Promise.reject(new Error("Browser/root CDP is unavailable"));
    return browser.sendBrowser(method, params);
  };

  let login: string | undefined;
  let loginRead = false;
  const loginTimer =
    options.onSignedIn || options.onLoginState
      ? setInterval(() => {
          void poolSend("Storage.getCookies")
            .then((saved) => {
              const current = loginValue(
                (saved as { cookies?: Record<string, unknown>[] }).cookies,
              );
              const changed = current !== login;
              const signedIn = loginRead && current !== undefined && changed;
              login = current;
              loginRead = true;
              if (disposed) return;
              if (signedIn) options.onSignedIn?.();
              options.onLoginState?.(current !== undefined, changed);
            })
            .catch(() => undefined);
        }, LOGIN_CHECK_MS)
      : undefined;
  loginTimer?.unref?.();

  function scope(sid: string): ClientBrowserScope {
    if (disposed) throw new Error("Client browser pool is disposed");
    if (sid.trim().length === 0) throw new TypeError("Client session id must not be empty");
    const previous = liveScope(sid);
    if (previous) return previous.facade;
    const ensureActive = (allowClosing = false) => {
      if (disposed || state.disposed || (!allowClosing && state.closing))
        throw new Error("Client browser scope is closed");
    };
    const ownsTarget = (targetId: string) =>
      owners.get(targetId) === sid && !retiredTargets.has(targetId);
    const ownTargets = () => [...targets.values()].filter((target) => ownsTarget(target.targetId));
    const ownWindows = new Set<unknown>();
    const track = (off: () => void) => {
      let subscribed = true;
      const unsubscribe = () => {
        if (!subscribed) return;
        subscribed = false;
        state.unsubscribe.delete(unsubscribe);
        off();
      };
      state.unsubscribe.add(unsubscribe);
      return unsubscribe;
    };
    const awaitCreatedPage = (targetId: string): Promise<void> => {
      if (targets.get(targetId)?.type === "page") return Promise.resolve();
      return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (error?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          state.pendingCreates.delete(targetId);
          if (error) reject(error);
          else resolve();
        };
        const timer = setTimeout(
          () => finish(new Error("Created page did not attach")),
          CREATE_ATTACH_TIMEOUT_MS,
        );
        timer.unref?.();
        state.pendingCreates.set(targetId, {
          resolve: () => finish(),
          reject: (error) => finish(error),
        });
      });
    };
    const cleanupCreatedPage = async (targetId: string): Promise<void> => {
      retiredTargets.add(targetId);
      try {
        const result = (await poolSend("Target.closeTarget", { targetId })) as
          { success?: boolean } | undefined;
        // If attachment never happened, there is no flat detach callback to clear the claim.
        if (result?.success !== false && !targets.has(targetId)) {
          owners.delete(targetId);
          createdRoots.delete(targetId);
        }
      } catch {
        // Keep ownership on cleanup failure so a surviving page never passes to another client.
      }
    };
    const createPage = async (url: string, browserContextId?: string): Promise<unknown> => {
      // Force an independent window rather than another background tab in a client's window.
      const offset = (openedWindows++ % WINDOW_OFFSETS) * WINDOW_OFFSET_STEP;
      const result = (await poolSend("Target.createTarget", {
        url,
        ...(browserContextId === undefined ? {} : { browserContextId }),
        newWindow: true,
        // Chromium would offset it from the last active window, which may be in a picture's slot.
        // Each keeps an edge showing, as Chromium stops drawing a window that is fully covered.
        left: offset,
        top: offset,
        width: options.windowSize?.width ?? 1050,
        height: options.windowSize?.height ?? 980,
      })) as {
        targetId?: string;
      };
      if (typeof result.targetId !== "string")
        throw new Error("Target.createTarget returned no id");
      if (browserContextId !== undefined)
        temporaryContexts.get(browserContextId)?.pages.add(result.targetId);
      if (disposed || state.disposed || state.closing) {
        if (!owners.has(result.targetId)) owners.set(result.targetId, sid);
        createdRoots.add(result.targetId);
        await cleanupCreatedPage(result.targetId);
        throw new Error("Client scope closed while creating a page");
      }
      createdRoots.add(result.targetId);
      try {
        claim(sid, result.targetId);
        // TabLifecycle activates immediately after createTarget resolves. Guarantee that
        // its target/session and all scoped observers are ready even when ACK comes first.
        await awaitCreatedPage(result.targetId);
        ensureActive();
        return result;
      } catch (error) {
        await cleanupCreatedPage(result.targetId);
        throw error;
      }
    };
    const createTemporaryContext = async (): Promise<string> => {
      const { browserContextId } = (await poolSend("Target.createBrowserContext", {
        // Should the gateway's connection end (a restart), Chromium disposes of it by itself.
        disposeOnDetach: true,
      })) as { browserContextId?: unknown };
      if (typeof browserContextId !== "string")
        throw new Error("Target.createBrowserContext returned no id");
      temporaryContexts.set(browserContextId, { sid, pages: new Set(), creating: 0 });
      try {
        // Downloads reach the shared spool only from the profile's own context, whose behaviour
        // the download manager sets. A new context would otherwise save them where Chromium likes.
        // Without eventsEnabled the browser says nothing of any download any more, in no context.
        await poolSend("Browser.setDownloadBehavior", {
          behavior: "deny",
          browserContextId,
          eventsEnabled: true,
        });
        ensureActive();
      } catch (error) {
        await disposeContext(browserContextId);
        throw error;
      }
      return browserContextId;
    };
    const temporaryContext = (): Promise<string> => {
      ensureActive();
      if (!state.temporary) {
        const creating = createTemporaryContext();
        state.temporary = creating;
        void creating.then(
          (id) => {
            if (state.temporary === creating) state.temporaryId = id;
          },
          () => {
            if (state.temporary === creating) delete state.temporary;
          },
        );
      }
      return state.temporary;
    };
    const disposeOwnContexts = async (): Promise<void> => {
      const pending = state.temporary;
      delete state.temporary;
      delete state.temporaryId;
      await pending?.catch(() => undefined);
      await Promise.all(
        [...temporaryContexts]
          .filter(([, context]) => context.sid === sid)
          .map(([id]) => disposeContext(id)),
      );
    };
    const closeOwned = (): Promise<void> => {
      if (state.closePromise) return state.closePromise;
      ensureActive();
      state.closing = true;
      state.closePromise = (async () => {
        try {
          for (const pending of [...state.pendingCreates.values()])
            pending.reject(new Error("Client scope closed while creating a page"));
          // Do not release/reassign this SID while an already dispatched createTarget can
          // still acknowledge and produce another window. Closing forces those results to reap.
          await Promise.allSettled([...state.creates]);
          // A side panel goes with its page.
          const pages = new Set(
            ownTargets()
              .filter((target) => target.type === "page" && !target.panel)
              .map((target) => target.targetId),
          );
          for (const targetId of createdRoots)
            if (owners.get(targetId) === sid) pages.add(targetId);
          const results = await Promise.allSettled(
            [...pages].map(async (targetId) => {
              const result = (await poolSend("Target.closeTarget", { targetId }).catch(
                (error: unknown) => {
                  // It has gone by itself, or is on its way since it was last told to.
                  if (!/No target with given id/.test(String(error))) throw error;
                },
              )) as { success?: boolean } | undefined;
              if (result?.success === false) throw new Error("Created page did not close");
              if (!targets.has(targetId)) {
                owners.delete(targetId);
                createdRoots.delete(targetId);
              }
            }),
          );
          // Whatever is left in a temporary context goes with it, and so do its cookies.
          await disposeOwnContexts();
          const failure = results.find((result) => result.status === "rejected");
          if (failure?.status === "rejected") throw failure.reason;
        } finally {
          facade.dispose();
        }
      })();
      return state.closePromise;
    };
    const facade: ClientBrowserScope = {
      sid,
      ownsTarget,
      targets: ownTargets,
      temporaryContext,
      isTemporary: (targetId) => ownsTarget(targetId) && isTemporary(targetId),
      async openClaudePanel(targetId) {
        ensureActive();
        const { claude } = options;
        // Extensions do not run in a temporary context.
        if (!claude || !ownsTarget(targetId) || isTemporary(targetId))
          throw new Error("Claude is not available for this page");
        // Pressed for again, it is still the same one.
        let opening = openingPanels.get(targetId);
        if (opening === undefined) {
          opening = (async () => {
            // The panel opens for the page that its window shows.
            await poolSend("Target.activateTarget", { targetId });
            const panel = await claude.openPanel(targetId);
            panels.set(panel, targetId);
            // Chromium attaches to tabs by itself, and a side panel is none.
            if (!targets.has(panel))
              await poolSend("Target.attachToTarget", { targetId: panel, flatten: true });
            return panel;
          })().finally(() => openingPanels.delete(targetId));
          openingPanels.set(targetId, opening);
        }
        return opening;
      },
      async ungroup(targetId) {
        ensureActive();
        if (!ownsTarget(targetId)) throw new Error("This page is not the session's");
        await options.ungroup?.(panels.get(targetId) ?? targetId);
      },
      used(targetId) {
        if (ownsTarget(targetId)) noteUse(targetId);
      },
      async send(sessionId, method, params) {
        ensureActive();
        const targetId = sessions.get(sessionId);
        if (targetId === undefined || !ownsTarget(targetId))
          throw new Error("CDP session does not belong to this client");
        // A target CDP session can also carry global Browser/Target commands. Do not expose them.
        if (method.startsWith("Browser.") || method.startsWith("Target."))
          throw new Error("Browser-level commands require the scoped root interface");
        return browser.send(sessionId, method, params);
      },
      async sendBrowser(method, params = {}) {
        ensureActive();
        if (method === "Target.createTarget") {
          const contextId = params.browserContextId;
          // The profile's own context, or this scope's live temporary one: never a context named
          // by anyone else, which could hold another session's or another profile's state.
          const context =
            typeof contextId === "string" ? temporaryContexts.get(contextId) : undefined;
          if (contextId !== undefined && (context?.sid !== sid || context.disposing))
            throw new Error("Client windows must use the shared browser profile");
          if (typeof params.url !== "string") throw new TypeError("A new page requires a URL");
          if (context) context.creating++;
          const creating = createPage(params.url, context ? (contextId as string) : undefined);
          state.creates.add(creating);
          void creating.then(
            () => state.creates.delete(creating),
            () => state.creates.delete(creating),
          );
          if (context)
            void creating
              .catch(() => undefined)
              .finally(() => {
                context.creating--;
                disposeIfEmpty(contextId as string);
              });
          return creating;
        }
        if (method === "Target.activateTarget" || method === "Target.closeTarget") {
          const id = params.targetId;
          if (typeof id !== "string" || !ownsTarget(id) || targets.get(id)?.type !== "page")
            throw new Error("Page does not belong to this client");
          if (method === "Target.closeTarget") return poolSend(method, { targetId: id });
          noteUse(id);
          // A side panel shows while its window shows the page it works on.
          return poolSend(method, { targetId: panels.get(id) ?? id });
        }
        if (method === "Browser.getWindowForTarget") {
          const id = params.targetId;
          if (typeof id !== "string" || !ownsTarget(id))
            throw new Error("Page does not belong to this client");
          const found = (await poolSend(method, { targetId: id })) as { windowId: number };
          ownWindows.add(found.windowId);
          return found;
        }
        if (
          method === "Browser.getWindowBounds" ||
          method === "Browser.setWindowBounds" ||
          method === "Browser.setContentsSize"
        ) {
          if (!ownWindows.has(params.windowId as number))
            throw new Error("Window does not belong to this client");
          return poolSend(method, params);
        }
        throw new Error(`Browser command is not available in a client scope: ${method}`);
      },
      onAttached(callback) {
        ensureActive();
        state.attached.add(callback);
        for (const target of ownTargets()) callback(target);
      },
      onDetached(callback) {
        ensureActive();
        state.detached.add(callback);
      },
      onTargetInfoChanged(callback) {
        ensureActive();
        state.metadata.add(callback);
        for (const info of infos.values()) if (ownsTarget(info.targetId)) callback(info);
      },
      onSessionEvent<K extends keyof FlatSessionEventMap>(
        method: K,
        callback: (sessionId: string, event: FlatSessionEventMap[K]) => void,
      ) {
        ensureActive();
        return track(
          browser.onSessionEvent(method, (sessionId, event) => {
            const targetId = sessions.get(sessionId);
            if (!state.disposed && targetId !== undefined && ownsTarget(targetId))
              callback(sessionId, event);
          }),
        );
      },
      onBrowserEvent<K extends keyof BrowserSessionEventMap>(
        method: K,
        callback: (event: BrowserSessionEventMap[K]) => void,
      ) {
        ensureActive();
        if (method !== "Target.targetCrashed")
          throw new Error("Download events must be routed by the shared browser download manager");
        return track(
          browser.onBrowserEvent?.(method, (event) => {
            const targetId = (event as BrowserSessionEventMap["Target.targetCrashed"]).targetId;
            if (!state.disposed && ownsTarget(targetId)) callback(event);
          }) ?? (() => {}),
        );
      },
      isAlive: () =>
        !disposed && !state.disposed && !state.closing && browser.isAlive?.() !== false,
      close: closeOwned,
      kill: closeOwned,
      dispose() {
        if (state.disposed) return;
        state.disposed = true;
        for (const pending of [...state.pendingCreates.values()])
          pending.reject(new Error("Client scope closed while creating a page"));
        for (const off of [...state.unsubscribe]) off();
        state.attached.clear();
        state.detached.clear();
        state.metadata.clear();
      },
    };
    const state: ScopeState = {
      sid,
      facade,
      disposed: false,
      closing: false,
      attached: new Set(),
      detached: new Set(),
      metadata: new Set(),
      unsubscribe: new Set(),
      pendingCreates: new Map(),
      creates: new Set(),
    };
    scopes.set(sid, state);
    return facade;
  }

  return {
    scope,
    ownerOf: (targetId) => (retiredTargets.has(targetId) ? undefined : owners.get(targetId)),
    isTemporary,
    isTemporaryContext,
    dispose() {
      if (disposed) return;
      disposed = true;
      if (loginTimer) clearInterval(loginTimer);
      for (const state of scopes.values()) state.facade.dispose();
      scopes.clear();
      owners.clear();
      targets.clear();
      sessions.clear();
      infos.clear();
      createdRoots.clear();
      retiredTargets.clear();
      temporaryContexts.clear();
    },
  };
}

function isSiteCookie(cookie: Record<string, unknown>): boolean {
  return typeof cookie.domain === "string" && /(^|\.)claude\.ai$/i.test(cookie.domain);
}

/** The site's login token; a forced logout clears it. Undefined means signed out. */
function loginValue(cookies: Record<string, unknown>[] = []): string | undefined {
  const cookie = cookies.find((item) => item.name === "sessionKey" && isSiteCookie(item));
  return typeof cookie?.value === "string" && cookie.value !== "" ? cookie.value : undefined;
}

export function isClaudeUrl(url: string | undefined): boolean {
  try {
    return /(^|\.)claude\.ai$/i.test(new URL(url ?? "").hostname);
  } catch {
    return false;
  }
}

/**
 * Where a page left on Claude's sign-in screen should go once the profile signed in; null for any
 * other page. Only the bare /login and /logout screens qualify: the email link page (/magic-link),
 * an OAuth authorization (/oauth/..., such as Claude Code's) and the steps under /login/... finish
 * the sign-in themselves, and moving them away midway breaks it.
 */
export function afterSignInUrl(url: string | undefined): string | null {
  if (!isClaudeUrl(url)) return null;
  const page = new URL(url!);
  if (!/^\/(login|logout)\/?$/i.test(page.pathname)) return null;
  const back = page.searchParams.get("returnTo") ?? "";
  const safe =
    back.startsWith("/") && !back.startsWith("//") && !/^\/(login|logout)(\/|\?|$)/i.test(back);
  return `${page.origin}${safe ? back : "/"}`;
}
