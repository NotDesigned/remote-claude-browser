import { describe, expect, it, vi } from "vitest";
import type { TargetRef } from "../types";
import type {
  BrowserHandle,
  BrowserSessionEventMap,
  BrowserTargetInfo,
  FlatSessionEventMap,
} from "./launch";
import {
  afterSignInUrl,
  createClientBrowserPool,
  type ClientBrowserPoolOptions,
  type ClientBrowserScope,
} from "./client-scope";

class FakeBrowser implements BrowserHandle {
  readonly refs = new Map<string, TargetRef>();
  readonly infos = new Map<string, BrowserTargetInfo>();
  readonly attached = new Set<(target: TargetRef) => void>();
  readonly detached = new Set<(target: TargetRef) => void>();
  readonly changed = new Set<(info: BrowserTargetInfo) => void>();
  readonly sessionEvents = new Map<string, Set<(session: string, event: unknown) => void>>();
  readonly browserEvents = new Map<string, Set<(event: unknown) => void>>();
  create: (params: Record<string, unknown>) => Promise<unknown> = async () => ({
    targetId: "created",
  });
  send = vi.fn(
    async (
      _session: string,
      _method: string,
      _params?: Record<string, unknown>,
    ): Promise<unknown> => ({}),
  );
  sendBrowser = vi.fn(
    async (method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
      if (method === "Target.createTarget") return this.create(params);
      if (method === "Target.closeTarget") {
        const ref = this.refs.get(params.targetId as string);
        if (ref) this.detach(ref);
      }
      return { success: true };
    },
  );
  close = vi.fn(async () => {});
  kill = vi.fn(async () => {});
  isAlive = () => true;
  onAttached(callback: (target: TargetRef) => void) {
    this.attached.add(callback);
    for (const target of this.refs.values()) callback(target);
  }
  onDetached(callback: (target: TargetRef) => void) {
    this.detached.add(callback);
  }
  onTargetInfoChanged(callback: (info: BrowserTargetInfo) => void) {
    this.changed.add(callback);
    for (const info of this.infos.values()) callback(info);
  }
  onSessionEvent<K extends keyof FlatSessionEventMap>(
    method: K,
    callback: (session: string, event: FlatSessionEventMap[K]) => void,
  ) {
    const callbacks = this.sessionEvents.get(method) ?? new Set();
    this.sessionEvents.set(method, callbacks);
    callbacks.add(callback as (session: string, event: unknown) => void);
    return () => callbacks.delete(callback as (session: string, event: unknown) => void);
  }
  onBrowserEvent<K extends keyof BrowserSessionEventMap>(
    method: K,
    callback: (event: BrowserSessionEventMap[K]) => void,
  ) {
    const callbacks = this.browserEvents.get(method) ?? new Set();
    this.browserEvents.set(method, callbacks);
    callbacks.add(callback as (event: unknown) => void);
    return () => callbacks.delete(callback as (event: unknown) => void);
  }
  attach(target: TargetRef) {
    this.refs.set(target.targetId, target);
    for (const cb of this.attached) cb(target);
  }
  detach(target: TargetRef) {
    if (this.refs.get(target.targetId)?.sessionId === target.sessionId)
      this.refs.delete(target.targetId);
    for (const cb of this.detached) cb(target);
  }
  info(info: BrowserTargetInfo) {
    this.infos.set(info.targetId, info);
    for (const cb of this.changed) cb(info);
  }
  sessionEvent(session: string, event: unknown) {
    for (const cb of this.sessionEvents.get("Runtime.bindingCalled") ?? []) cb(session, event);
  }
  crash(targetId: string) {
    for (const cb of this.browserEvents.get("Target.targetCrashed") ?? [])
      cb({ targetId, status: "crashed", errorCode: 3 });
  }
}
const page = (id: string): TargetRef => ({ targetId: id, sessionId: `cdp-${id}`, type: "page" });
const frame = (id: string, parentTargetId: string, sessionId = `cdp-${id}`): TargetRef => ({
  targetId: id,
  sessionId,
  type: "iframe",
  parentTargetId,
});
/**
 * A page becomes a session's own the one way a session gets one: it asks for a new window, and
 * Chromium attaches the page (with any frames given) before acknowledging it.
 */
async function openPage(
  browser: FakeBrowser,
  scope: ClientBrowserScope,
  created: TargetRef,
  ...children: TargetRef[]
): Promise<void> {
  const create = browser.create;
  browser.create = async () => {
    browser.attach(created);
    for (const child of children) browser.attach(child);
    return { targetId: created.targetId };
  };
  try {
    await scope.sendBrowser!("Target.createTarget", { url: "about:blank" });
  } finally {
    browser.create = create;
  }
}

describe("shared-browser client scopes", () => {
  it("gives a created page only to its session and replays its target and metadata", async () => {
    const browser = new FakeBrowser();
    // A page no session opened, such as the window Chromium starts with.
    browser.attach(page("second"));
    const pool = createClientBrowserPool(browser),
      a = pool.scope("a"),
      b = pool.scope("b");
    const attach = vi.fn(),
      metadata = vi.fn();
    a.onAttached(attach);
    a.onTargetInfoChanged(metadata);
    browser.create = async () => {
      browser.attach(page("first"));
      browser.info({
        targetId: "first",
        type: "page",
        url: "https://fixture.test/one",
        title: "First",
      });
      return { targetId: "first" };
    };
    await a.sendBrowser!("Target.createTarget", { url: "https://fixture.test/one" });
    expect(attach).toHaveBeenCalledExactlyOnceWith(page("first"));
    expect(metadata).toHaveBeenCalledExactlyOnceWith(browser.infos.get("first"));
    expect(a.targets()).toEqual([page("first")]);
    expect(b.targets()).toEqual([]);
    expect(pool.ownerOf("first")).toBe("a");
    expect(pool.ownerOf("second")).toBeUndefined();
    expect(a.ownsTarget("second")).toBe(false);
    const late = vi.fn();
    a.onAttached(late);
    expect(late).toHaveBeenCalledExactlyOnceWith(page("first"));
    expect(b.ownsTarget("first")).toBe(false);
    await expect(b.sendBrowser!("Target.activateTarget", { targetId: "first" })).rejects.toThrow(
      "does not belong",
    );
    await expect(b.send("cdp-first", "Page.reload")).rejects.toThrow("does not belong");
    pool.dispose();
  });

  it("rejects cross-client sessions and global browser commands before raw CDP dispatch", async () => {
    const browser = new FakeBrowser();
    const pool = createClientBrowserPool(browser),
      a = pool.scope("a");
    await openPage(browser, a, page("one"));
    await openPage(browser, pool.scope("b"), page("two"));
    browser.sendBrowser.mockClear();
    await expect(a.send("cdp-two", "Input.insertText", { text: "other client" })).rejects.toThrow(
      "does not belong",
    );
    await expect(a.send("cdp-one", "Browser.close")).rejects.toThrow("Browser-level");
    await expect(a.send("cdp-one", "Target.activateTarget", { targetId: "two" })).rejects.toThrow(
      "Browser-level",
    );
    await expect(a.sendBrowser!("Target.closeTarget", { targetId: "two" })).rejects.toThrow(
      "does not belong",
    );
    await expect(a.sendBrowser!("Target.activateTarget", { targetId: "two" })).rejects.toThrow(
      "does not belong",
    );
    await expect(
      a.sendBrowser!("Browser.setDownloadBehavior", { downloadPath: "/tmp/other" }),
    ).rejects.toThrow("not available");
    expect(browser.send).not.toHaveBeenCalled();
    expect(browser.sendBrowser).not.toHaveBeenCalled();
    await a.send("cdp-one", "Input.insertText", { text: "own client" });
    await a.sendBrowser!("Target.activateTarget", { targetId: "one" });
    expect(browser.send).toHaveBeenCalledExactlyOnceWith("cdp-one", "Input.insertText", {
      text: "own client",
    });
    expect(browser.sendBrowser).toHaveBeenCalledExactlyOnceWith("Target.activateTarget", {
      targetId: "one",
    });
    pool.dispose();
  });

  it("hands over a new window after every other listener has seen it attach", async () => {
    const browser = new FakeBrowser(),
      pool = createClientBrowserPool(browser),
      a = pool.scope("a");
    await openPage(browser, a, page("opener"));
    const order: string[] = [];
    browser.onAttached((target) => order.push(`later listener ${target.targetId}`));
    a.onAttached((target) => order.push(`session ${target.targetId}`));

    browser.attach({ ...page("window"), openerTabId: "opener" });
    await Promise.resolve();

    expect(order.filter((entry) => entry.endsWith("window"))).toEqual([
      "later listener window",
      "session window",
    ]);
    expect(pool.ownerOf("window")).toBe("a");
  });

  describe("a page that names no opener", () => {
    const setup = (more: Partial<ClientBrowserPoolOptions> = {}) => {
      const browser = new FakeBrowser();
      browser.attach(page("start"));
      /** The pages beside each page in its window, and those their window does not show. */
      const windows = { beside: {} as Record<string, string[]>, hidden: ["work"] };
      const claude = { openPanel: vi.fn(async (targetId: string) => `panel-${targetId}`) };
      const placeOf = vi.fn(async (targetId: string) => ({
        beside: windows.beside[targetId] ?? [],
        front: !windows.hidden.includes(targetId),
      }));
      const sendBrowser = browser.sendBrowser.getMockImplementation()!;
      browser.sendBrowser.mockImplementation(async (method, params = {}) => {
        if (method === "Target.attachToTarget")
          browser.attach({
            ...page(params.targetId as string),
            address: "chrome-extension://claude/sidepanel.html",
          });
        return sendBrowser(method, params);
      });
      const pool = createClientBrowserPool(browser, { placeOf, claude, ...more });
      return { browser, windows, claude, placeOf, pool, a: pool.scope("a"), b: pool.scope("b") };
    };
    const settled = () => new Promise((resolve) => setImmediate(resolve));

    it("is behind the page it came from, as a link pressed with the middle button is", async () => {
      const { browser, windows, pool, a, b } = setup({ claude: undefined });
      for (const id of ["first", "shop"]) await openPage(browser, a, page(id));
      await openPage(browser, b, page("news"));
      const attached = vi.fn();
      a.onAttached(attached);
      windows.beside.work = ["first", "shop"];
      a.used("shop");
      // Somebody else does something meanwhile.
      b.used("news");
      browser.attach(page("work"));
      await settled();
      expect(pool.ownerOf("work")).toBe("a");
      expect(attached).toHaveBeenLastCalledWith(
        expect.objectContaining({ targetId: "work", openerTabId: "shop", behind: true }),
      );
      expect(pool.ownerOf("start")).toBeUndefined();
      pool.dispose();
    });

    it("shows a page's panel, which its session owns, in that page's window", async () => {
      const { browser, claude, pool, a, b } = setup();
      await openPage(browser, a, page("shop"));
      const attached = vi.fn(),
        described = vi.fn();
      a.onAttached(attached);
      a.onTargetInfoChanged(described);
      expect(await a.openClaudePanel("shop")).toBe("panel-shop");
      await settled();
      // Whoever pressed the button brings it to the front.
      const panel = { targetId: "panel-shop", openerTabId: "shop", panel: true, behind: true };
      expect(attached).toHaveBeenLastCalledWith(expect.objectContaining(panel));
      expect(described).toHaveBeenLastCalledWith(
        expect.objectContaining({ url: "chrome-extension://claude/sidepanel.html" }),
      );
      expect(pool.ownerOf("panel-shop")).toBe("a");
      // The browser opened it for what the window shows, and shows it with that.
      const activate = ["Target.activateTarget", { targetId: "shop" }];
      expect(browser.sendBrowser.mock.calls).toContainEqual(activate);
      browser.sendBrowser.mockClear();
      await a.sendBrowser!("Target.activateTarget", { targetId: "panel-shop" });
      expect(browser.sendBrowser.mock.calls).toEqual([activate]);
      await a.sendBrowser!("Target.closeTarget", { targetId: "panel-shop" });
      expect(browser.sendBrowser).toHaveBeenLastCalledWith("Target.closeTarget", {
        targetId: "panel-shop",
      });
      await expect(b.openClaudePanel("shop")).rejects.toThrow("not available");
      expect(claude.openPanel).toHaveBeenCalledOnce();
      pool.dispose();
    });

    it("ends the tab group of its own page only, also from the page's panel", async () => {
      const ungroup = vi.fn(async () => {});
      const { browser, pool, a, b } = setup({ ungroup });
      await openPage(browser, a, page("shop"));
      await a.openClaudePanel("shop");
      await a.ungroup("panel-shop");
      expect(ungroup.mock.calls).toEqual([["shop"]]);
      await expect(b.ungroup("shop")).rejects.toThrow("not the session's");
      expect(ungroup).toHaveBeenCalledOnce();
      pool.dispose();
    });

    it("opens one panel for two presses in a row", async () => {
      const { browser, claude, pool, a } = setup();
      await openPage(browser, a, page("shop"));
      browser.sendBrowser.mockClear();
      const presses = [a.openClaudePanel("shop"), a.openClaudePanel("shop")];
      expect(await Promise.all(presses)).toEqual(["panel-shop", "panel-shop"]);
      expect(claude.openPanel).toHaveBeenCalledOnce();
      const attaching = browser.sendBrowser.mock.calls.filter(
        ([method]) => method === "Target.attachToTarget",
      );
      expect(attaching).toHaveLength(1);
      pool.dispose();
    });

    it("closes with a panel open, which goes by itself with its page", async () => {
      const { browser, pool, a } = setup();
      await openPage(browser, a, page("shop"));
      await openPage(browser, a, page("work"));
      await a.openClaudePanel("shop");
      const sendBrowser = browser.sendBrowser.getMockImplementation()!;
      browser.sendBrowser.mockImplementation(async (method, params = {}) => {
        if (method === "Target.closeTarget") {
          if (!browser.refs.has(params.targetId as string))
            throw new Error("Protocol error: No target with given id found");
          // Its page takes the panel along, and Claude just closed the tab it worked in.
          for (const id of ["panel-shop", "work"])
            if (browser.refs.has(id)) browser.detach(browser.refs.get(id)!);
        }
        return sendBrowser(method, params);
      });
      await a.close();
      expect(pool.scope("a").targets()).toEqual([]);
      const closed = browser.sendBrowser.mock.calls
        .filter(([method]) => method === "Target.closeTarget")
        .map(([, params]) => params!.targetId);
      expect(closed).toEqual(["shop", "work"]);
      pool.dispose();
    });

    it("gives the tabs it opens to the session of their window, or to the one used last", async () => {
      const { browser, windows, pool, a, b } = setup();
      await openPage(browser, a, page("shop"));
      await openPage(browser, b, page("news"));
      const opened: TargetRef[] = [];
      for (const scope of [a, b]) scope.onAttached((target) => opened.push(target));
      opened.length = 0;
      const open = async (id: string, beside: string[]) => {
        windows.beside[id] = beside;
        browser.attach(page(id));
        await settled();
        return [pool.ownerOf(id), opened.at(-1)?.openerTabId, opened.at(-1)?.behind];
      };
      // As the one that opens when the browser has just got the extension.
      await b.sendBrowser!("Target.activateTarget", { targetId: "news" });
      expect(await open("sign-in", ["shop"])).toEqual(["a", "shop", undefined]);
      expect(await open("window-1", [])).toEqual(["b", "news", undefined]);
      await a.openClaudePanel("shop");
      await a.sendBrowser!("Target.activateTarget", { targetId: "panel-shop" });
      expect(await open("work", ["shop"])).toEqual(["a", "panel-shop", true]);
      expect(await open("window-2", [])).toEqual(["a", "panel-shop", undefined]);
      // Two panels: the one opened last is not the one in use.
      await b.openClaudePanel("news");
      await b.sendBrowser!("Target.activateTarget", { targetId: "panel-news" });
      expect(await open("window-3", [])).toEqual(["b", "panel-news", undefined]);
      a.used("panel-shop");
      expect(await open("window-4", [])).toEqual(["a", "panel-shop", undefined]);
      b.used("news");
      expect(await open("window-5", [])).toEqual(["b", "news", undefined]);
      // What another session names is not its own.
      b.used("panel-shop");
      expect(await open("window-6", [])).toEqual(["b", "news", undefined]);
      // Gone meanwhile, it is the one before it.
      await b.sendBrowser!("Target.closeTarget", { targetId: "news" });
      expect(await open("window-7", [])).toEqual(["a", "panel-shop", undefined]);
      expect(pool.ownerOf("start")).toBeUndefined();
      pool.dispose();
    });

    it("is of the page used last, and behind it, while the gateway's extension does not answer", async () => {
      const { browser, placeOf, pool, a, b } = setup();
      await openPage(browser, a, page("shop"));
      await openPage(browser, b, page("news"));
      const attached = vi.fn();
      a.onAttached(attached);
      b.used("news");
      a.used("shop");
      placeOf.mockRejectedValueOnce(new Error("The extension's worker is not there"));
      browser.attach(page("link"));
      await settled();
      expect(pool.ownerOf("link")).toBe("a");
      expect(attached).toHaveBeenLastCalledWith(
        expect.objectContaining({ targetId: "link", openerTabId: "shop", behind: true }),
      );
      pool.dispose();
    });

    it("leaves a page that a session is just opening to that session", async () => {
      const { browser, placeOf, pool, a, b } = setup();
      await openPage(browser, a, page("shop"));
      await a.openClaudePanel("shop");
      placeOf.mockClear();
      let acknowledge = (_: unknown) => {};
      browser.create = () => new Promise((resolve) => (acknowledge = resolve));
      const creating = b.sendBrowser!("Target.createTarget", { url: "about:blank" });
      browser.attach(page("created"));
      await settled();
      expect(pool.ownerOf("created")).toBeUndefined();
      acknowledge({ targetId: "created" });
      await creating;
      await settled();
      expect(pool.ownerOf("created")).toBe("b");
      expect(placeOf).not.toHaveBeenCalled();
      pool.dispose();
    });

    it("has no panel for a temporary tab, and stays nobody's without the gateway's extension", async () => {
      const { browser, claude, pool, a } = setup();
      browser.sendBrowser.mockImplementation(async (method) =>
        method === "Target.createBrowserContext" ? { browserContextId: "apart" } : {},
      );
      const context = await a.temporaryContext();
      browser.sendBrowser.mockImplementation(async (method) => {
        if (method === "Target.createTarget") {
          browser.attach({ ...page("temporary"), browserContextId: context });
          return { targetId: "temporary" };
        }
        return {};
      });
      await a.sendBrowser!("Target.createTarget", {
        url: "about:blank",
        browserContextId: context,
      });
      await expect(a.openClaudePanel("temporary")).rejects.toThrow("not available");
      expect(claude.openPanel).not.toHaveBeenCalled();
      pool.dispose();

      const plain = new FakeBrowser(),
        other = createClientBrowserPool(plain),
        scope = other.scope("a");
      await openPage(plain, scope, page("shop"));
      plain.attach(page("orphan"));
      await settled();
      expect(other.ownerOf("orphan")).toBeUndefined();
      await expect(scope.openClaudePanel("shop")).rejects.toThrow("not available");
      other.dispose();
    });
  });

  it("claims attach-before-create results and all pending popup/iframe descendants", async () => {
    const browser = new FakeBrowser(),
      pool = createClientBrowserPool(browser),
      a = pool.scope("a"),
      b = pool.scope("b");
    const attached = vi.fn();
    a.onAttached(attached);
    browser.create = async () => {
      browser.attach(frame("nested", "child"));
      browser.attach(frame("child", "created"));
      browser.attach({ ...page("popup"), openerTabId: "created" });
      browser.attach(page("created"));
      return { targetId: "created" };
    };
    await a.sendBrowser!("Target.createTarget", { url: "https://fixture.test", newWindow: false });
    expect(browser.sendBrowser).toHaveBeenCalledWith("Target.createTarget", {
      url: "https://fixture.test",
      newWindow: true,
      left: 0,
      top: 0,
      width: 1050,
      height: 980,
    });
    expect(new Set(a.targets().map((t) => t.targetId))).toEqual(
      new Set(["created", "child", "nested", "popup"]),
    );
    expect(attached).toHaveBeenCalledTimes(4);
    expect(b.targets()).toEqual([]);
    for (const id of ["created", "child", "nested", "popup"]) expect(pool.ownerOf(id)).toBe("a");
    pool.dispose();
  });

  it("opens each window where an edge of it stays visible, left of the picture slots", async () => {
    const browser = new FakeBrowser(),
      pool = createClientBrowserPool(browser),
      a = pool.scope("a");
    let created = 0;
    browser.create = async () => {
      const targetId = `created-${created++}`;
      browser.attach(page(targetId));
      return { targetId };
    };
    await a.sendBrowser!("Target.createTarget", { url: "about:blank" });
    await a.sendBrowser!("Target.createTarget", { url: "about:blank" });
    expect(browser.sendBrowser).toHaveBeenLastCalledWith(
      "Target.createTarget",
      expect.objectContaining({ left: 10, top: 10 }),
    );
    pool.dispose();
  });

  it("lets a client move only its own window", async () => {
    const browser = new FakeBrowser(),
      pool = createClientBrowserPool(browser),
      a = pool.scope("a"),
      b = pool.scope("b");
    browser.create = async () => {
      browser.attach(page("created"));
      return { targetId: "created" };
    };
    await a.sendBrowser!("Target.createTarget", { url: "about:blank" });
    browser.sendBrowser.mockResolvedValue({ windowId: 7 });
    await expect(
      b.sendBrowser!("Browser.getWindowForTarget", { targetId: "created" }),
    ).rejects.toThrow("does not belong");
    const move = { windowId: 7, bounds: { left: 0, top: 0 } };
    await expect(a.sendBrowser!("Browser.setWindowBounds", move)).rejects.toThrow(
      "does not belong",
    );
    await a.sendBrowser!("Browser.getWindowForTarget", { targetId: "created" });
    await a.sendBrowser!("Browser.setWindowBounds", move);
    expect(browser.sendBrowser).toHaveBeenCalledWith("Browser.setWindowBounds", move);
    await expect(b.sendBrowser!("Browser.setWindowBounds", move)).rejects.toThrow(
      "does not belong",
    );
    pool.dispose();
  });

  it("claims create-ack-before-attach and late parent metadata without another client's events", async () => {
    const browser = new FakeBrowser(),
      pool = createClientBrowserPool(browser),
      a = pool.scope("a"),
      b = pool.scope("b");
    const aa = vi.fn(),
      bb = vi.fn();
    a.onAttached(aa);
    b.onAttached(bb);
    let settled = false;
    const creating = a.sendBrowser!("Target.createTarget", { url: "about:blank" }).then((value) => {
      settled = true;
      return value;
    });
    await vi.waitFor(() => expect(pool.ownerOf("created")).toBe("a"));
    expect(aa).not.toHaveBeenCalled();
    expect(settled).toBe(false);
    browser.attach(page("created"));
    await creating;
    await expect(a.sendBrowser!("Target.activateTarget", { targetId: "created" })).resolves.toEqual(
      { success: true },
    );
    browser.attach({ targetId: "late-child", sessionId: "cdp-child", type: "iframe" });
    browser.info({
      targetId: "late-child",
      type: "iframe",
      url: "https://frame.test",
      title: "",
      parentTargetId: "created",
    });
    expect(aa).toHaveBeenCalledTimes(2);
    expect(bb).not.toHaveBeenCalled();
    expect(pool.ownerOf("late-child")).toBe("a");
    await expect(
      a.sendBrowser!("Target.createTarget", { url: "about:blank", browserContextId: "escape" }),
    ).rejects.toThrow("shared browser profile");
    pool.dispose();
  });

  it("filters session and crash events and leaves download events for the shared router", async () => {
    const browser = new FakeBrowser();
    const pool = createClientBrowserPool(browser),
      a = pool.scope("a"),
      b = pool.scope("b");
    await openPage(browser, a, page("one"), frame("iframe-one", "one"));
    await openPage(browser, b, page("two"));
    const ae = vi.fn(),
      be = vi.fn(),
      ac = vi.fn(),
      bc = vi.fn();
    const off = a.onSessionEvent("Runtime.bindingCalled", ae);
    b.onSessionEvent("Runtime.bindingCalled", be);
    a.onBrowserEvent!("Target.targetCrashed", ac);
    b.onBrowserEvent!("Target.targetCrashed", bc);
    browser.sessionEvent("cdp-iframe-one", { payload: "one" });
    browser.sessionEvent("cdp-two", { payload: "two" });
    expect(ae).toHaveBeenCalledExactlyOnceWith("cdp-iframe-one", { payload: "one" });
    expect(be).toHaveBeenCalledExactlyOnceWith("cdp-two", { payload: "two" });
    browser.crash("one");
    expect(ac).toHaveBeenCalledOnce();
    expect(bc).not.toHaveBeenCalled();
    expect(() => a.onBrowserEvent!("Browser.downloadWillBegin", vi.fn())).toThrow(
      "shared browser download manager",
    );
    off();
    browser.sessionEvent("cdp-one", {});
    expect(ae).toHaveBeenCalledOnce();
    a.dispose();
    browser.crash("one");
    expect(ac).toHaveBeenCalledOnce();
    pool.dispose();
  });

  it("keeps ownership on process swap and ignores the old session's delayed detach", async () => {
    const browser = new FakeBrowser();
    const pool = createClientBrowserPool(browser),
      a = pool.scope("a");
    await openPage(browser, a, page("one"));
    const old = frame("child", "one", "old"),
      next = frame("child", "one", "new");
    browser.attach(old);
    browser.attach(next);
    browser.detach(old);
    expect(pool.ownerOf("child")).toBe("a");
    await expect(a.send("old", "Page.getLayoutMetrics")).rejects.toThrow("does not belong");
    await expect(a.send("new", "Page.getLayoutMetrics")).resolves.toEqual({});
    pool.dispose();
  });

  it("closes only its own windows and cannot recreate pages during shutdown", async () => {
    const browser = new FakeBrowser();
    const pool = createClientBrowserPool(browser),
      a = pool.scope("a"),
      b = pool.scope("b");
    await openPage(browser, a, page("one"));
    await openPage(browser, b, page("two"));
    browser.sendBrowser.mockClear();
    const recreation: Promise<unknown>[] = [];
    a.onDetached(() => {
      const pending = a.sendBrowser!("Target.createTarget", { url: "about:blank" });
      void pending.catch(() => {});
      recreation.push(pending);
    });
    await a.close();
    await expect(recreation[0]).rejects.toThrow("closed");
    expect(browser.sendBrowser).toHaveBeenCalledExactlyOnceWith("Target.closeTarget", {
      targetId: "one",
    });
    expect(browser.close).not.toHaveBeenCalled();
    expect(browser.kill).not.toHaveBeenCalled();
    expect(b.isAlive?.()).toBe(true);
    expect(b.targets()).toEqual([page("two")]);
    expect(a.isAlive?.()).toBe(false);
    pool.dispose();
  });

  it("closes a target created after its facade was disposed, without claiming it", async () => {
    const browser = new FakeBrowser(),
      pool = createClientBrowserPool(browser),
      a = pool.scope("a");
    let complete!: (value: unknown) => void;
    browser.create = () =>
      new Promise((resolve) => {
        complete = resolve;
      });
    const creating = a.sendBrowser!("Target.createTarget", { url: "about:blank" });
    a.dispose();
    browser.attach(page("late"));
    complete({ targetId: "late" });
    await expect(creating).rejects.toThrow("closed while creating");
    expect(browser.sendBrowser).toHaveBeenCalledWith("Target.closeTarget", { targetId: "late" });
    expect(pool.ownerOf("late")).toBeUndefined();
    expect(pool.scope("a").targets()).toEqual([]);
    pool.dispose();
  });

  it("closes an acknowledged target whose flat session never arrived when disposed", async () => {
    const browser = new FakeBrowser(),
      pool = createClientBrowserPool(browser),
      a = pool.scope("a");
    const creating = a.sendBrowser!("Target.createTarget", { url: "about:blank" });
    // Observe the rejection immediately because dispose synchronously rejects the attach wait.
    void creating.catch(() => {});
    await vi.waitFor(() => expect(pool.ownerOf("created")).toBe("a"));
    a.dispose();
    await expect(creating).rejects.toThrow("closed while creating");
    expect(browser.sendBrowser).toHaveBeenCalledWith("Target.closeTarget", { targetId: "created" });
    expect(pool.ownerOf("created")).toBeUndefined();
    pool.dispose();
  });

  it("waits for an in-flight create acknowledgement before allowing the SID to close", async () => {
    const browser = new FakeBrowser(),
      pool = createClientBrowserPool(browser),
      a = pool.scope("a");
    let complete!: (value: unknown) => void;
    browser.create = () =>
      new Promise((resolve) => {
        complete = resolve;
      });
    const creating = a.sendBrowser!("Target.createTarget", { url: "about:blank" });
    void creating.catch(() => {});
    let closed = false;
    const closing = a.close().then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(closed).toBe(false);
    complete({ targetId: "late" });
    await expect(creating).rejects.toThrow("closed while creating");
    await closing;
    expect(browser.sendBrowser).toHaveBeenCalledWith("Target.closeTarget", { targetId: "late" });
    expect(closed).toBe(true);
    const replacement = pool.scope("a"),
      attached = vi.fn();
    replacement.onAttached(attached);
    // Even an attach already queued behind the close response cannot become the new owner's tab.
    browser.attach(page("late"));
    expect(attached).not.toHaveBeenCalled();
    expect(replacement.targets()).toEqual([]);
    expect(pool.ownerOf("late")).toBeUndefined();
    pool.dispose();
  });

  it("hides a disposed facade's late page while cleanup is pending and its SID is reused", async () => {
    const browser = new FakeBrowser(),
      pool = createClientBrowserPool(browser),
      a = pool.scope("a");
    let complete!: (value: unknown) => void, finishClose!: () => void;
    const closeGate = new Promise<void>((resolve) => {
      finishClose = resolve;
    });
    browser.create = () =>
      new Promise((resolve) => {
        complete = resolve;
      });
    browser.sendBrowser.mockImplementation(async (method, params = {}) => {
      if (method === "Target.createTarget") return browser.create(params);
      if (method === "Target.closeTarget") {
        await closeGate;
        const target = browser.refs.get(params.targetId as string);
        if (target) browser.detach(target);
      }
      return { success: true };
    });
    const creating = a.sendBrowser!("Target.createTarget", { url: "about:blank" });
    void creating.catch(() => {});
    a.dispose();
    const replacement = pool.scope("a"),
      attached = vi.fn(),
      metadata = vi.fn(),
      event = vi.fn();
    replacement.onAttached(attached);
    replacement.onTargetInfoChanged(metadata);
    replacement.onSessionEvent("Runtime.bindingCalled", event);
    complete({ targetId: "late" });
    await vi.waitFor(() =>
      expect(browser.sendBrowser).toHaveBeenCalledWith("Target.closeTarget", { targetId: "late" }),
    );
    browser.attach(page("late"));
    browser.info({
      targetId: "late",
      type: "page",
      url: "https://private.fixture.test",
      title: "Old owner",
    });
    browser.sessionEvent("cdp-late", { payload: "private" });
    expect(attached).not.toHaveBeenCalled();
    expect(metadata).not.toHaveBeenCalled();
    expect(event).not.toHaveBeenCalled();
    expect(replacement.targets()).toEqual([]);
    expect(pool.ownerOf("late")).toBeUndefined();
    finishClose();
    await expect(creating).rejects.toThrow("closed while creating");
    pool.dispose();
  });
  it("opens every window in the shared profile, so its website storage outlasts the session", async () => {
    const browser = new FakeBrowser();
    const original = browser.sendBrowser.getMockImplementation()!;
    let pageNumber = 0;
    browser.sendBrowser.mockImplementation(async (method, params = {}) => {
      if (method !== "Target.createTarget") return original(method, params);
      const targetId = `shared-page-${++pageNumber}`;
      browser.attach({ targetId, sessionId: `session-${pageNumber}`, type: "page" });
      return { targetId };
    });
    const pool = createClientBrowserPool(browser as never);
    const a = pool.scope("client-a");
    await a.sendBrowser!("Target.createTarget", { url: "about:blank" });
    await pool.scope("client-b").sendBrowser!("Target.createTarget", { url: "about:blank" });
    await a.close();
    const methods = browser.sendBrowser.mock.calls.map(([method]) => method);
    expect(methods).not.toContain("Target.createBrowserContext");
    expect(methods).not.toContain("Target.disposeBrowserContext");
    expect(
      browser.sendBrowser.mock.calls.filter(([method]) => method === "Target.createTarget"),
    ).toSatisfy((calls: [string, Record<string, unknown>][]) =>
      calls.every(([, params]) => params.browserContextId === undefined),
    );
    pool.dispose();
  });
});

describe("temporary contexts", () => {
  /** Chromium's side: contexts it made, pages created in them, and disposal closing them. */
  const contextBrowser = () => {
    const browser = new FakeBrowser();
    const original = browser.sendBrowser.getMockImplementation()!;
    let contexts = 0,
      pages = 0;
    const live = new Set<string>();
    browser.sendBrowser.mockImplementation(async (method, params = {}) => {
      if (method === "Target.createBrowserContext") {
        const browserContextId = `ctx-${++contexts}`;
        live.add(browserContextId);
        return { browserContextId };
      }
      if (method === "Target.disposeBrowserContext") {
        live.delete(params.browserContextId as string);
        for (const ref of [...browser.refs.values()])
          if (ref.browserContextId === params.browserContextId) browser.detach(ref);
        return {};
      }
      if (method === "Target.createTarget") {
        const contextId = params.browserContextId as string | undefined;
        if (contextId !== undefined && !live.has(contextId))
          throw new Error("Failed to find browser context");
        const targetId = `page-${++pages}`;
        browser.attach({
          targetId,
          sessionId: `session-${pages}`,
          type: "page",
          ...(contextId === undefined ? {} : { browserContextId: contextId }),
        });
        return { targetId };
      }
      return original(method, params);
    });
    const calls = (name: string) =>
      browser.sendBrowser.mock.calls
        .filter(([method]) => method === name)
        .map(([, params]) => params ?? {});
    return { browser, live, calls };
  };

  it("opens a page in the session's own empty context, with downloads denied there", async () => {
    const { browser, live, calls } = contextBrowser();
    const pool = createClientBrowserPool(browser as never);
    const a = pool.scope("a");
    const context = await a.temporaryContext();
    expect(calls("Target.createBrowserContext")).toEqual([{ disposeOnDetach: true }]);
    expect(calls("Browser.setDownloadBehavior")).toEqual([
      { behavior: "deny", browserContextId: context, eventsEnabled: true },
    ]);
    // Asking again reuses it: one context per session, however many temporary tabs.
    await expect(a.temporaryContext()).resolves.toBe(context);
    const { targetId } = (await a.sendBrowser!("Target.createTarget", {
      url: "https://claude.ai/magic-link#token",
      browserContextId: context,
    })) as { targetId: string };
    const normal = (await a.sendBrowser!("Target.createTarget", { url: "about:blank" })) as {
      targetId: string;
    };
    expect(calls("Target.createTarget").map((params) => params.browserContextId)).toEqual([
      context,
      undefined,
    ]);
    expect(a.ownsTarget(targetId)).toBe(true);
    expect(a.isTemporary(targetId)).toBe(true);
    expect(a.isTemporary(normal.targetId)).toBe(false);
    expect(pool.isTemporary(targetId)).toBe(true);
    expect(pool.isTemporaryContext(context)).toBe(true);
    expect(pool.isTemporaryContext(undefined)).toBe(false);
    expect(live.has(context)).toBe(true);
    pool.dispose();
  });

  it("refuses any context but the session's own live temporary one", async () => {
    const { browser, calls } = contextBrowser();
    const pool = createClientBrowserPool(browser as never);
    const a = pool.scope("a"),
      b = pool.scope("b");
    const theirs = await b.temporaryContext();
    for (const browserContextId of [theirs, "ctx-made-elsewhere", 7, null])
      await expect(
        a.sendBrowser!("Target.createTarget", { url: "about:blank", browserContextId }),
      ).rejects.toThrow("shared browser profile");
    // Nor can a scope create or dispose contexts itself.
    await expect(a.sendBrowser!("Target.createBrowserContext", {})).rejects.toThrow(
      "not available",
    );
    await expect(
      a.sendBrowser!("Target.disposeBrowserContext", { browserContextId: theirs }),
    ).rejects.toThrow("not available");
    expect(calls("Target.createTarget")).toEqual([]);
    pool.dispose();
  });

  it("disposes the context with its last page, and the next temporary tab starts empty", async () => {
    const { browser, live, calls } = contextBrowser();
    const pool = createClientBrowserPool(browser as never);
    const a = pool.scope("a");
    const context = await a.temporaryContext();
    const open = async () =>
      (
        (await a.sendBrowser!("Target.createTarget", {
          url: "https://example.test/",
          browserContextId: await a.temporaryContext(),
        })) as { targetId: string }
      ).targetId;
    const first = await open(),
      second = await open();
    // A popup the temporary page opens lives in the same context and keeps it alive.
    browser.attach({
      targetId: "popup",
      sessionId: "session-popup",
      type: "page",
      openerTabId: first,
      browserContextId: context,
    });
    await Promise.resolve();
    expect(a.isTemporary("popup")).toBe(true);
    await a.sendBrowser!("Target.closeTarget", { targetId: first });
    await a.sendBrowser!("Target.closeTarget", { targetId: "popup" });
    expect(calls("Target.disposeBrowserContext")).toEqual([]);
    await a.sendBrowser!("Target.closeTarget", { targetId: second });
    await vi.waitFor(() => expect(live.has(context)).toBe(false));
    expect(calls("Target.disposeBrowserContext")).toEqual([{ browserContextId: context }]);
    expect(pool.isTemporaryContext(context)).toBe(false);
    const next = await a.temporaryContext();
    expect(next).not.toBe(context);
    pool.dispose();
  });

  it("disposes the session's context when the session closes", async () => {
    const { browser, live } = contextBrowser();
    const pool = createClientBrowserPool(browser as never);
    const a = pool.scope("a"),
      b = pool.scope("b");
    const mine = await a.temporaryContext(),
      theirs = await b.temporaryContext();
    await a.sendBrowser!("Target.createTarget", { url: "about:blank", browserContextId: mine });
    await b.sendBrowser!("Target.createTarget", { url: "about:blank", browserContextId: theirs });
    // An unused context goes too.
    const c = pool.scope("c");
    const unused = await c.temporaryContext();
    await a.close();
    await c.close();
    expect(live.has(mine)).toBe(false);
    expect(live.has(unused)).toBe(false);
    expect(live.has(theirs)).toBe(true);
    pool.dispose();
  });

  it("gives a context up when downloads cannot be turned off in it", async () => {
    const { browser, live, calls } = contextBrowser();
    const inner = browser.sendBrowser.getMockImplementation()!;
    browser.sendBrowser.mockImplementation(async (method, params = {}) => {
      if (method === "Browser.setDownloadBehavior") throw new Error("not supported");
      return inner(method, params);
    });
    const pool = createClientBrowserPool(browser as never);
    const a = pool.scope("a");
    await expect(a.temporaryContext()).rejects.toThrow("not supported");
    expect(live.size).toBe(0);
    expect(calls("Target.disposeBrowserContext")).toEqual([{ browserContextId: "ctx-1" }]);
    // The next try starts over rather than reusing the failed one.
    await expect(a.temporaryContext()).rejects.toThrow("not supported");
    expect(calls("Target.createBrowserContext")).toHaveLength(2);
    pool.dispose();
  });

  it("never hands a temporary page to another session", async () => {
    const { browser } = contextBrowser();
    const pool = createClientBrowserPool(browser as never);
    const a = pool.scope("a"),
      b = pool.scope("b");
    const context = await a.temporaryContext();
    const { targetId: mine } = (await a.sendBrowser!("Target.createTarget", {
      url: "about:blank",
      browserContextId: context,
    })) as { targetId: string };
    const { targetId: theirs } = (await b.sendBrowser!("Target.createTarget", {
      url: "about:blank",
    })) as { targetId: string };
    const inContext = (targetId: string, openerTabId?: string): TargetRef => ({
      targetId,
      sessionId: `session-${targetId}`,
      type: "page",
      browserContextId: context,
      ...(openerTabId === undefined ? {} : { openerTabId }),
    });
    // A link pressed there with the middle button, which names no opener; a popup of that page;
    // and a popup of the session's own temporary page.
    b.used(theirs);
    browser.attach(inContext("stray"));
    browser.attach(inContext("stray-popup", "stray"));
    browser.attach(inContext("popup", mine));
    browser.info({
      targetId: "stray",
      type: "page",
      url: "about:blank",
      title: "",
      browserContextId: context,
    });
    await vi.waitFor(() => expect(pool.ownerOf("stray-popup")).toBe("a"));
    expect(pool.ownerOf("popup")).toBe("a");
    expect(pool.isTemporary("stray")).toBe(true);
    expect(b.targets().map((target) => target.targetId)).toEqual([theirs]);
    for (const id of [mine, "stray", "stray-popup", "popup"]) {
      expect(b.ownsTarget(id)).toBe(false);
      expect(b.isTemporary(id)).toBe(false);
      await expect(b.sendBrowser!("Target.activateTarget", { targetId: id })).rejects.toThrow(
        "does not belong",
      );
    }
    expect(a.targets().map(({ targetId, behind }) => [targetId, behind])).toEqual([
      [mine, undefined],
      ["stray", true],
      ["stray-popup", undefined],
      ["popup", undefined],
    ]);
    pool.dispose();
  });

  it("reads the login cookie of the profile's own context only", async () => {
    vi.useFakeTimers();
    try {
      const { browser } = contextBrowser();
      const pool = createClientBrowserPool(browser as never, { onLoginState: () => {} });
      await pool.scope("a").temporaryContext();
      await vi.advanceTimersByTimeAsync(5_000);
      const reads = browser.sendBrowser.mock.calls.filter(
        ([method]) => method === "Storage.getCookies",
      );
      expect(reads.length).toBeGreaterThan(0);
      for (const [, params] of reads) expect(params?.browserContextId).toBeUndefined();
      pool.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("noticing a sign-in", () => {
  const login = (value?: string) => ({
    cookies: value ? [{ name: "sessionKey", domain: ".claude.ai", value }] : [],
  });

  it("reports a new login once, and neither the first reading nor a sign-out", async () => {
    vi.useFakeTimers();
    try {
      const browser = new FakeBrowser();
      let current = login("first");
      browser.sendBrowser.mockImplementation(async (method) =>
        method === "Storage.getCookies" ? current : {},
      );
      const onSignedIn = vi.fn();
      const pool = createClientBrowserPool(browser as never, { onSignedIn });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(onSignedIn).not.toHaveBeenCalled();
      current = login();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(onSignedIn).not.toHaveBeenCalled();
      current = login("second");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onSignedIn).toHaveBeenCalledTimes(1);
      pool.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("leaving Claude's sign-in pages", () => {
  it("returns to the requested page, never to another site or sign-in page", () => {
    const login = "https://claude.ai/login?from=logout&reauth=1&returnTo=";
    expect(afterSignInUrl(login + "%2Fcode")).toBe("https://claude.ai/code");
    expect(afterSignInUrl(login + "%2Flogin%3Fa%3D1")).toBe("https://claude.ai/");
    expect(afterSignInUrl(login + "%2F%2Fevil.example")).toBe("https://claude.ai/");
    expect(afterSignInUrl(login + "https%3A%2F%2Fevil.example")).toBe("https://claude.ai/");
    expect(afterSignInUrl("https://claude.ai/logout?involuntary=1")).toBe("https://claude.ai/");
    expect(afterSignInUrl("https://claude.ai/chat/abc")).toBeNull();
    expect(afterSignInUrl("https://accounts.google.com/login")).toBeNull();
    expect(afterSignInUrl(undefined)).toBeNull();
  });

  it("leaves pages that finish a sign-in themselves where they are", () => {
    // The email link page signs in, then continues to its own destination.
    expect(
      afterSignInUrl("https://claude.ai/magic-link#0123abcd:dXNlckBleGFtcGxlLmNvbQ=="),
    ).toBeNull();
    // Claude Code's authorization page is where the user is going, not a sign-in screen.
    expect(
      afterSignInUrl(
        "https://claude.ai/oauth/authorize?code=true&client_id=c&response_type=code&state=s",
      ),
    ).toBeNull();
    expect(afterSignInUrl("https://claude.ai/login/google-auth?code=x&state=y")).toBeNull();
    expect(afterSignInUrl("https://claude.ai/auth/callback?code=x")).toBeNull();
    // The sign-in screen that sent the email link goes on to the authorization it was asked for.
    expect(
      afterSignInUrl(
        "https://claude.ai/login?returnTo=%2Foauth%2Fauthorize%3Fcode%3Dtrue%26client_id%3Dc",
      ),
    ).toBe("https://claude.ai/oauth/authorize?code=true&client_id=c");
  });
});
