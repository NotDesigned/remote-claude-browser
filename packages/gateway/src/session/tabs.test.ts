import {
  EventType,
  IncrementalSource,
  type AgentMsg,
  type Down,
  type TabGroup,
  type TabMeta,
  type eventWithTime,
} from "@mirror/protocol";
import { openAssetToken } from "../assets/token";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { BrowserHandle, BrowserTargetInfo } from "../browser/launch";
import type { Protocol } from "puppeteer-core";
import type { AgentLink, CdpSend, TargetRef } from "../types";
import { ViewportInputGate } from "../hub/viewport";
import { createTabLifecycle } from "./tabs";

class MessageQueue implements AsyncIterable<AgentMsg>, AsyncIterator<AgentMsg> {
  private readonly queued: AgentMsg[] = [];
  private readonly waiting: ((result: IteratorResult<AgentMsg>) => void)[] = [];

  push(message: AgentMsg): void {
    const waiter = this.waiting.shift();
    if (waiter === undefined) this.queued.push(message);
    else waiter({ done: false, value: message });
  }

  next(): Promise<IteratorResult<AgentMsg>> {
    const message = this.queued.shift();
    if (message !== undefined) return Promise.resolve({ done: false, value: message });
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  [Symbol.asyncIterator](): AsyncIterator<AgentMsg> {
    return this;
  }
}

class MockBrowser {
  readonly browserCalls: { method: string; params?: Record<string, unknown> }[] = [];
  readonly sessionCalls: {
    sessionId: string;
    method: string;
    params?: Record<string, unknown>;
  }[] = [];
  private readonly attached = new Set<(target: TargetRef) => void>();
  private readonly detached = new Set<(target: TargetRef) => void>();
  private readonly infoChanged = new Set<(info: BrowserTargetInfo) => void>();
  private readonly bindings = new Set<
    (session: string, event: Protocol.Runtime.BindingCalledEvent) => void
  >();
  readonly onSessionEvent: BrowserHandle["onSessionEvent"] = (method, callback) => {
    if (method !== "Runtime.bindingCalled") return () => {};
    const handler = callback as (
      session: string,
      event: Protocol.Runtime.BindingCalledEvent,
    ) => void;
    this.bindings.add(handler);
    return () => this.bindings.delete(handler);
  };
  /** The name under which this page tells its title and icon. */
  titleBinding(session: string) {
    return this.sessionCalls.find(
      ({ sessionId, method }) => sessionId === session && method === "Runtime.addBinding",
    )?.params?.name as string | undefined;
  }
  binding(session: string, name: string, payload: string) {
    for (const callback of this.bindings)
      callback(session, { name, payload, executionContextId: 42 });
  }
  autoAttachCreatedTarget = false;
  nextCreatedTarget = "created-tab";
  evaluate?: () => Promise<unknown>;
  frameTreeAvailable = false;

  readonly send: CdpSend = async (sessionId, method, params) => {
    this.sessionCalls.push({ sessionId, method, ...(params === undefined ? {} : { params }) });
    if (method === "Page.getFrameTree" && this.frameTreeAvailable)
      return { frameTree: { frame: { id: "main" } } };
    if (method === "Page.createIsolatedWorld") return { executionContextId: 42 };
    if (method === "Runtime.evaluate") {
      if (this.evaluate !== undefined) return this.evaluate();
      return {};
    }
    return {};
  };

  readonly sendBrowser = async (
    method: string,
    params?: Record<string, unknown>,
  ): Promise<unknown> => {
    this.browserCalls.push({ method, ...(params === undefined ? {} : { params }) });
    if (method === "Target.createTarget") {
      if (this.autoAttachCreatedTarget) {
        this.attach({
          targetId: this.nextCreatedTarget,
          sessionId: `cdp-${this.nextCreatedTarget}`,
          type: "page",
        });
      }
      return { targetId: this.nextCreatedTarget };
    }
    if (method === "Target.closeTarget") return { success: true };
    return {};
  };

  onAttached(callback: (target: TargetRef) => void): void {
    this.attached.add(callback);
  }

  onDetached(callback: (target: TargetRef) => void): void {
    this.detached.add(callback);
  }

  onTargetInfoChanged(callback: (info: BrowserTargetInfo) => void): void {
    this.infoChanged.add(callback);
  }

  attach(target: TargetRef): void {
    for (const callback of this.attached) callback(target);
  }

  detach(target: TargetRef): void {
    for (const callback of this.detached) callback(target);
  }

  info(info: BrowserTargetInfo): void {
    for (const callback of this.infoChanged) callback(info);
  }
}

function hello(docId: number): AgentMsg {
  return { kind: "hello", docId, url: `https://doc-${docId}.test/`, isTop: true, ts: docId };
}

function event(type: EventType, data: eventWithTime["data"], timestamp: number): AgentMsg {
  return { kind: "rrweb", docId: 1, e: { type, data, timestamp } as eventWithTime };
}

describe("createTabLifecycle", () => {
  afterEach(() => vi.useRealTimers());

  it("uses observed page titles without waiting for the next navigation or a stale browser title", async () => {
    const browser = new MockBrowser();
    browser.frameTreeAvailable = true;
    const lifecycle = createTabLifecycle({
      browser,
      agentLink: { msgs: () => new MessageQueue(), sendCmd: async () => ({ reqId: 1, ok: true }) },
      sessionId: "session",
      assetTokenKey: Buffer.alloc(32, 1),
      publish: () => {},
    });
    try {
      browser.attach({ targetId: "tab", sessionId: "cdp-tab", type: "page" });
      const info = {
        targetId: "tab",
        type: "page",
        url: "https://page.test/chat/new",
        title: "Previous conversation",
      };
      browser.info(info);
      await vi.waitFor(() =>
        expect(browser.sessionCalls.some((call) => call.method === "Runtime.addBinding")).toBe(
          true,
        ),
      );
      const binding = browser.sessionCalls.find((call) => call.method === "Runtime.addBinding")!
        .params!.name as string;
      browser.binding(
        "cdp-tab",
        binding,
        JSON.stringify({ url: info.url, title: "Current conversation" }),
      );
      expect((await lifecycle.tabsMessage()).tabs[0]!.title).toBe("Current conversation");
      browser.info(info);
      expect((await lifecycle.tabsMessage()).tabs[0]!.title).toBe("Current conversation");
      browser.binding(
        "another-session",
        binding,
        JSON.stringify({ url: info.url, title: "Other client" }),
      );
      expect((await lifecycle.tabsMessage()).tabs[0]!.title).toBe("Current conversation");
      browser.info({ ...info, url: "https://page.test/new", title: "New page" });
      expect((await lifecycle.tabsMessage()).tabs[0]!.title).toBe("New page");
    } finally {
      lifecycle.dispose();
    }
  });

  describe("the icon of a tab", () => {
    const key = Buffer.alloc(32, 13);
    const url = "https://page.test/conversation";
    function setup() {
      const browser = new MockBrowser();
      const published: Down[] = [];
      const lifecycle = createTabLifecycle({
        browser,
        agentLink: {
          msgs: () => new MessageQueue(),
          sendCmd: async () => ({ reqId: 1, ok: true }),
        },
        sessionId: "session",
        assetTokenKey: key,
        publish: (message) => published.push(message),
        debounceMs: 0,
      });
      const open = (tab: string) => {
        browser.attach({ targetId: tab, sessionId: `cdp-${tab}`, type: "page" });
        browser.info({ targetId: tab, type: "page", url, title: "Current page" });
      };
      const icon = async (tab: string) => {
        const { favicon } = (await lifecycle.tabsMessage()).tabs.find(({ id }) => id === tab)!;
        return favicon && openAssetToken(favicon.split("/").at(-1)!, key);
      };
      const reads = () => browser.sessionCalls.filter((call) => call.method === "Runtime.evaluate");
      return { browser, lifecycle, published, open, icon, reads };
    }

    it("is what the page says, each time it says another", async () => {
      const { browser, lifecycle, open, icon } = setup();
      browser.frameTreeAvailable = true;
      open("tab");
      await vi.waitFor(() => expect(browser.titleBinding("cdp-tab")).toBeDefined());
      const say = (icon: string) =>
        browser.binding(
          "cdp-tab",
          browser.titleBinding("cdp-tab")!,
          JSON.stringify({ url, title: "Current page", icon }),
        );
      const at = (address: string) => ({ url: address, sessionId: "session", tabId: "tab" });
      say("https://icons.test/idle.png");
      expect(await icon("tab")).toEqual(at("https://icons.test/idle.png"));
      say("https://icons.test/busy.png");
      expect(await icon("tab")).toEqual(at("https://icons.test/busy.png"));
      // Names none: where a browser looks then. One written into the page is not fetched.
      say("");
      expect(await icon("tab")).toEqual(at("https://page.test/favicon.ico"));
      say("data:");
      expect(await icon("tab")).toBeUndefined();
      lifecycle.dispose();
    });

    it("is the site's own for a page that does not answer, and nobody waits for it", async () => {
      const { browser, lifecycle, open, icon, reads } = setup();
      browser.evaluate = () => new Promise(() => undefined);
      open("tab");
      const expected = {
        url: "https://page.test/favicon.ico",
        sessionId: "session",
        tabId: "tab",
      };
      expect(await icon("tab")).toEqual(expected);
      expect(await icon("tab")).toEqual(expected);
      expect((await lifecycle.tabsMessage()).tabs[0]).toMatchObject({
        id: "tab",
        url,
        title: "Current page",
        active: true,
      });
      expect(reads().length).toBeLessThanOrEqual(1);
      lifecycle.dispose();
    });

    it("costs the other pages nothing while one page's title keeps moving", async () => {
      const { browser, lifecycle, published, open, reads } = setup();
      browser.frameTreeAvailable = true;
      for (const tab of ["one", "two", "three"]) open(tab);
      await vi.waitFor(() => expect(reads().length).toBeGreaterThanOrEqual(3));
      const lists = () => published.filter((message) => message.t === "tabs");
      const title = () => lists().at(-1)!.tabs[0]!.title;
      const before = reads().length;
      for (let step = 1; step <= 5; step++) {
        const payload = JSON.stringify({ url, title: `${step} of 5` });
        browser.binding("cdp-one", browser.titleBinding("cdp-one")!, payload);
        await vi.waitFor(() => expect(title()).toBe(`${step} of 5`));
      }
      expect(reads().length).toBe(before);
      lifecycle.dispose();
    });
  });

  it("keeps pixel viewport acknowledgements working without publishing DOM updates or background snapshots", async () => {
    const browser = new MockBrowser();
    const streams = new Map<string, MessageQueue>();
    const gate = new ViewportInputGate();
    const published: Down[] = [];
    const lifecycle = createTabLifecycle({
      browser,
      agentLink: {
        msgs(tabId) {
          const stream = new MessageQueue();
          streams.set(tabId, stream);
          return stream;
        },
        sendCmd: async () => ({ reqId: 1, ok: true }),
      },
      sessionId: "session",
      assetTokenKey: Buffer.alloc(32, 12),
      publish(message) {
        published.push(message);
        if (message.t === "snapshot") gate.noteSnapshot(message);
      },
    });
    const pushSnapshot = (stream: MessageQueue, timestamp: number) => {
      stream.push(
        event(EventType.Meta, { href: "https://login.test/", width: 1024, height: 768 }, timestamp),
      );
      stream.push(
        event(
          EventType.FullSnapshot,
          { node: { type: 0, id: 1, childNodes: [] }, initialOffset: { top: 0, left: 0 } },
          timestamp + 1,
        ),
      );
    };

    try {
      browser.attach({ targetId: "active", sessionId: "cdp-active", type: "page" });
      browser.attach({ targetId: "background", sessionId: "cdp-background", type: "page" });
      const activeHub = lifecycle.hubFor("active")!;
      const backgroundHub = lifecycle.hubFor("background")!;
      activeHub.mode = "px";
      backgroundHub.mode = "px";
      const activeStream = streams.get("active")!;
      const backgroundStream = streams.get("background")!;
      activeStream.push(hello(1));
      backgroundStream.push(hello(1));
      pushSnapshot(activeStream, 1);
      pushSnapshot(backgroundStream, 1);
      await vi.waitFor(() => {
        expect(activeHub.seq).toBe(1);
        expect(backgroundHub.seq).toBe(1);
      });
      expect(published.filter((message) => "tab" in message)).toEqual([]);

      gate.beginViewportChange("active");
      expect(gate.allowsInput("driver", "active")).toBe(false);
      activeHub.requestSnapshot("viewport");
      backgroundHub.requestSnapshot("viewport");
      pushSnapshot(activeStream, 3);
      pushSnapshot(backgroundStream, 3);
      activeStream.push(
        event(
          EventType.IncrementalSnapshot,
          { source: IncrementalSource.Scroll, id: 0, x: 0, y: 20 },
          5,
        ),
      );
      await vi.waitFor(() => {
        expect(activeHub.seq).toBe(3);
        expect(backgroundHub.seq).toBe(2);
      });
      const snapshots = published.filter((message) => message.t === "snapshot");
      expect(snapshots).toHaveLength(1);
      const viewportSnapshot = snapshots[0]!;
      expect(viewportSnapshot).toMatchObject({ tab: "active", reason: "viewport" });
      expect(gate.acknowledge("driver", "active", viewportSnapshot.epoch)).toBe(true);
      expect(gate.allowsInput("driver", "active")).toBe(true);
      expect(published.some((message) => message.t === "delta")).toBe(false);
      expect(published.some((message) => "tab" in message && message.tab === "background")).toBe(
        false,
      );

      activeHub.requestSnapshot("resync");
      pushSnapshot(activeStream, 6);
      await vi.waitFor(() => expect(activeHub.seq).toBe(4));
      expect(published.filter((message) => message.t === "snapshot")).toHaveLength(1);
      expect(activeHub.mode).toBe("px");
    } finally {
      lifecycle.dispose();
    }
  });

  describe("a page's new window", () => {
    const setup = () => {
      const browser = new MockBrowser();
      const agentLink: AgentLink = {
        msgs: () => new MessageQueue(),
        sendCmd: vi.fn(async () => ({ reqId: 1, ok: true })),
      };
      const published: Down[] = [];
      const lifecycle = createTabLifecycle({
        browser,
        agentLink,
        sessionId: "session/a",
        assetTokenKey: Buffer.alloc(32, 7),
        publish: (message) => published.push(message),
      });
      const active = () =>
        lifecycle.tabsMessage().then((message) => message.tabs.find((tab) => tab.active)?.id);
      return { browser, active, lifecycle, published };
    };

    it("stays behind when Claude opens it to work in, and Claude's panel is beside its page", async () => {
      const { browser, active, lifecycle } = setup();
      const attach = (targetId: string, more: Partial<TargetRef> = {}) => {
        browser.attach({ targetId, sessionId: `cdp-${targetId}`, type: "page", ...more });
        browser.info({ targetId, type: "page", url: "https://shop.example/", title: "" });
      };
      attach("shop");
      attach("panel-shop", { openerTabId: "shop", panel: true, behind: true });
      attach("work", { openerTabId: "panel-shop", behind: true });
      attach("news");
      attach("panel-work", { openerTabId: "work", panel: true, behind: true });
      await lifecycle.settled();
      const { tabs } = await lifecycle.tabsMessage();
      expect(tabs.map(({ id, active, panel }) => [id, active, panel])).toEqual([
        ["shop", true, undefined],
        ["panel-shop", false, true],
        ["work", false, undefined],
        ["panel-work", false, true],
        ["news", false, undefined],
      ]);
      await lifecycle.handle({ t: "nav", tab: "panel-shop", action: "activate" });
      expect(await active()).toBe("panel-shop");
      // Neither its page nor what it works in goes to sleep while it is open.
      expect(lifecycle.restCandidates(0)).toEqual(["news"]);
    });

    it("comes to the front, and a page opened without an opener stays behind", async () => {
      const { browser, active } = setup();
      browser.attach({ targetId: "opener", sessionId: "cdp-opener", type: "page" });
      browser.attach({ targetId: "behind", sessionId: "cdp-behind", type: "page" });
      expect(await active()).toBe("opener");

      browser.attach({
        targetId: "window",
        sessionId: "cdp-window",
        type: "page",
        openerTabId: "opener",
      });

      await vi.waitFor(async () => expect(await active()).toBe("window"));
    });

    it("tells viewers it is active before sending what it shows, which they would otherwise drop", async () => {
      const browser = new MockBrowser();
      const published: Down[] = [];
      createTabLifecycle({
        browser,
        agentLink: {
          msgs: () => new MessageQueue(),
          sendCmd: vi.fn(async () => ({ reqId: 1, ok: true })),
        },
        sessionId: "session/a",
        assetTokenKey: Buffer.alloc(32, 7),
        publish: (message) => published.push(message),
      });
      browser.attach({ targetId: "opener", sessionId: "cdp-opener", type: "page" });

      browser.attach({
        targetId: "window",
        sessionId: "cdp-window",
        type: "page",
        openerTabId: "opener",
      });

      await vi.waitFor(() =>
        expect(
          published.some((message) => message.t === "resync" && message.tab === "window"),
        ).toBe(true),
      );
      const announced = published.findIndex(
        (message) =>
          message.t === "tabs" && message.tabs.some((tab) => tab.id === "window" && tab.active),
      );
      const caughtUp = published.findIndex(
        (message) => message.t === "resync" && message.tab === "window",
      );
      expect(announced).toBeGreaterThanOrEqual(0);
      expect(announced).toBeLessThan(caughtUp);
    });

    it("returns to its opener when it closes itself, as one that starts a download does", async () => {
      const { browser, active } = setup();
      const window: TargetRef = {
        targetId: "window",
        sessionId: "cdp-window",
        type: "page",
        openerTabId: "opener",
      };
      browser.attach({ targetId: "opener", sessionId: "cdp-opener", type: "page" });
      browser.attach({ targetId: "other", sessionId: "cdp-other", type: "page" });
      browser.attach(window);
      await vi.waitFor(async () => expect(await active()).toBe("window"));

      browser.detach(window);

      await vi.waitFor(async () => expect(await active()).toBe("opener"));
    });

    it("returns to the first opener when several that opened each other close at once", async () => {
      const { browser, active } = setup();
      const chain = ["opener", "one", "two"].map((targetId, index, all): TargetRef => ({
        targetId,
        sessionId: `cdp-${targetId}`,
        type: "page",
        ...(index > 0 ? { openerTabId: all[index - 1]! } : {}),
      }));
      browser.attach({ targetId: "other", sessionId: "cdp-other", type: "page" });
      for (const target of chain) browser.attach(target);
      await vi.waitFor(async () => expect(await active()).toBe("two"));
      browser.detach(chain[2]!);
      browser.detach(chain[1]!);
      await vi.waitFor(async () => expect(await active()).toBe("opener"));
    });

    it("sends nothing of a page that is back in its picture, which shows it", async () => {
      const { browser, active, lifecycle, published } = setup();
      for (const targetId of ["first", "second"])
        browser.attach({ targetId, sessionId: `cdp-${targetId}`, type: "page" });
      const show = async (tab: string) => {
        await lifecycle.handle({ t: "nav", tab, action: "activate" });
        expect(await active()).toBe(tab);
        return published.splice(0).filter((down) => down.t === "resync");
      };
      expect(await show("second")).toHaveLength(1);
      lifecycle.hubFor("first")!.mode = "px";
      expect(await show("first")).toEqual([]);
    });
  });

  it("creates per-page hubs, debounces proxied tab metadata, buffers background tabs, and activates a neighbor on close", async () => {
    vi.useFakeTimers();
    const browser = new MockBrowser();
    const streams = new Map<string, MessageQueue>();
    const agentLink: AgentLink = {
      msgs(tabId) {
        const stream = streams.get(tabId) ?? new MessageQueue();
        streams.set(tabId, stream);
        return stream;
      },
      sendCmd: vi.fn(async (_tabId, _cmd) => ({ reqId: 1, ok: true })),
    };
    const published: Down[] = [];
    const key = Buffer.alloc(32, 7);
    const lifecycle = createTabLifecycle({
      browser,
      agentLink,
      sessionId: "session/a",
      assetTokenKey: key,
      debounceMs: 25,
      publish: (message) => published.push(message),
    });
    const first: TargetRef = { targetId: "tab-1", sessionId: "cdp-1", type: "page" };
    const popup: TargetRef = {
      targetId: "tab-2",
      sessionId: "cdp-2",
      type: "page",
    };

    browser.attach(first);
    browser.attach(popup);
    expect(lifecycle.size).toBe(2);
    expect(lifecycle.hubFor("tab-1")).toBeDefined();
    expect(lifecycle.hubFor("tab-2")).toBeDefined();
    expect(lifecycle.activeTabId).toBe("tab-1");

    const background = streams.get("tab-2")!;
    background.push(hello(1));
    background.push(
      event(EventType.Meta, { href: "https://popup.test", width: 900, height: 600 }, 1),
    );
    background.push(
      event(
        EventType.FullSnapshot,
        { node: { type: 0, id: 1, childNodes: [] }, initialOffset: { top: 0, left: 0 } },
        2,
      ),
    );
    background.push(
      event(
        EventType.IncrementalSnapshot,
        { source: IncrementalSource.Scroll, id: 0, x: 0, y: 10 },
        3,
      ),
    );
    await vi.waitFor(() => expect(lifecycle.hubFor("tab-2")?.seq).toBe(2));
    expect(published.some((message) => "tab" in message && message.tab === "tab-2")).toBe(false);

    browser.info({
      targetId: "tab-1",
      type: "page",
      url: "https://one.test/first",
      title: "old title",
    });
    browser.info({
      targetId: "tab-1",
      type: "page",
      url: "https://one.test/latest",
      title: "One latest",
    });
    browser.info({
      targetId: "tab-2",
      type: "page",
      url: "https://popup.test/",
      title: "Popup",
      openerTabId: "tab-1",
    });
    const broadcastsBeforeDebounce = published.filter((message) => message.t === "tabs").length;
    await vi.advanceTimersByTimeAsync(24);
    expect(published.filter((message) => message.t === "tabs")).toHaveLength(
      broadcastsBeforeDebounce,
    );
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() =>
      expect(published.filter((message) => message.t === "tabs")).toHaveLength(
        broadcastsBeforeDebounce + 1,
      ),
    );

    const tabsMessage = published.filter((message) => message.t === "tabs").at(-1);
    expect(tabsMessage?.t).toBe("tabs");
    if (tabsMessage?.t !== "tabs") throw new Error("tabs message missing");
    expect(tabsMessage.tabs.map(({ id, title, active }) => ({ id, title, active }))).toEqual([
      { id: "tab-1", title: "One latest", active: true },
      { id: "tab-2", title: "Popup", active: false },
    ]);
    const proxied = new URL(tabsMessage.tabs[1]!.favicon!, "https://gateway.test");
    expect(proxied.pathname).toMatch(/^\/s\/session%2Fa\/a\//);
    expect(openAssetToken(proxied.pathname.split("/").at(-1)!, key)).toEqual({
      url: "https://popup.test/favicon.ico",
      sessionId: "session/a",
      tabId: "tab-2",
    });

    await lifecycle.handle({ t: "nav", tab: "tab-1", action: "close" });
    expect(lifecycle.hubFor("tab-1")).toBeUndefined();
    expect(lifecycle.activeTabId).toBe("tab-2");
    expect(browser.browserCalls.slice(-2)).toEqual([
      { method: "Target.closeTarget", params: { targetId: "tab-1" } },
      { method: "Target.activateTarget", params: { targetId: "tab-2" } },
    ]);
    expect(published.some((message) => message.t === "snapshot" && message.tab === "tab-2")).toBe(
      true,
    );
    // Its buffered deltas travel inside that snapshot.
    expect(
      published.some(
        (message) => message.t === "snapshot" && message.tab === "tab-2" && message.data.length > 2,
      ),
    ).toBe(true);
    lifecycle.dispose();
  });

  it("maps new-tab and activate actions to browser-level Target commands", async () => {
    const browser = new MockBrowser();
    const lifecycle = createTabLifecycle({
      browser,
      agentLink: {
        msgs: () => new MessageQueue(),
        sendCmd: async () => ({ reqId: 1, ok: true }),
      },
      sessionId: "session",
      assetTokenKey: Buffer.alloc(32, 9),
      publish: () => undefined,
    });
    browser.attach({ targetId: "tab-1", sessionId: "cdp-1", type: "page" });

    await lifecycle.handle({
      t: "nav",
      tab: "tab-1",
      action: "newtab",
      url: "https://new.test/",
    });
    browser.attach({ targetId: "created-tab", sessionId: "cdp-new", type: "page" });
    await lifecycle.handle({ t: "nav", tab: "tab-1", action: "activate" });

    expect(browser.browserCalls).toEqual([
      {
        method: "Target.createTarget",
        params: { url: "https://new.test/" },
      },
      { method: "Target.activateTarget", params: { targetId: "created-tab" } },
      { method: "Target.activateTarget", params: { targetId: "tab-1" } },
    ]);
    lifecycle.dispose();
  });

  it("opens a temporary tab in the scope's temporary context and marks it for viewers", async () => {
    const browser = Object.assign(new MockBrowser(), {
      temporaryContext: vi.fn(async () => "ctx-temp"),
      isTemporary: (targetId: string) => targetId === "created-tab",
    });
    const published: Down[] = [];
    const lifecycle = createTabLifecycle({
      browser,
      agentLink: {
        msgs: () => new MessageQueue(),
        sendCmd: async () => ({ reqId: 1, ok: true }),
      },
      sessionId: "session",
      assetTokenKey: Buffer.alloc(32, 9),
      publish: (message) => published.push(message),
    });
    browser.attach({ targetId: "tab-1", sessionId: "cdp-1", type: "page" });
    await lifecycle.handle({
      t: "nav",
      tab: "tab-1",
      action: "newtab",
      url: "https://claude.ai/magic-link#abc",
      temp: true,
    });
    // Without the flag a new tab stays in the profile's own context.
    browser.nextCreatedTarget = "normal-tab";
    await lifecycle.handle({ t: "nav", tab: "tab-1", action: "newtab", url: "https://a.test/" });
    expect(browser.temporaryContext).toHaveBeenCalledTimes(1);
    expect(browser.browserCalls.filter((call) => call.method === "Target.createTarget")).toEqual([
      {
        method: "Target.createTarget",
        params: { url: "https://claude.ai/magic-link#abc", browserContextId: "ctx-temp" },
      },
      { method: "Target.createTarget", params: { url: "https://a.test/" } },
    ]);
    browser.attach({ targetId: "created-tab", sessionId: "cdp-temp", type: "page" });
    const { tabs } = await lifecycle.tabsMessage();
    expect(tabs.find((tab) => tab.id === "created-tab")?.temp).toBe(true);
    expect(tabs.find((tab) => tab.id === "tab-1")).not.toHaveProperty("temp");
    lifecycle.dispose();
  });

  it("refuses a temporary tab where the browser has no temporary context", async () => {
    const browser = new MockBrowser();
    const lifecycle = createTabLifecycle({
      browser,
      agentLink: {
        msgs: () => new MessageQueue(),
        sendCmd: async () => ({ reqId: 1, ok: true }),
      },
      sessionId: "session",
      assetTokenKey: Buffer.alloc(32, 9),
      publish: () => undefined,
    });
    await expect(
      lifecycle.handle({ t: "nav", tab: "", action: "newtab", url: "https://a.test/", temp: true }),
    ).rejects.toThrow("no temporary context");
    expect(browser.browserCalls).toEqual([]);
    lifecycle.dispose();
  });

  it("creates and activates a replacement before closing the sole tab", async () => {
    const browser = new MockBrowser();
    browser.autoAttachCreatedTarget = true;
    const lifecycle = createTabLifecycle({
      browser,
      agentLink: {
        msgs: () => new MessageQueue(),
        sendCmd: async () => ({ reqId: 1, ok: true }),
      },
      sessionId: "session",
      assetTokenKey: Buffer.alloc(32, 10),
      publish: () => undefined,
    });
    browser.attach({ targetId: "old-tab", sessionId: "cdp-old", type: "page" });

    await lifecycle.handle({ t: "nav", tab: "old-tab", action: "close" });

    expect(browser.browserCalls).toEqual([
      { method: "Target.createTarget", params: { url: "https://claude.ai/" } },
      { method: "Target.activateTarget", params: { targetId: "created-tab" } },
      { method: "Target.closeTarget", params: { targetId: "old-tab" } },
    ]);
    const message = await lifecycle.tabsMessage();
    expect(message.tabs.map(({ id, active }) => ({ id, active }))).toEqual([
      { id: "created-tab", active: true },
    ]);
    lifecycle.dispose();
  });

  it("always rewrites images in the real lifecycle without optional entrypoint wiring", async () => {
    const browser = new MockBrowser();
    const stream = new MessageQueue();
    const key = Buffer.alloc(32, 8);
    const lifecycle = createTabLifecycle({
      browser,
      assetTokenKey: key,
      sessionId: "session",
      agentLink: { msgs: () => stream, sendCmd: async () => ({ reqId: 1, ok: true }) },
      publish: () => undefined,
    });
    browser.attach({ targetId: "tab", sessionId: "cdp", type: "page" });
    stream.push(hello(1));
    stream.push(event(EventType.Meta, { href: "https://reader.example/chapter/" }, 1));
    stream.push(
      event(
        EventType.FullSnapshot,
        {
          node: { type: 2, id: 1, tagName: "img", attributes: { src: "page.png" }, childNodes: [] },
          initialOffset: { top: 0, left: 0 },
        },
        2,
      ),
    );
    try {
      await vi.waitFor(() => expect(lifecycle.hubFor("tab")?.snapshot).not.toBeNull());
      const snapshot = lifecycle.hubFor("tab")!.snapshot!;
      const src = (snapshot.data as any).node.attributes.src as string;
      expect(src).toMatch(/^\/s\/session\/a\//);
      expect(openAssetToken(src.split("/").at(-1)!, key)).toEqual({
        url: "https://reader.example/chapter/page.png",
        sessionId: "session",
        tabId: "*",
      });
    } finally {
      lifecycle.dispose();
    }
  });

  it("asks a page for a snapshot when its stream lost an event", async () => {
    const browser = new MockBrowser();
    const stream = new MessageQueue();
    let report: ((targetId: string) => void) | undefined;
    const unsubscribe = vi.fn();
    const sendCmd = vi.fn(async () => ({ reqId: 1, ok: true }));
    const lifecycle = createTabLifecycle({
      browser,
      assetTokenKey: Buffer.alloc(32, 8),
      sessionId: "session",
      agentLink: {
        msgs: () => stream,
        sendCmd,
        onStreamLoss(listener) {
          report = listener;
          return unsubscribe;
        },
      },
      publish: () => undefined,
    });
    browser.attach({ targetId: "tab", sessionId: "cdp", type: "page" });
    stream.push(hello(1));
    stream.push(event(EventType.Meta, { href: "https://doc.test/", width: 1, height: 1 }, 1));
    stream.push(
      event(
        EventType.FullSnapshot,
        { node: { type: 0, id: 1, childNodes: [] }, initialOffset: { top: 0, left: 0 } },
        2,
      ),
    );
    try {
      await vi.waitFor(() => expect(lifecycle.hubFor("tab")?.snapshot).not.toBeNull());
      sendCmd.mockClear();
      report!("tab");
      report!("another-session's-tab");
      expect(sendCmd).toHaveBeenCalledExactlyOnceWith("tab", { cmd: "snapshot" });
    } finally {
      lifecycle.dispose();
    }
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("gives a tab attached again under a new session epochs its old hub never used", async () => {
    const browser = new MockBrowser();
    const streams = [new MessageQueue(), new MessageQueue()];
    let attachments = 0;
    const published: Down[] = [];
    const lifecycle = createTabLifecycle({
      browser,
      assetTokenKey: Buffer.alloc(32, 8),
      sessionId: "session",
      agentLink: {
        msgs: () => streams[attachments - 1]!,
        sendCmd: async () => ({ reqId: 1, ok: true }),
      },
      publish: (message) => published.push(message),
    });
    const open = async (session: string) => {
      attachments += 1;
      browser.attach({ targetId: "tab", sessionId: session, type: "page" });
      const stream = streams[attachments - 1]!;
      stream.push(hello(1));
      stream.push(event(EventType.Meta, { href: "https://doc.test/", width: 1, height: 1 }, 1));
      stream.push(
        event(
          EventType.FullSnapshot,
          { node: { type: 0, id: 1, childNodes: [] }, initialOffset: { top: 0, left: 0 } },
          2,
        ),
      );
      await vi.waitFor(() =>
        expect(published.filter((message) => message.t === "snapshot")).toHaveLength(attachments),
      );
    };
    try {
      await open("cdp-1");
      await open("cdp-2");
      const [first, second] = published.filter((message) => message.t === "snapshot");
      expect(first!.t === "snapshot" && second!.t === "snapshot").toBe(true);
      if (first?.t === "snapshot" && second?.t === "snapshot")
        expect(second.epoch).not.toBe(first.epoch);
    } finally {
      lifecycle.dispose();
    }
  });

  it("stops the old hub's snapshot retries when a tab is attached again or removed", async () => {
    vi.useFakeTimers();
    const browser = new MockBrowser();
    const streams = [new MessageQueue(), new MessageQueue(), new MessageQueue()];
    let attachments = 0;
    const commands: string[] = [];
    let failing = true;
    const lifecycle = createTabLifecycle({
      browser,
      assetTokenKey: Buffer.alloc(32, 8),
      sessionId: "session",
      agentLink: {
        msgs: () => streams[attachments - 1]!,
        sendCmd: async (targetId) => {
          commands.push(targetId);
          if (failing) throw new Error("target detached");
          return { reqId: 1, ok: true };
        },
      },
      publish: () => undefined,
    });
    try {
      attachments = 1;
      browser.attach({ targetId: "tab", sessionId: "cdp-1", type: "page" });
      streams[0]!.push(hello(1));
      // The recorder's own first snapshot does not come, and it is asked for one.
      await vi.advanceTimersByTimeAsync(5_250);
      expect(commands).toEqual(["tab"]);
      const oldHub = lifecycle.hubFor("tab")!;

      // The same target comes back under a new session, whose agent answers.
      failing = false;
      attachments = 2;
      browser.attach({ targetId: "tab", sessionId: "cdp-2", type: "page" });
      expect(lifecycle.hubFor("tab")).not.toBe(oldHub);
      expect(oldHub.isDisposed).toBe(true);
      commands.length = 0;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(commands).toEqual([]);

      // A removed tab's hub stops as well.
      failing = true;
      streams[1]!.push(hello(2));
      await vi.advanceTimersByTimeAsync(5_250);
      expect(commands).toEqual(["tab"]);
      const second = lifecycle.hubFor("tab")!;
      browser.attach({ targetId: "other", sessionId: "cdp-other", type: "page" });
      browser.detach({ targetId: "tab", sessionId: "cdp-2", type: "page" });
      expect(second.isDisposed).toBe(true);
      commands.length = 0;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(commands).toEqual([]);
    } finally {
      lifecycle.dispose();
    }
  });

  it("tells viewers at once when a new tab becomes active, as activating one does", async () => {
    const browser = new MockBrowser();
    browser.autoAttachCreatedTarget = true;
    const published: Down[] = [];
    const lifecycle = createTabLifecycle({
      browser,
      agentLink: {
        msgs: () => new MessageQueue(),
        sendCmd: async () => ({ reqId: 1, ok: true }),
      },
      sessionId: "session",
      assetTokenKey: Buffer.alloc(32, 13),
      publish: (message) => published.push(message),
      debounceMs: 60_000,
    });
    browser.attach({ targetId: "old-tab", sessionId: "cdp-old", type: "page" });

    await lifecycle.handle({ t: "nav", tab: "old-tab", action: "newtab" });
    const tabsMessages = published.filter((message) => message.t === "tabs");
    expect(tabsMessages).toHaveLength(1);
    const [announced] = tabsMessages;
    if (announced?.t === "tabs")
      expect(announced.tabs.find((tab) => tab.active)?.id).toBe("created-tab");
    expect(
      published.some((message) => message.t === "resync" && message.tab === "created-tab"),
    ).toBe(true);

    published.length = 0;
    await lifecycle.handle({ t: "nav", tab: "created-tab", action: "close" });
    const afterClose = published.filter((message) => message.t === "tabs");
    expect(afterClose).toHaveLength(1);
    if (afterClose[0]?.t === "tabs")
      expect(afterClose[0].tabs.find((tab) => tab.active)?.id).toBe("old-tab");
    lifecycle.dispose();
  });

  it("reactively creates a tab when detaching the final page leaves none", async () => {
    const browser = new MockBrowser();
    browser.autoAttachCreatedTarget = true;
    const lifecycle = createTabLifecycle({
      browser,
      agentLink: {
        msgs: () => new MessageQueue(),
        sendCmd: async () => ({ reqId: 1, ok: true }),
      },
      sessionId: "session",
      assetTokenKey: Buffer.alloc(32, 11),
      publish: () => undefined,
    });
    const only = { targetId: "only-tab", sessionId: "cdp-only", type: "page" } as const;
    browser.attach(only);

    browser.detach(only);

    await vi.waitFor(() =>
      expect(browser.browserCalls).toEqual([
        { method: "Target.createTarget", params: { url: "https://claude.ai/" } },
        { method: "Target.activateTarget", params: { targetId: "created-tab" } },
      ]),
    );
    expect(lifecycle.size).toBe(1);
    expect(lifecycle.activeTabId).toBe("created-tab");
    lifecycle.dispose();
  });

  it("creates the first tab before building a tabs message from empty state", async () => {
    const browser = new MockBrowser();
    browser.autoAttachCreatedTarget = true;
    const lifecycle = createTabLifecycle({
      browser,
      agentLink: {
        msgs: () => new MessageQueue(),
        sendCmd: async () => ({ reqId: 1, ok: true }),
      },
      sessionId: "session",
      assetTokenKey: Buffer.alloc(32, 12),
      publish: () => undefined,
    });

    const message = await lifecycle.tabsMessage();

    expect(browser.browserCalls).toEqual([
      { method: "Target.createTarget", params: { url: "https://claude.ai/" } },
      { method: "Target.activateTarget", params: { targetId: "created-tab" } },
    ]);
    expect(message.tabs.map(({ id, active }) => ({ id, active }))).toEqual([
      { id: "created-tab", active: true },
    ]);
    lifecycle.dispose();
  });
});

describe("tab groups", () => {
  afterEach(() => vi.useRealTimers());
  const claude: TabGroup = { id: 7, title: "Claude", color: "orange" };
  const other: TabGroup = { id: 8, title: "Claude (MCP)", color: "yellow" };

  /** Two sessions on one browser, whose groups `regroup` changes as the account pool does. */
  function setup() {
    vi.useFakeTimers();
    const groups = new Map<string, TabGroup>();
    const session = (now = 0) => {
      const browser = new MockBrowser();
      const lists: TabMeta[][] = [];
      const lifecycle = createTabLifecycle({
        browser,
        agentLink: {
          msgs: () => new MessageQueue(),
          sendCmd: async () => ({ reqId: 1, ok: true }),
        },
        sessionId: "session",
        assetTokenKey: Buffer.alloc(32, 7),
        publish: (message) => void (message.t === "tabs" && lists.push(message.tabs)),
        groups,
        now: () => (now += 1_000),
      });
      const target = (targetId: string, more: Partial<TargetRef> = {}): TargetRef => ({
        targetId,
        sessionId: `cdp-${targetId}`,
        type: "page",
        ...more,
      });
      return {
        lifecycle,
        lists,
        open(targetId: string, more?: Partial<TargetRef>) {
          browser.attach(target(targetId, more));
          browser.info({ targetId, type: "page", url: "https://shop.example/", title: targetId });
        },
        retitle: (targetId: string, title: string) =>
          browser.info({ targetId, type: "page", url: "https://shop.example/", title }),
        close: (targetId: string) => browser.detach(target(targetId)),
        /** What the strip shows, with the title of the group behind each tab in one. */
        async shows() {
          await vi.advanceTimersByTimeAsync(400);
          return lists.at(-1)!.map(({ id, group }) => (group ? `${id}: ${group.title}` : id));
        },
      };
    };
    const sessions = [session(), session()] as const;
    return {
      sessions,
      regroup(...now: [string, TabGroup][]) {
        groups.clear();
        for (const [tab, group] of now) groups.set(tab, group);
        for (const { lifecycle } of sessions) lifecycle.regroup();
      },
    };
  }

  it("keep their tabs beside each other in the browser's order, each with its panel", async () => {
    const { sessions, regroup } = setup();
    const [{ open, close, shows, lifecycle }] = sessions;
    for (const id of ["shop", "news", "mail"]) open(id);
    open("panel", { openerTabId: "news", panel: true, behind: true });
    regroup(["news", claude]);
    expect(await shows()).toEqual(["shop", "news: Claude", "panel: Claude", "mail"]);
    // One that Claude opens may be grouped before it is attached, or after.
    regroup(["work", claude], ["news", claude]);
    open("work", { openerTabId: "panel", behind: true });
    open("more", { openerTabId: "panel", behind: true });
    regroup(["work", claude], ["news", claude], ["more", claude]);
    expect(await shows()).toEqual([
      "shop",
      "work: Claude",
      "news: Claude",
      "panel: Claude",
      "more: Claude",
      "mail",
    ]);
    const waiting = { ...claude, title: "🔔Claude", color: "red" } as const;
    regroup(["news", waiting], ["more", waiting], ["shop", other], ["mail", other]);
    expect(await shows()).toEqual([
      "shop: Claude (MCP)",
      "mail: Claude (MCP)",
      "work",
      "news: 🔔Claude",
      "panel: 🔔Claude",
      "more: 🔔Claude",
    ]);
    expect(sessions[0].lists.at(-1)!.at(4)).toMatchObject({ panel: true, group: waiting });
    // Closed, it is in no list, whatever the browser says of its group.
    close("more");
    regroup(["shop", other]);
    expect(await shows()).toEqual(["shop: Claude (MCP)", "mail", "work", "news", "panel"]);
    regroup();
    expect(await shows()).toEqual(["shop", "mail", "work", "news", "panel"]);
    lifecycle.dispose();
  });

  it("let go of a tab that was in one before it was listed", async () => {
    const { sessions, regroup } = setup();
    const [{ open, shows, lifecycle }] = sessions;
    open("shop");
    regroup(["shop", claude], ["work", claude]);
    open("work", { openerTabId: "shop", behind: true });
    expect(await shows()).toEqual(["shop: Claude", "work: Claude"]);
    regroup(["shop", claude]);
    expect(await shows()).toEqual(["shop: Claude", "work"]);
    lifecycle.dispose();
  });

  it("are shown while the title of some page never stops changing", async () => {
    const { sessions, regroup } = setup();
    const [{ open, retitle, lists, lifecycle }] = sessions;
    open("shop");
    open("ticker");
    const storm = async () => {
      for (let n = 0; n < 20; n++) {
        retitle("ticker", `${n}`);
        await vi.advanceTimersByTimeAsync(50);
      }
    };
    await storm();
    regroup(["shop", { ...claude, title: "🔔Claude" }]);
    await storm();
    expect(lists.at(-1)![0]).toMatchObject({ id: "shop", group: { title: "🔔Claude" } });
    lifecycle.dispose();
  });

  it("are shown to each session with its own tabs, and only when these are concerned", async () => {
    const { sessions, regroup } = setup();
    const [ada, bob] = sessions;
    ada.open("ada");
    ada.open("adas other");
    bob.open("bob");
    await ada.shows();
    await bob.shows();
    const before = bob.lists.length;
    regroup(["ada", claude], ["adas other", claude]);
    expect(await ada.shows()).toEqual(["ada: Claude", "adas other: Claude"]);
    await bob.shows();
    expect(bob.lists).toHaveLength(before);
    regroup(["ada", claude], ["bob", claude], ["adas other", other]);
    expect(await ada.shows()).toEqual(["ada: Claude", "adas other: Claude (MCP)"]);
    expect(await bob.shows()).toEqual(["bob: Claude"]);
    for (const { lifecycle } of sessions) lifecycle.dispose();
  });

  it("do not lose a tab to sleep", async () => {
    const { sessions, regroup } = setup();
    const [{ open, shows, lifecycle }] = sessions;
    for (const id of ["shop", "news", "mail"]) open(id);
    regroup(["news", claude]);
    await shows();
    expect(lifecycle.restCandidates(0)).toEqual(["mail"]);
    expect(await lifecycle.rest("news")).toBe(false);
    regroup();
    expect(lifecycle.restCandidates(0)).toEqual(["news", "mail"]);
    lifecycle.dispose();
  });
});

describe("which tab is in front", () => {
  /** Tabs a, b and c, with every command to the browser held back until it is let through. */
  async function setup() {
    const browser = new MockBrowser();
    const published: Down[] = [];
    const lifecycle = createTabLifecycle({
      browser,
      agentLink: { msgs: () => new MessageQueue(), sendCmd: async () => ({ reqId: 1, ok: true }) },
      sessionId: "session",
      assetTokenKey: Buffer.alloc(32, 7),
      publish: (message) => published.push(message),
      debounceMs: 0,
      now: () => 0,
    });
    for (const id of ["a", "b", "c"]) {
      browser.attach({ targetId: id, sessionId: `cdp-${id}`, type: "page" });
      browser.info({ targetId: id, type: "page", url: `https://page.test/${id}`, title: id });
    }
    await lifecycle.tabsMessage();
    const held: Array<{ method: string; go: () => void }> = [];
    let holding = false;
    const sendBrowser = browser.sendBrowser;
    (browser as { sendBrowser: typeof sendBrowser }).sendBrowser = async (method, params) => {
      if (holding) await new Promise<void>((go) => held.push({ method, go }));
      return sendBrowser(method, params);
    };
    const lists = () =>
      published.flatMap((message) =>
        message.t === "tabs"
          ? [{ answered: message.answered, active: message.tabs.find((tab) => tab.active)?.id }]
          : [],
      );
    const activate = (tab: string, number: number) =>
      lifecycle.handle({ t: "nav", tab, action: "activate", number });
    return {
      browser,
      lifecycle,
      published,
      lists,
      activate,
      hold: () => void (holding = true),
      release: async () => {
        holding = false;
        while (held.length > 0) {
          held.pop()!.go();
          await Promise.resolve();
        }
      },
    };
  }

  it("is the last one asked for, however long an earlier one took to open", async () => {
    const { browser, lifecycle, lists, activate, hold, release } = await setup();
    expect(await lifecycle.rest("b")).toBe(true);
    browser.autoAttachCreatedTarget = true;
    browser.nextCreatedTarget = "b2";
    hold();
    const done = [activate("b", 1), activate("c", 2), activate("b", 3), activate("a", 4)];
    await vi.waitFor(async () => {
      await release();
      await Promise.all(done);
    });
    await vi.waitFor(() => expect(lists().at(-1)).toEqual({ answered: 4, active: "a" }));
    expect(lifecycle.activeTabId).toBe("a");
    // Each list says which click it comes after; none names a tab for a click still to be done.
    const wanted = new Map([
      [0, "a"],
      [1, "b2"],
      [2, "c"],
      [3, "b2"],
      [4, "a"],
    ]);
    for (const { answered, active } of lists()) expect(active).toBe(wanted.get(answered!));
    lifecycle.dispose();
  });

  it("answers a click that changes nothing, and one on a tab that has gone", async () => {
    const { lifecycle, lists, activate } = await setup();
    await activate("a", 1);
    await vi.waitFor(() => expect(lists().at(-1)).toEqual({ answered: 1, active: "a" }));
    await activate("gone", 2);
    await vi.waitFor(() => expect(lists().at(-1)).toEqual({ answered: 2, active: "a" }));
    lifecycle.refuse({ t: "nav", tab: "elsewhere", action: "activate", number: 3 });
    await vi.waitFor(() => expect(lists().at(-1)).toEqual({ answered: 3, active: "a" }));
    lifecycle.dispose();
  });

  it("is announced, with its state, when it opens because the last one closed itself", async () => {
    const { browser, lifecycle, published } = await setup();
    for (const id of ["b", "c", "a"])
      browser.detach({ targetId: id, sessionId: `cdp-${id}`, type: "page" });
    published.length = 0;
    // Attached, and so in front, before the browser has said that it created it.
    browser.autoAttachCreatedTarget = true;
    await vi.waitFor(() => expect(published.some(({ t }) => t === "resync")).toBe(true));
    const [list, state] = published;
    expect(list?.t === "tabs" && list.tabs.find((tab) => tab.active)?.id).toBe("created-tab");
    expect(state).toEqual({ t: "resync", tab: "created-tab" });
    lifecycle.dispose();
  });

  it("goes to a tab clicked while the one in front closes, not to its neighbour", async () => {
    const { browser, lifecycle, activate, hold, release } = await setup();
    await activate("b", 1);
    hold();
    const closing = lifecycle.handle({ t: "nav", tab: "b", action: "close" });
    const click = activate("c", 2);
    await vi.waitFor(async () => {
      browser.detach({ targetId: "b", sessionId: "cdp-b", type: "page" });
      await release();
      await Promise.all([closing, click]);
    });
    await lifecycle.tabsMessage();
    expect(lifecycle.activeTabId).toBe("c");
    // A second press on the same button is not a failure.
    await lifecycle.handle({ t: "nav", tab: "b", action: "close" });
    expect(lifecycle.activeTabId).toBe("c");
    lifecycle.dispose();
  });
});

describe("background tabs put to sleep", () => {
  function setup() {
    const browser = new MockBrowser();
    let clock = 1_000;
    const published: Down[] = [];
    const lifecycle = createTabLifecycle({
      browser,
      agentLink: { msgs: () => new MessageQueue(), sendCmd: async () => ({ reqId: 1, ok: true }) },
      sessionId: "session",
      assetTokenKey: Buffer.alloc(32, 7),
      publish: (message) => published.push(message),
      debounceMs: 0,
      now: () => clock,
    });
    const page = (id: string, url = `https://page.test/${id}`, openerTabId?: string) => {
      browser.attach({
        targetId: id,
        sessionId: `cdp-${id}`,
        type: "page",
        ...(openerTabId === undefined ? {} : { openerTabId }),
      });
      browser.info({ targetId: id, type: "page", url, title: `Title ${id}` });
    };
    return {
      browser,
      lifecycle,
      published,
      page,
      advance: (ms: number) => (clock += ms),
    };
  }

  it("closes a tab unseen long enough, keeps its place, and opens it there again when activated", async () => {
    const { browser, lifecycle, page, advance } = setup();
    try {
      page("a");
      page("b");
      page("c");
      expect(lifecycle.activeTabId).toBe("a");
      advance(59_000);
      expect(lifecycle.restCandidates(60_000)).toEqual([]);
      advance(1_000);
      expect(lifecycle.restCandidates(60_000)).toEqual(["b", "c"]);

      expect(await lifecycle.rest("b")).toBe(true);
      expect(browser.browserCalls.at(-1)).toEqual({
        method: "Target.closeTarget",
        params: { targetId: "b" },
      });
      expect(lifecycle.size).toBe(2);
      expect((await lifecycle.tabsMessage()).tabs).toEqual([
        expect.objectContaining({ id: "a", active: true }),
        {
          id: "b",
          url: "https://page.test/b",
          title: "Title b",
          favicon: expect.any(String),
          active: false,
          asleep: true,
        },
        expect.objectContaining({ id: "c", active: false }),
      ]);
      // Its target going away afterwards does not move it.
      browser.detach({ targetId: "b", sessionId: "cdp-b", type: "page" });
      expect((await lifecycle.tabsMessage()).tabs.map((tab) => tab.id)).toEqual(["a", "b", "c"]);

      browser.autoAttachCreatedTarget = true;
      browser.nextCreatedTarget = "b2";
      await lifecycle.handle({ t: "nav", tab: "b", action: "activate" });
      expect(browser.browserCalls).toContainEqual({
        method: "Target.createTarget",
        params: { url: "https://page.test/b" },
      });
      expect(lifecycle.activeTabId).toBe("b2");
      const tabs = (await lifecycle.tabsMessage()).tabs;
      expect(tabs.map((tab) => tab.id)).toEqual(["a", "b2", "c"]);
      expect(tabs.some((tab) => tab.asleep)).toBe(false);
    } finally {
      lifecycle.dispose();
    }
  });

  it("keeps open the page shown, openers and the pages they opened, and non-web pages", async () => {
    const { lifecycle, page, advance } = setup();
    try {
      page("shown");
      page("opener");
      page("popup", "https://login.test/", "opener");
      page("settings", "chrome://settings/");
      page("plain");
      // The popup came to the front, as a page's new window does.
      await lifecycle.handle({ t: "nav", tab: "shown", action: "activate" });
      advance(120_000);
      expect(lifecycle.restCandidates(60_000)).toEqual(["plain"]);
      expect(await lifecycle.rest("shown")).toBe(false);
      expect(await lifecycle.rest("opener")).toBe(false);
      expect(lifecycle.keepAwake("plain", true)).toBe(true);
      expect(lifecycle.restCandidates(60_000)).toEqual([]);
      advance(60_000);
      expect(lifecycle.restCandidates(60_000)).toEqual(["plain"]);
      // At something, then at more of it; the third time at the very same: stuck.
      expect(lifecycle.keepAwake("plain", "40:5")).toBe(true);
      expect(lifecycle.keepAwake("plain", "40:9")).toBe(true);
      expect(lifecycle.keepAwake("plain", "40:9")).toBe(false);
      // Looked at meanwhile, it is asked anew.
      await lifecycle.handle({ t: "nav", tab: "plain", action: "activate" });
      await lifecycle.handle({ t: "nav", tab: "shown", action: "activate" });
      expect(lifecycle.keepAwake("plain", "40:9")).toBe(true);
    } finally {
      lifecycle.dispose();
    }
  });

  it("starts a tab's time in the background when it stops being shown", async () => {
    const { lifecycle, page, advance } = setup();
    try {
      page("a");
      page("b");
      advance(120_000);
      await lifecycle.handle({ t: "nav", tab: "b", action: "activate" });
      expect(lifecycle.restCandidates(60_000)).toEqual([]);
      advance(60_000);
      expect(lifecycle.restCandidates(60_000)).toEqual(["a"]);
    } finally {
      lifecycle.dispose();
    }
  });

  it("closes an asleep tab without a page, and wakes the next one rather than opening a new tab", async () => {
    const { browser, lifecycle, page, advance } = setup();
    try {
      page("a");
      page("b");
      page("c");
      advance(60_000);
      await lifecycle.rest("b");
      await lifecycle.rest("c");
      const before = browser.browserCalls.length;
      await lifecycle.handle({ t: "nav", tab: "c", action: "close" });
      expect(browser.browserCalls.length).toBe(before);
      expect((await lifecycle.tabsMessage()).tabs.map((tab) => tab.id)).toEqual(["a", "b"]);

      browser.autoAttachCreatedTarget = true;
      browser.nextCreatedTarget = "b2";
      await lifecycle.handle({ t: "nav", tab: "a", action: "close" });
      const created = browser.browserCalls.filter((call) => call.method === "Target.createTarget");
      expect(created).toEqual([
        { method: "Target.createTarget", params: { url: "https://page.test/b" } },
      ]);
      expect((await lifecycle.tabsMessage()).tabs).toEqual([
        expect.objectContaining({ id: "b2", active: true }),
      ]);
    } finally {
      lifecycle.dispose();
    }
  });

  it("names a tab that opens by the address asked for, until its page says where it is", async () => {
    const { browser, lifecycle } = setup();
    browser.autoAttachCreatedTarget = true;
    browser.nextCreatedTarget = "opened";
    await lifecycle.handle({ t: "nav", tab: "", action: "newtab", url: "https://slow.test/" });
    expect(lifecycle.list()).toMatchObject([
      { id: "opened", url: "https://slow.test/", title: "" },
    ]);
    const asleep = lifecycle.addAsleep("https://page.test/chat", "The chat");
    browser.nextCreatedTarget = "woken";
    await lifecycle.handle({ t: "nav", tab: asleep, action: "activate" });
    const woken = { id: "woken", url: "https://page.test/chat", title: "The chat", active: true };
    expect(lifecycle.list()[1]).toMatchObject(woken);
    browser.info({ targetId: "woken", type: "page", url: "https://page.test/login", title: "" });
    expect(lifecycle.list()[1]).toMatchObject({ url: "https://page.test/login", title: "" });
    lifecycle.dispose();
  });

  it("opens an asleep tab once however often it is activated while it opens", async () => {
    const { browser, lifecycle, page, advance } = setup();
    try {
      page("a");
      page("b");
      advance(60_000);
      await lifecycle.rest("b");
      browser.autoAttachCreatedTarget = true;
      browser.nextCreatedTarget = "b2";
      const activate = () => lifecycle.handle({ t: "nav", tab: "b", action: "activate" });
      await Promise.all([activate(), activate()]);
      expect(
        browser.browserCalls.filter((call) => call.method === "Target.createTarget"),
      ).toHaveLength(1);
      expect((await lifecycle.tabsMessage()).tabs.map((tab) => tab.id)).toEqual(["a", "b2"]);
    } finally {
      lifecycle.dispose();
    }
  });

  it("closes an asleep tab for good when it is closed while it opens", async () => {
    const { browser, lifecycle, page, advance } = setup();
    try {
      page("a");
      page("b");
      advance(60_000);
      await lifecycle.rest("b");
      browser.autoAttachCreatedTarget = true;
      browser.nextCreatedTarget = "b2";
      await Promise.all([
        lifecycle.handle({ t: "nav", tab: "b", action: "activate" }),
        lifecycle.handle({ t: "nav", tab: "b", action: "close" }),
      ]);
      expect((await lifecycle.tabsMessage()).tabs.map((tab) => tab.id)).toEqual(["a"]);
      expect(lifecycle.activeTabId).toBe("a");
    } finally {
      lifecycle.dispose();
    }
  });

  it("wakes the next tab, and opens no other, when the only open page closes itself", async () => {
    const { browser, lifecycle, page, advance } = setup();
    try {
      page("a");
      page("b");
      advance(60_000);
      await lifecycle.rest("b");
      browser.autoAttachCreatedTarget = true;
      browser.nextCreatedTarget = "b2";
      browser.detach({ targetId: "a", sessionId: "cdp-a", type: "page" });
      await vi.waitFor(() => expect(lifecycle.activeTabId).toBe("b2"));
      expect(browser.browserCalls.filter((call) => call.method === "Target.createTarget")).toEqual([
        { method: "Target.createTarget", params: { url: "https://page.test/b" } },
      ]);
    } finally {
      lifecycle.dispose();
    }
  });

  it("keeps a tab whose page would not close", async () => {
    const { browser, lifecycle, page, advance } = setup();
    try {
      page("a");
      page("b");
      advance(60_000);
      const sendBrowser = browser.sendBrowser;
      (browser as { sendBrowser: typeof sendBrowser }).sendBrowser = async (method, params) =>
        method === "Target.closeTarget" ? { success: false } : sendBrowser(method, params);
      expect(await lifecycle.rest("b")).toBe(false);
      expect((await lifecycle.tabsMessage()).tabs.some((tab) => tab.asleep)).toBe(false);
      expect(lifecycle.size).toBe(2);
    } finally {
      lifecycle.dispose();
    }
  });

  it("brings a slept session's tabs back asleep and opens only the one activated", async () => {
    const { browser, lifecycle } = setup();
    try {
      const first = lifecycle.addAsleep("https://page.test/one", "One");
      const second = lifecycle.addAsleep("https://page.test/two");
      // Nothing opens just to answer a viewer while the tabs are all asleep.
      expect((await lifecycle.tabsMessage()).tabs).toEqual([
        { id: first, url: "https://page.test/one", title: "One", active: false, asleep: true },
        { id: second, url: "https://page.test/two", title: "", active: false, asleep: true },
      ]);
      expect(browser.browserCalls).toEqual([]);
      browser.autoAttachCreatedTarget = true;
      browser.nextCreatedTarget = "two";
      await lifecycle.handle({ t: "nav", tab: second, action: "activate" });
      expect(browser.browserCalls.filter((call) => call.method === "Target.createTarget")).toEqual([
        { method: "Target.createTarget", params: { url: "https://page.test/two" } },
      ]);
      const tabs = (await lifecycle.tabsMessage()).tabs;
      expect(tabs.map((tab) => [tab.id, tab.active, tab.asleep === true])).toEqual([
        [first, false, true],
        ["two", true, false],
      ]);
    } finally {
      lifecycle.dispose();
    }
  });
});
