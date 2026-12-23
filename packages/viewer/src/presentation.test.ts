import { afterEach, describe, expect, it, vi } from "vitest";
import { EventType, type Down, type Up } from "@mirror/protocol";
import type { Mirror } from "./mirror";
import { createPresentation, defersViewport, editingIn } from "./presentation";

function snapshot(tab = "a", w = 1280, h = 800): Extract<Down, { t: "snapshot" }> {
  return {
    t: "snapshot",
    tab,
    epoch: 2,
    seq: 3,
    reason: "viewport",
    data: [
      {
        type: EventType.Meta,
        timestamp: 1,
        data: { href: "https://fixture.test", width: w, height: h },
      },
    ],
  };
}

function tabs(active: string): Extract<Down, { t: "tabs" }> {
  return {
    t: "tabs",
    tabs: ["a", "b"].map((id) => ({ id, active: id === active, title: id, url: "" })),
  };
}

function fixture(entryTab: string | null = null) {
  vi.useFakeTimers();
  const host = {
    clientWidth: 1280,
    clientHeight: 800,
    inert: false,
    contains: () => false,
    ownerDocument: { defaultView: { devicePixelRatio: 1 }, activeElement: null as unknown },
  };
  const mirror = {
    handle: vi.fn(),
    reconcileEditable: vi.fn(),
    connectionLost: vi.fn(),
    connectionRestored: vi.fn(),
    resumeCursor: vi.fn<Mirror["resumeCursor"]>(() => ({ tab: "a", epoch: 2, nextSeq: 4 })),
    heldCursors: vi.fn<Mirror["heldCursors"]>(() => []),
    selectTab: vi.fn(),
    getActiveTab: () => "a",
    getEpoch: () => 2,
    getIframe: () => null,
    getReplayer: () => null,
    refreshViewportLayout: vi.fn(),
    keepTabs: vi.fn(),
    teardown: vi.fn(),
  } satisfies Mirror;
  const send = vi.fn<(message: Up) => void>();
  const onLeaveTab = vi.fn<() => void>();
  const onInputReady = vi.fn<(ready: boolean) => void>();
  const controller = createPresentation({
    host: host as unknown as HTMLElement,
    mirror,
    send,
    entryTab,
    entryMode: entryTab === null ? null : "dom",
    preferredQuality: () => "balanced",
    onLeaveTab,
    onTab: vi.fn(),
    onTabMode: vi.fn(),
    onViewMode: vi.fn(),
    onInputReady,
    onPaint: vi.fn(),
  });
  const hello = (role: "driver" | "viewer" = "driver", resumed?: string[]) =>
    controller.handle({ t: "hello", viewerId: "me", role, sessionId: "fixture", resumed });
  controller.connectionChanged("open", false);
  hello();
  controller.handle(tabs("a"));
  vi.runOnlyPendingTimers();
  const sent = () => send.mock.calls.map(([message]) => message);
  return { host, mirror, controller, send, hello, sent, onLeaveTab, onInputReady };
}

afterEach(() => vi.useRealTimers());

describe("viewer presentation", () => {
  it("fits an oversized desktop layout and unlocks input at the fitted geometry", () => {
    const { controller, host, send } = fixture();
    host.clientWidth = 3200;
    host.clientHeight = 1800;
    send.mockClear();
    controller.handle({
      t: "hello",
      viewerId: "me",
      role: "driver",
      sessionId: "fixture",
      viewportLimit: { width: 1920, height: 1080 },
    });
    vi.runOnlyPendingTimers();
    expect(send).toHaveBeenCalledExactlyOnceWith({ t: "view", tab: "a", w: 1920, h: 1080, dpr: 1 });
    controller.snapshotApplied(snapshot("a", 1920, 1080));
    expect(controller.canInput("a", "dom")).toBe(true);
    send.mockClear();
    host.clientWidth = 3840;
    host.clientHeight = 2160;
    controller.resized();
    vi.runOnlyPendingTimers();
    expect(send).not.toHaveBeenCalled();
    expect(controller.canInput("a", "dom")).toBe(true);
  });

  it("asks for its size again when the page drifts from it after the agreement", () => {
    const { controller, send } = fixture();
    controller.snapshotApplied(snapshot());
    expect(controller.canInput("a", "dom")).toBe(true);
    send.mockClear();

    // The same size, or another tab's, is no drift.
    controller.remoteViewport("a", { w: 1280, h: 800 });
    controller.remoteViewport("b", { w: 1920, h: 993 });
    vi.runOnlyPendingTimers();
    expect(send).not.toHaveBeenCalled();

    // Something in the remote browser resized the page: ask for the agreed size again.
    controller.remoteViewport("a", { w: 1920, h: 993 });
    vi.runOnlyPendingTimers();
    expect(send).toHaveBeenCalledExactlyOnceWith({ t: "view", tab: "a", w: 1280, h: 800, dpr: 1 });
    expect(controller.canInput("a", "dom")).toBe(false);
    // While that is negotiated, further resizes add nothing.
    controller.remoteViewport("a", { w: 1600, h: 900 });
    vi.runOnlyPendingTimers();
    expect(send).toHaveBeenCalledTimes(1);
    controller.snapshotApplied(snapshot());
    expect(controller.canInput("a", "dom")).toBe(true);

    // A resync at another size counts too, spaced out from the last request.
    send.mockClear();
    controller.snapshotApplied({ ...snapshot("a", 1920, 993), reason: "resync" });
    vi.advanceTimersByTime(1_000);
    expect(send).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);
    expect(send).toHaveBeenCalledExactlyOnceWith({ t: "view", tab: "a", w: 1280, h: 800, dpr: 1 });
  });

  it("switches the mirror before it sends the activation, so held cursors go first", () => {
    const { controller, mirror, send } = fixture();
    controller.snapshotApplied(snapshot());
    send.mockClear();
    controller.activate("b");
    const select = mirror.selectTab.mock.invocationCallOrder.at(-1)!;
    const activation = send.mock.calls.findIndex(([message]) => message.t === "nav");
    expect(mirror.selectTab).toHaveBeenLastCalledWith("b");
    expect(send.mock.invocationCallOrder[activation]!).toBeGreaterThan(select);
    // Live deltas, caught-up and subtrees reach the mirror as snapshots do.
    controller.handle({ t: "caught-up", tab: "b", epoch: 1, seq: 4 });
    expect(mirror.handle).toHaveBeenLastCalledWith({ t: "caught-up", tab: "b", epoch: 1, seq: 4 });
  });

  it("lets what is typed and not sent yet go to the tab being left", () => {
    const { controller, onLeaveTab } = fixture();
    controller.snapshotApplied(snapshot());
    const ready: boolean[] = [];
    onLeaveTab.mockImplementation(() => ready.push(controller.canInput("a", "dom")));
    controller.activate("b");
    expect(ready).toEqual([true]);
    controller.activate("b");
    expect(ready).toEqual([true]);
  });

  it("blocks input during a tab change, but not on a quick return to a page it kept", () => {
    const { controller, sent, host } = fixture();
    controller.snapshotApplied(snapshot());
    expect(controller.canInput("a", "dom")).toBe(true);

    controller.activate("b");
    expect(host.inert).toBe(true);
    controller.handle(tabs("a")); // Arrived before the gateway processed the activation.
    expect(controller.activeTab()).toBe("b");
    controller.activate("a");
    vi.runOnlyPendingTimers();

    expect(
      sent()
        .filter((m) => m.t === "view")
        .map((m) => m.tab),
    ).toEqual(["a", "a"]);
    // The size agreed with that page still holds, for the gateway too.
    expect(controller.canInput("a", "dom")).toBe(true);
    expect(host.inert).toBe(false);
    controller.handle({ t: "view-ok", tab: "a", w: 1280, h: 800 });
    expect(controller.canInput("a", "dom")).toBe(true);
  });

  it("says that the tab shown again takes input, for what waited in it", () => {
    const { controller, onInputReady } = fixture();
    controller.snapshotApplied(snapshot());
    controller.activate("b");
    vi.runOnlyPendingTimers();
    controller.snapshotApplied(snapshot("b"));
    expect(controller.canInput("b", "dom")).toBe(true);
    onInputReady.mockClear();
    controller.activate("a");
    expect(controller.canInput("a", "dom")).toBe(true);
    expect(onInputReady.mock.calls).toEqual([[true]]);
  });

  it("waits for a new agreement on returning to a tab whose old one no longer holds", () => {
    const changes: Array<(ctx: ReturnType<typeof fixture>) => void> = [
      ({ host }) => void (host.clientWidth = 900),
      ({ controller }) => controller.handle({ t: "tab-state", tab: "a", state: "failed" }),
      ({ controller }) => {
        controller.handle({ t: "driver", viewerId: "other" });
        controller.handle({ t: "driver", viewerId: "me" });
      },
      // Its page was not kept: another is still shown.
      ({ mirror }) => void mirror.resumeCursor.mockReturnValue(null),
    ];
    for (const change of changes) {
      const ctx = fixture();
      ctx.controller.snapshotApplied(snapshot());
      ctx.controller.activate("b");
      change(ctx);
      ctx.controller.activate("a");
      vi.runOnlyPendingTimers();
      expect(ctx.controller.canInput("a", "dom")).toBe(false);
      ctx.controller.handle({ t: "view-ok", tab: "b", w: ctx.host.clientWidth, h: 800 });
      expect(ctx.controller.canInput("a", "dom")).toBe(false);
      ctx.controller.handle({ t: "view-ok", tab: "a", w: ctx.host.clientWidth, h: 800 });
      expect(ctx.controller.canInput("a", "dom")).toBe(true);
    }
  });

  it("stays where a quick return went, whatever lists of the way there still come", () => {
    const { controller, mirror } = fixture();
    controller.snapshotApplied(snapshot());
    controller.activate("b");
    controller.activate("a");
    mirror.selectTab.mockClear();
    // A title changed before the gateway saw either; then b's activation, and a's.
    for (const active of ["a", "b", "b", "a"]) controller.handle(tabs(active));
    expect(controller.activeTab()).toBe("a");
    expect(mirror.selectTab).not.toHaveBeenCalled();
    // From here on the page's own switches are followed again.
    controller.handle(tabs("b"));
    expect(controller.activeTab()).toBe("b");
  });

  it("follows a woken tab's new id at once instead of waiting for the old one", () => {
    const { controller } = fixture();
    controller.snapshotApplied(snapshot());
    controller.activate("b");
    controller.handle({
      t: "tabs",
      tabs: ["a", "b2"].map((id) => ({ id, active: id === "b2", title: id, url: "" })),
    });
    expect(controller.activeTab()).toBe("b2");
  });

  it("uses pixel snapshots only for geometry and gates delayed input to the owning mode", () => {
    const { controller, mirror, host, sent } = fixture();
    controller.handle({ t: "mode", tab: "a", mode: "px" });
    mirror.handle.mockClear();
    controller.handle(snapshot("b"));
    controller.handle(snapshot("a", 900, 650));
    expect(host.inert).toBe(true);
    controller.handle(snapshot());
    expect(mirror.handle).not.toHaveBeenCalled();
    expect(sent().at(-1)).toEqual({ t: "view-ack", tab: "a", epoch: 2 });
    expect(controller.canInput("a", "px")).toBe(true);
    expect(controller.canInput("a", "dom")).toBe(false);

    controller.handle({ t: "mode", tab: "a", mode: "dom" });
    controller.handle(snapshot());
    expect(mirror.handle).toHaveBeenCalledExactlyOnceWith(snapshot());
  });

  it("reuses matching geometry after a DOM resume and renegotiates after a resize or fresh join", () => {
    const { controller, mirror, host, hello, send } = fixture();
    controller.snapshotApplied(snapshot());
    send.mockClear();
    controller.connectionChanged("closed", true);
    expect(controller.canInput("a", "dom")).toBe(false);
    expect(controller.resumeParam()).not.toBeNull();
    controller.connectionChanged("open", true);
    hello("driver", ["a"]);
    vi.runOnlyPendingTimers();
    expect(controller.canInput("a", "dom")).toBe(true);
    expect(mirror.connectionRestored).toHaveBeenLastCalledWith(true);
    expect(send).not.toHaveBeenCalled();

    controller.connectionChanged("closed", true);
    host.clientWidth = 900;
    controller.connectionChanged("open", true);
    hello("driver", ["a"]);
    expect(controller.canInput("a", "dom")).toBe(false);
    vi.runOnlyPendingTimers();
    expect(send).toHaveBeenCalledExactlyOnceWith({ t: "view", tab: "a", w: 900, h: 800, dpr: 1 });

    send.mockClear();
    controller.connectionChanged("closed", true);
    controller.connectionChanged("open", true);
    hello();
    vi.runOnlyPendingTimers();
    expect(mirror.connectionRestored).toHaveBeenLastCalledWith(false);
    expect(controller.canInput("a", "dom")).toBe(false);
    expect(send).toHaveBeenCalledExactlyOnceWith({ t: "view", tab: "a", w: 900, h: 800, dpr: 1 });
  });

  it("has input wait for the connection and the size, unless another viewer drives", () => {
    const { controller, hello } = fixture();
    expect(controller.inputGoes("a", "dom")).toBe("later");
    controller.snapshotApplied(snapshot());
    expect(controller.inputGoes("a", "dom")).toBe("now");
    expect(controller.inputGoes("b", "dom")).toBe("nowhere");
    expect(controller.inputGoes("a", "px")).toBe("nowhere");
    controller.connectionChanged("closed", true);
    expect(controller.isDriver()).toBe(true);
    expect(controller.inputGoes("a", "dom")).toBe("later");
    controller.connectionChanged("open", true);
    expect(controller.inputGoes("a", "dom")).toBe("later");
    hello("viewer", ["a"]);
    expect(controller.inputGoes("a", "dom")).toBe("nowhere");
    hello("driver", ["a"]);
    controller.connectionChanged("replaced", true);
    expect(controller.inputGoes("a", "dom")).toBe("nowhere");
  });

  it("sends no size, and takes no input, before the gateway greets again", () => {
    const { controller, host, send } = fixture();
    controller.snapshotApplied(snapshot());
    controller.connectionChanged("closed", true);
    send.mockClear();
    host.clientWidth = 900;
    controller.resized();
    controller.handle(tabs("b"));
    controller.handle(tabs("a"));
    vi.runOnlyPendingTimers();
    expect(send).not.toHaveBeenCalled();
    expect(controller.canInput("a", "dom")).toBe(false);
  });

  it("leaves the field being typed in its focus while the connection is lost, and no other page", () => {
    const { controller, host } = fixture();
    const lose = () => {
      controller.snapshotApplied(snapshot());
      expect(host.inert).toBe(false);
      controller.connectionChanged("closed", true);
      return host.inert;
    };
    expect(lose()).toBe(true);
    controller.connectionChanged("open", true);
    controller.handle({ t: "hello", viewerId: "me", role: "driver", sessionId: "fixture" });
    vi.runOnlyPendingTimers();
    // A field of the replay, on a desktop too.
    host.ownerDocument.activeElement = { tagName: "TEXTAREA", ownerDocument: {} };
    expect(lose()).toBe(false);
    // Too much waits: typing stops until the page takes input again.
    controller.stopTyping();
    expect(host.inert).toBe(true);
    controller.connectionChanged("open", true);
    controller.handle({
      t: "hello",
      viewerId: "me",
      role: "driver",
      sessionId: "fixture",
      resumed: ["a"],
    });
    expect(host.inert).toBe(false);
  });

  it("consumes the entry tab once and follows the server's current tab after reconnect", () => {
    const { controller, hello, send, sent } = fixture("b");
    expect(sent()[0]).toEqual({ t: "nav", tab: "b", action: "activate" });
    send.mockClear();
    controller.handle({ t: "mode", tab: "b", mode: "dom" });
    controller.connectionChanged("closed", true);
    controller.connectionChanged("open", true);
    hello("viewer");
    controller.handle(tabs("a"));
    vi.runOnlyPendingTimers();
    expect(controller.activeTab()).toBe("a");
    expect(controller.canInput("a", "dom")).toBe(false);
    expect(sent().some((m) => m.t === "nav" || m.t === "view")).toBe(false);
  });
});

describe("keyboard-driven resizes", () => {
  const view = { w: 390, h: 700, dpr: 3 };
  it("waits on a height-only change while a field has focus", () => {
    expect(defersViewport(view, { ...view, h: 380 }, true)).toBe(true);
  });
  it("applies it once nobody is typing, and any width or density change at once", () => {
    expect(defersViewport(view, { ...view, h: 380 }, false)).toBe(false);
    expect(defersViewport(view, { ...view, w: 700, h: 380 }, true)).toBe(false);
    expect(defersViewport(view, { ...view, dpr: 2, h: 380 }, true)).toBe(false);
    expect(defersViewport(undefined, { ...view, h: 380 }, true)).toBe(false);
  });
});

describe("editing on a phone", () => {
  const field = (tag: string, ownerDocument?: unknown) => ({
    tagName: tag.toUpperCase(),
    type: "text",
    disabled: false,
    readOnly: false,
    isContentEditable: false,
    ownerDocument,
  });
  const phone = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148";
  const phoneView = {
    devicePixelRatio: 1,
    navigator: { userAgent: phone },
    matchMedia: () => ({ matches: true }),
  };
  const page = (view: unknown) => {
    const doc: Record<string, unknown> = {
      defaultView: view,
      body: field("body"),
      activeElement: null,
    };
    const inside = new Set<unknown>();
    const host = { ownerDocument: doc, contains: (node: unknown) => inside.has(node) };
    return { doc, inside, host: host as unknown as HTMLElement };
  };

  it("counts a field in the mirror or in the replay's frame, and nothing else", () => {
    const { doc, inside, host } = page(phoneView);
    const own = field("textarea", doc);
    doc.activeElement = own;
    expect(editingIn(host)).toBe(false);
    inside.add(own);
    expect(editingIn(host)).toBe(true);
    doc.activeElement = field("input", {});
    expect(editingIn(host)).toBe(true);
    doc.activeElement = doc.body;
    expect(editingIn(host)).toBe(false);
  });

  it("is never editing on a desktop", () => {
    const { doc, host } = page({
      navigator: { userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/130" },
      matchMedia: () => ({ matches: false }),
    });
    doc.activeElement = field("textarea", {});
    expect(editingIn(host)).toBe(false);
  });

  it("defers the keyboard's height-only resize while a field of the replay has focus", () => {
    const { controller, host, send, hello } = fixture();
    controller.snapshotApplied(snapshot());
    expect(controller.canInput("a", "dom")).toBe(true);
    const doc = host.ownerDocument as Record<string, unknown>;
    Object.assign(doc, {
      defaultView: phoneView,
      body: field("body"),
      activeElement: field("textarea", {}),
    });
    Object.assign(host, { contains: () => false });
    send.mockClear();
    host.clientHeight = 450;
    controller.resized();
    vi.advanceTimersByTime(5_000);
    expect(send).not.toHaveBeenCalled();
    expect(controller.canInput("a", "dom")).toBe(true);
    expect(host.inert).toBe(false);
    // The connection is lost and comes back with the keyboard still up.
    controller.connectionChanged("closed", true);
    expect(host.inert).toBe(false);
    controller.connectionChanged("open", true);
    hello("driver", ["a"]);
    expect(controller.canInput("a", "dom")).toBe(true);
    vi.advanceTimersByTime(5_000);
    expect(send).not.toHaveBeenCalled();
    // The keyboard closes: the page already has this size, so there is nothing to report.
    host.clientHeight = 800;
    vi.advanceTimersByTime(2_000);
    expect(send).not.toHaveBeenCalled();
  });
});
