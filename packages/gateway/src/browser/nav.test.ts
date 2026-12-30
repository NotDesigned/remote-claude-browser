import { describe, expect, it, vi } from "vitest";

import type { CdpSend, TargetRef } from "../types";
import type { FlatSessionEventMap } from "./launch";
import {
  createNavigationController,
  createNavHandler,
  normalizeNavigationUrl,
  type ChromeMsg,
} from "./nav";

interface Call {
  sessionId: string;
  method: string;
  params?: Record<string, unknown>;
}

const history = (currentIndex: number) => ({
  currentIndex,
  entries: [
    { id: 10, url: "https://example.test/a" },
    { id: 20, url: "https://example.test/b" },
    { id: 30, url: "https://example.test/c" },
  ],
});

describe("createNavHandler", () => {
  it.each([
    "file:///data/profile/users.sqlite",
    "chrome://settings",
    "devtools://devtools",
    "javascript:alert(1)",
    "data:text/html,hello",
    "filesystem:https://example.test/temporary/a",
  ])("rejects non-web navigation before sending CDP: %s", async (url) => {
    const send = vi.fn<CdpSend>();
    const handle = createNavHandler(send);
    await expect(handle({ t: "nav", tab: "tab", action: "go", url })).rejects.toThrow(
      "只能打开 HTTP 或 HTTPS 网页",
    );
    expect(send).not.toHaveBeenCalled();
  });

  it("normalizes URL input and maps go/reload onto the resolved flat session", async () => {
    const calls: Call[] = [];
    const send: CdpSend = async (sessionId, method, params) => {
      calls.push({ sessionId, method, ...(params === undefined ? {} : { params }) });
      return {};
    };
    const handle = createNavHandler(send, (tab) => (tab === "tab-1" ? "session-1" : undefined));

    await handle({ t: "nav", tab: "tab-1", action: "go", url: " example.test/path " });
    await handle({ t: "nav", tab: "tab-1", action: "reload" });

    expect(calls).toEqual([
      {
        sessionId: "session-1",
        method: "Page.navigate",
        params: { url: "https://example.test/path" },
      },
      { sessionId: "session-1", method: "Page.reload" },
    ]);
    expect(normalizeNavigationUrl("http://plain.test/")).toBe("http://plain.test/");
    expect(normalizeNavigationUrl("//scheme-relative.test/x")).toBe(
      "https://scheme-relative.test/x",
    );
    expect(normalizeNavigationUrl("about:blank")).toBe("about:blank");
    expect(() => normalizeNavigationUrl("file:///etc/passwd")).toThrow("HTTP");
    expect(() => normalizeNavigationUrl("mailto:me@example.test")).toThrow("HTTP");
  });

  it("takes a host with its port for an address", () => {
    for (const typed of [
      "example.test:8443",
      "nas:5001/path",
      "localhost:3000?a#b",
      "192.0.2.7:80",
    ])
      expect(normalizeNavigationUrl(typed)).toBe(`https://${typed}`);
  });

  it("uses history entries for back/fwd and does nothing at history boundaries", async () => {
    const calls: Call[] = [];
    let currentIndex = 1;
    const send: CdpSend = async (sessionId, method, params) => {
      calls.push({ sessionId, method, ...(params === undefined ? {} : { params }) });
      return method === "Page.getNavigationHistory" ? history(currentIndex) : {};
    };
    const handle = createNavHandler(send);

    await handle({ t: "nav", tab: "session-1", action: "back" });
    await handle({ t: "nav", tab: "session-1", action: "fwd" });
    currentIndex = 0;
    await handle({ t: "nav", tab: "session-1", action: "back" });
    currentIndex = 2;
    await handle({ t: "nav", tab: "session-1", action: "fwd" });

    expect(calls.filter(({ method }) => method === "Page.navigateToHistoryEntry")).toEqual([
      {
        sessionId: "session-1",
        method: "Page.navigateToHistoryEntry",
        params: { entryId: 10 },
      },
      {
        sessionId: "session-1",
        method: "Page.navigateToHistoryEntry",
        params: { entryId: 30 },
      },
    ]);
  });

  it("takes a navigation that turned into a download as a success", async () => {
    const send = vi.fn<CdpSend>(async () => ({ errorText: "net::ERR_ABORTED", isDownload: true }));
    const handle = createNavHandler(send);

    await expect(
      handle({ t: "nav", tab: "known", action: "go", url: "https://example.test/file" }),
    ).resolves.toBeUndefined();
  });

  it("rejects missing URLs, unknown tabs, navigation errors, and future tab actions", async () => {
    const send = vi.fn<CdpSend>(async () => ({ errorText: "net::ERR_INVALID_URL" }));
    const handle = createNavHandler(send, (tab) => (tab === "known" ? "session" : undefined));

    await expect(handle({ t: "nav", tab: "known", action: "go" })).rejects.toThrow(
      "navigation URL is required",
    );
    await expect(
      handle({ t: "nav", tab: "known", action: "go", url: "https://bad.test" }),
    ).rejects.toThrow("Page.navigate failed");
    await expect(handle({ t: "nav", tab: "missing", action: "reload" })).rejects.toThrow(
      "unknown navigation tab",
    );
    await expect(handle({ t: "nav", tab: "known", action: "newtab" })).rejects.toThrow(
      "handled by tab commands, not navigation",
    );
  });
});

type EventCallback<K extends keyof FlatSessionEventMap> = (
  sessionId: string,
  event: FlatSessionEventMap[K],
) => void;

class MockBrowser {
  readonly calls: Call[] = [];
  readonly attachedCallbacks: ((target: TargetRef) => void)[] = [];
  readonly detachedCallbacks: ((target: TargetRef) => void)[] = [];
  readonly eventCallbacks = new Map<
    keyof FlatSessionEventMap,
    Set<(sessionId: string, event: unknown) => void>
  >();
  currentHistory = history(0);
  frameUrl = "https://example.test/a";

  readonly send: CdpSend = async (sessionId, method, params) => {
    this.calls.push({ sessionId, method, ...(params === undefined ? {} : { params }) });
    if (method === "Page.getFrameTree") {
      return { frameTree: { frame: { id: "main-frame", url: this.frameUrl } } };
    }
    if (method === "Page.getNavigationHistory") return this.currentHistory;
    return {};
  };

  onAttached(callback: (target: TargetRef) => void): void {
    this.attachedCallbacks.push(callback);
  }

  onDetached(callback: (target: TargetRef) => void): void {
    this.detachedCallbacks.push(callback);
  }

  onSessionEvent<K extends keyof FlatSessionEventMap>(
    method: K,
    callback: EventCallback<K>,
  ): () => void {
    const callbacks = this.eventCallbacks.get(method) ?? new Set();
    const erased = callback as (sessionId: string, event: unknown) => void;
    callbacks.add(erased);
    this.eventCallbacks.set(method, callbacks);
    return () => callbacks.delete(erased);
  }

  attach(target: TargetRef): void {
    for (const callback of this.attachedCallbacks) callback(target);
  }

  detach(target: TargetRef): void {
    for (const callback of this.detachedCallbacks) callback(target);
  }

  emit<K extends keyof FlatSessionEventMap>(
    method: K,
    sessionId: string,
    event: FlatSessionEventMap[K],
  ): void {
    for (const callback of this.eventCallbacks.get(method) ?? []) callback(sessionId, event);
  }
}

async function waitForMessages(messages: ChromeMsg[], count: number): Promise<void> {
  await vi.waitFor(() => expect(messages).toHaveLength(count));
}

describe("createNavigationController", () => {
  it("reports a main-frame callback before its unreachable destination finishes connecting", async () => {
    const browser = new MockBrowser();
    const messages: ChromeMsg[] = [];
    const controller = createNavigationController(browser, (message) => messages.push(message));
    browser.attach({ targetId: "tab-1", sessionId: "session-1", type: "page" });
    await waitForMessages(messages, 1);
    const url = "http://localhost:54545/callback?code=fixture&state=fixture-state";
    browser.emit("Page.frameStartedNavigating", "session-1", {
      frameId: "child-frame",
      url,
      loaderId: "callback",
      navigationType: "differentDocument",
    });
    expect(messages).toHaveLength(1);
    browser.emit("Page.frameStartedNavigating", "session-1", {
      frameId: "main-frame",
      url,
      loaderId: "callback",
      navigationType: "differentDocument",
    });
    expect(messages.at(-1)).toMatchObject({ url, loading: true });
    controller.dispose();
  });

  it("goes back to the page that stays when a navigation turns into a download", async () => {
    const browser = new MockBrowser();
    const messages: ChromeMsg[] = [];
    const controller = createNavigationController(browser, (message) => messages.push(message));
    browser.attach({ targetId: "tab-1", sessionId: "session-1", type: "page" });
    await waitForMessages(messages, 1);
    browser.emit("Page.frameStartedNavigating", "session-1", {
      frameId: "main-frame",
      url: "https://example.test/report.pdf",
      loaderId: "report",
      navigationType: "differentDocument",
    });
    expect(messages.at(-1)).toMatchObject({ loading: true });
    browser.emit("Page.frameStoppedLoading", "session-1", { frameId: "child-frame" });
    browser.emit("Page.frameStoppedLoading", "session-1", { frameId: "main-frame" });
    await waitForMessages(messages, 3);
    expect(messages.at(-1)).toMatchObject({ url: "https://example.test/a", loading: false });
    // A page that has loaded stops as well: that is no news.
    browser.emit("Page.frameStoppedLoading", "session-1", { frameId: "main-frame" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(messages).toHaveLength(3);
    controller.dispose();
  });

  it("says of a new tab where it is on its way to, also to who connects meanwhile", async () => {
    const browser = new MockBrowser();
    browser.frameUrl = ":";
    const messages: ChromeMsg[] = [];
    const controller = createNavigationController(browser, (message) => messages.push(message));
    expect(controller.states()).toEqual([]);
    const page = { targetId: "tab-1", sessionId: "session-1", type: "page" as const };
    browser.attach({ ...page, address: "https://slow.test/chat" });
    await waitForMessages(messages, 1);
    const onItsWay = { t: "chrome", tab: "tab-1", url: "https://slow.test/chat", loading: true };
    expect(messages[0]).toMatchObject(onItsWay);
    expect(controller.states()).toEqual(messages);
    browser.detach(page);
    expect(controller.states()).toEqual([]);

    // One that a page opened is told of without an address, and begins before its frame is known.
    browser.attach(page);
    browser.emit("Page.frameStartedNavigating", "session-1", {
      frameId: "tab-1",
      url: "https://slow.test/linked",
      loaderId: "linked",
      navigationType: "differentDocument",
    });
    await waitForMessages(messages, 3);
    for (const message of messages.slice(1))
      expect(message).toMatchObject({ url: "https://slow.test/linked", loading: true });
    browser.detach(page);
    messages.length = 1;

    // One that shows a page already is not on its way.
    browser.frameUrl = "https://slow.test/other";
    browser.attach({ ...page, address: "https://slow.test/chat" });
    await waitForMessages(messages, 2);
    expect(messages[1]).toMatchObject({ url: "https://slow.test/other", loading: false });
    controller.dispose();
  });

  it("emits redirect and SPA chrome updates with live history flags and loading state", async () => {
    const browser = new MockBrowser();
    const messages: ChromeMsg[] = [];
    const controller = createNavigationController(browser, (message) => messages.push(message));
    const page = { targetId: "tab-1", sessionId: "session-1", type: "page" as const };
    browser.attach(page);
    await waitForMessages(messages, 1);

    browser.currentHistory = history(1);
    browser.emit("Page.frameNavigated", "session-1", {
      frame: {
        id: "main-frame",
        loaderId: "loader-1",
        url: "https://example.test/redirected",
        domainAndRegistry: "example.test",
        securityOrigin: "https://example.test",
        mimeType: "text/html",
        secureContextType: "Secure",
        crossOriginIsolatedContextType: "NotIsolated",
        gatedAPIFeatures: [],
      },
      type: "Navigation",
    });
    await waitForMessages(messages, 2);
    expect(messages.at(-1)).toEqual({
      t: "chrome",
      tab: "tab-1",
      url: "https://example.test/redirected",
      loading: true,
      canBack: true,
      canFwd: true,
    });

    browser.currentHistory = history(2);
    const callsBeforeSpa = browser.calls.length;
    browser.emit("Page.navigatedWithinDocument", "session-1", {
      frameId: "main-frame",
      url: "https://example.test/spa-route",
      navigationType: "historyApi",
    });
    await waitForMessages(messages, 3);
    expect(messages.at(-1)).toEqual({
      t: "chrome",
      tab: "tab-1",
      url: "https://example.test/spa-route",
      loading: true,
      canBack: true,
      canFwd: false,
    });
    expect(browser.calls.slice(callsBeforeSpa).map(({ method }) => method)).toEqual([
      "Page.getNavigationHistory",
    ]);

    browser.emit("Page.lifecycleEvent", "session-1", {
      frameId: "main-frame",
      loaderId: "loader-1",
      name: "load",
      timestamp: 1,
    });
    await waitForMessages(messages, 4);
    expect(messages.at(-1)?.loading).toBe(false);

    controller.dispose();
  });

  it("shows a page that is still to take what was typed as loading, until it is left or stays", async () => {
    const browser = new MockBrowser();
    const messages: ChromeMsg[] = [];
    const controller = createNavigationController(browser, (message) => messages.push(message));
    browser.attach({ targetId: "tab-1", sessionId: "session-1", type: "page" });
    await waitForMessages(messages, 1);
    const steps: string[] = [];
    const leave = (ready: Promise<void>) =>
      controller.leave("tab-1", ready, async () => void steps.push("went"));
    // At once: nothing to say.
    await leave(Promise.resolve());
    expect([steps, messages.length]).toEqual([["went"], 1]);
    let ready!: () => void;
    const left = leave(new Promise((resolve) => (ready = resolve)));
    await waitForMessages(messages, 2);
    expect(messages.at(-1)).toMatchObject({ url: "https://example.test/a", loading: true });
    expect(steps).toEqual(["went"]);
    ready();
    await left;
    // Nothing came of it.
    expect(steps).toEqual(["went", "went"]);
    expect(messages.at(-1)).toMatchObject({ url: "https://example.test/a", loading: false });
    controller.dispose();
  });

  it("shows the page the tab still has when nothing came of a navigation", async () => {
    const browser = new MockBrowser();
    const messages: ChromeMsg[] = [];
    createNavigationController(browser, (message) => messages.push(message));
    browser.attach({ targetId: "tab-1", sessionId: "session-1", type: "page" });
    await waitForMessages(messages, 1);
    const starts = (url: string) =>
      browser.emit("Page.frameStartedNavigating", "session-1", {
        frameId: "main-frame",
        url,
        loaderId: "l",
        navigationType: "differentDocument",
      });
    const stops = (frameId = "main-frame") =>
      browser.emit("Page.frameStoppedLoading", "session-1", { frameId });
    // A download, or a page that the person did not leave after all.
    starts("https://example.test/file");
    stops("child-frame");
    stops();
    await waitForMessages(messages, 3);
    expect(messages.at(-1)).toMatchObject({ url: "https://example.test/a", loading: false });
    // One that another has taken the place of says nothing.
    starts("https://example.test/slow");
    stops();
    starts("https://example.test/b");
    await new Promise((resolve) => setTimeout(resolve));
    expect(messages.at(-1)).toMatchObject({ url: "https://example.test/b", loading: true });
  });

  it("ignores subframe events and removes target/session routing on detach", async () => {
    const browser = new MockBrowser();
    const messages: ChromeMsg[] = [];
    const controller = createNavigationController(browser, (message) => messages.push(message));
    const page = { targetId: "tab-1", sessionId: "session-1", type: "page" as const };
    browser.attach(page);
    await waitForMessages(messages, 1);

    browser.emit("Page.navigatedWithinDocument", "session-1", {
      frameId: "child-frame",
      url: "https://frame.test/ignored",
      navigationType: "historyApi",
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(messages).toHaveLength(1);

    browser.detach(page);
    await expect(controller.handle({ t: "nav", tab: "tab-1", action: "reload" })).rejects.toThrow(
      "unknown navigation tab",
    );
    controller.dispose();
  });

  it("keeps the address that failed to load, and says so, until a page loads", async () => {
    const browser = new MockBrowser();
    const chrome: ChromeMsg[] = [];
    createNavigationController(browser, (message) => chrome.push(message));
    const target: TargetRef = { targetId: "tab-1", sessionId: "session-1", type: "page" };
    browser.attach(target);
    await vi.waitFor(() => expect(chrome.length).toBeGreaterThan(0));
    const frame = {
      id: "main-frame",
      loaderId: "l",
      domainAndRegistry: "",
      securityOrigin: "",
      mimeType: "text/html",
      secureContextType: "Secure",
      crossOriginIsolatedContextType: "NotIsolated",
      gatedAPIFeatures: [],
    };

    browser.emit("Page.frameNavigated", "session-1", {
      frame: {
        ...frame,
        url: "chrome-error://chromewebdata/",
        unreachableUrl: "https://nowhere.test/",
      },
      type: "Navigation",
    } as never);
    await vi.waitFor(() =>
      expect(chrome.at(-1)).toMatchObject({ url: "https://nowhere.test/", failed: true }),
    );
    // Chromium tries it again by itself, and of another failure it only says that it has stopped.
    browser.currentHistory = {
      currentIndex: 0,
      entries: [{ id: 1, url: "https://nowhere.test/" }],
    };
    browser.emit("Page.frameStartedNavigating", "session-1", {
      frameId: "main-frame",
      url: "https://nowhere.test/",
      loaderId: "again",
      navigationType: "reload",
    });
    expect(chrome.at(-1)).toMatchObject({ failed: true, loading: true });
    browser.emit("Page.frameStoppedLoading", "session-1", { frameId: "main-frame" });
    await vi.waitFor(() =>
      expect(chrome.at(-1)).toMatchObject({
        url: "https://nowhere.test/",
        failed: true,
        loading: false,
      }),
    );
    // On the way to another address, the last one's failure is no news.
    browser.emit("Page.frameStartedNavigating", "session-1", {
      frameId: "main-frame",
      url: "https://somewhere.test/",
      loaderId: "elsewhere",
      navigationType: "differentDocument",
    });
    expect(chrome.at(-1)?.failed).toBeUndefined();

    browser.emit("Page.frameNavigated", "session-1", {
      frame: { ...frame, url: "https://somewhere.test/" },
      type: "Navigation",
    } as never);
    await vi.waitFor(() => expect(chrome.at(-1)?.url).toBe("https://somewhere.test/"));
    expect(chrome.at(-1)?.failed).toBeUndefined();
  });
});
