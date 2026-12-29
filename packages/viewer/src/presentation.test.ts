import { afterEach, describe, expect, it, vi } from "vitest";
import { EventType, type Down, type Up } from "@mirror/protocol";
import type { Mirror } from "./mirror";
import { BRIEF_LOSS_MS, createPresentation, defersViewport, editingIn } from "./presentation";
import type { ViewMode } from "./client-session";
import type { PxView, PxViewOptions } from "./pxview";

/** What is done to the page behind the picture, and with the picture itself, in order. */
const done = vi.hoisted((): string[] => []);
vi.mock("./px-behind", () => ({
  createBehind: () => ({
    lay: () => done.push("lay"),
    lift: () => done.push("lift"),
    leave: () => done.push("leave"),
    update: () => {},
  }),
}));
/** A picture that, left while it scrolls, still has a wheel for the page it showed. */
vi.mock("./pxview", () => ({
  createPxView({ send, onPaint }: Pick<PxViewOptions, "send" | "onPaint">): PxView {
    let shown: string | undefined;
    return {
      handle: (message) => message.t === "vid" && onPaint?.(),
      selectTab(tab) {
        if (shown !== undefined && shown !== tab) send(lastWheel(shown));
        shown = tab;
        done.push(`picture of ${tab}`);
      },
      getCanvas: () => null,
      cut: () => {},
      said: () => undefined,
      keyboard: () => null,
      copied: () => {},
      busy: () => false,
      resized: () => {},
      passScrolls: () => () => {},
      destroy: () => {},
    };
  },
}));
const lastWheel = (tab: string): Extract<Up, { t: "ptr" }> => ({
  ...{ t: "ptr", tab, kind: "wheel", nodeId: -1, rx: 0, ry: 0, vx: 1, vy: 1, dy: -90 },
  ...{ buttons: 0, mods: 0 },
});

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

function tabs(active: string, answered = 0, ids = ["a", "b"]): Extract<Down, { t: "tabs" }> {
  return {
    t: "tabs",
    tabs: ids.map((id) => ({ id, active: id === active, title: id, url: "" })),
    answered,
  };
}

function fixture(
  entryTab: string | null = null,
  entryMode: ViewMode | null = null,
  calm: (work: () => void) => void = (work) => work(),
) {
  vi.useFakeTimers();
  const host = {
    clientWidth: 1280,
    clientHeight: 800,
    inert: false,
    contains: () => false,
    ownerDocument: {
      defaultView: {
        devicePixelRatio: 1,
        setTimeout,
        clearTimeout,
        requestAnimationFrame: (callback: () => void) => setTimeout(callback, 16),
      },
      activeElement: null as unknown,
      hidden: false,
    },
  };
  const mirror = {
    handle: vi.fn(),
    reconcileEditable: vi.fn(),
    hidden: vi.fn(),
    connectionLost: vi.fn(),
    connectionRestored: vi.fn(),
    resumeCursor: vi.fn<Mirror["resumeCursor"]>(() => ({ tab: "a", epoch: 2, nextSeq: 4 })),
    heldCursors: vi.fn<Mirror["heldCursors"]>(() => []),
    selectTab: vi.fn(),
    getActiveTab: () => "a",
    getEpoch: vi.fn<Mirror["getEpoch"]>(() => 2),
    getIframe: vi.fn<Mirror["getIframe"]>(() => null),
    getReplayer: () => null,
    refreshViewportLayout: vi.fn(),
    resizeAhead: vi.fn(),
    keepTabs: vi.fn(),
    compositionEnded: vi.fn(),
    pictured: vi.fn(),
    wake: vi.fn(),
    teardown: vi.fn(),
  } satisfies Mirror;
  const send = vi.fn<(message: Up) => void>();
  const onLeaveTab = vi.fn<() => void>();
  const onInputReady = vi.fn<(ready: boolean) => void>();
  const onGone = vi.fn<() => void>();
  const onViewMode = vi.fn<(mode: "dom" | "px") => void>();
  const controller = createPresentation({
    host: host as unknown as HTMLElement,
    mirror,
    send,
    entryTab,
    entryMode: entryTab === null ? entryMode : "dom",
    preferredQuality: () => "balanced",
    onLeaveTab,
    onTab: vi.fn(),
    onTabMode: vi.fn(),
    onViewMode,
    onInputReady,
    pictureInput: send,
    onGone,
    onPaint: vi.fn(),
    onPlaced: vi.fn(),
    onReleased: vi.fn(),
    beforePress: () => false,
    onPasteFiles: () => undefined,
    typing: () => false,
    typed: () => () => true,
    onFields: vi.fn(),
    onFitted: vi.fn(),
    calm,
  });
  const hello = (role: "driver" | "viewer" = "driver", resumed?: string[]) =>
    controller.handle({ t: "hello", viewerId: "me", role, sessionId: "fixture", resumed });
  controller.connectionChanged("open", false);
  hello();
  controller.handle(tabs("a"));
  vi.advanceTimersByTime(1);
  const sent = () => send.mock.calls.map(([message]) => message);
  /** Clicks a tab, and returns the number the gateway answers that click with. */
  const click = (tab: string): number => {
    controller.activate(tab);
    const last = sent().at(-1)!;
    if (last.t !== "nav" || last.number === undefined) throw new Error("no numbered activation");
    return last.number;
  };
  return {
    host,
    mirror,
    controller,
    send,
    hello,
    sent,
    onLeaveTab,
    onInputReady,
    onGone,
    onViewMode,
    click,
  };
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

  it("gives the page the height the bars leave it at once, and tells of it once", () => {
    const { controller, host, mirror, send } = fixture();
    controller.snapshotApplied(snapshot());
    send.mockClear();
    host.clientHeight = 885;
    controller.barsMoved();
    // Laid out here before the page has it, and asked for without the wait of a dragged window.
    expect(mirror.resizeAhead).toHaveBeenCalledExactlyOnceWith(1280, 885);
    expect(send).toHaveBeenCalledExactlyOnceWith({ t: "view", tab: "a", w: 1280, h: 885, dpr: 1 });
    // Somebody types through it.
    expect(controller.canInput("a", "dom")).toBe(true);
    // The box's own report of the same change.
    controller.resized();
    vi.runOnlyPendingTimers();
    expect(send).toHaveBeenCalledTimes(1);
    controller.snapshotApplied(snapshot("a", 1280, 885));
    expect(controller.canInput("a", "dom")).toBe(true);
  });

  it("holds input to a picture until it has the height", () => {
    const { controller, host, mirror } = fixture();
    controller.snapshotApplied(snapshot());
    controller.handle({ t: "mode", tab: "a", mode: "px" });
    expect(controller.canInput("a", "px")).toBe(true);
    host.clientHeight = 885;
    controller.barsMoved();
    expect(mirror.resizeAhead).not.toHaveBeenCalled();
    expect(controller.canInput("a", "px")).toBe(false);
    controller.handle({ t: "view-ok", tab: "a", w: 1280, h: 885 });
    expect(controller.canInput("a", "px")).toBe(true);
  });

  it("does not lay a page out at a size it will not have", () => {
    const { controller, host, mirror, hello } = fixture();
    // Fitted into a larger window.
    controller.handle({
      t: "hello",
      viewerId: "me",
      role: "driver",
      sessionId: "fixture",
      viewportLimit: { width: 1000, height: 600 },
    });
    vi.runOnlyPendingTimers();
    host.clientHeight = 885;
    controller.barsMoved();
    // Somebody else's.
    hello("viewer");
    host.clientHeight = 800;
    controller.barsMoved();
    expect(mirror.resizeAhead).not.toHaveBeenCalled();
    expect(mirror.refreshViewportLayout).toHaveBeenCalled();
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

  it("goes on saying which mode was chosen as the tabs change, until the gateway says another", () => {
    const { controller, onViewMode } = fixture();
    controller.requestMode("px", "balanced");
    controller.handle({ t: "mode", tab: "a", mode: "px" });
    onViewMode.mockClear();
    controller.activate("b");
    expect(onViewMode).not.toHaveBeenCalled();
    controller.handle({ t: "mode", tab: "b", mode: "dom" });
    expect(onViewMode.mock.calls).toEqual([["dom"]]);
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
    controller.handle(tabs("a")); // From before the activation.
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

  it("types at once in the fields of a tab that is back in its picture, too", () => {
    const { controller } = fixture();
    for (const tab of ["a", "b"]) controller.handle({ t: "mode", tab, mode: "px" });
    controller.handle(snapshot());
    expect(controller.canInput("a", "dom")).toBe(true);
    controller.activate("b");
    expect(controller.canInput("b", "dom")).toBe(false);
    controller.activate("a");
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
      // Put to sleep: the page shown is a picture of one that has closed.
      ({ controller }) =>
        controller.handle({
          t: "tabs",
          tabs: tabs("b").tabs.map((tab) => (tab.id === "a" ? { ...tab, asleep: true } : tab)),
        }),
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

  it("stays where the last click went until a list answers it, then goes where that says", () => {
    const { controller, mirror, click } = fixture();
    controller.snapshotApplied(snapshot());
    const first = click("b");
    const last = click("a");
    mirror.selectTab.mockClear();
    // A title changed before the gateway saw either; then the answer to the first click, however
    // late, and a window the page opened before the gateway came to the second.
    controller.handle(tabs("a"));
    controller.handle(tabs("b", first));
    vi.advanceTimersByTime(10_000);
    controller.handle(tabs("w", first, ["a", "b", "w"]));
    expect(controller.activeTab()).toBe("a");
    expect(mirror.selectTab).not.toHaveBeenCalled();
    controller.handle(tabs("a", last));
    expect(controller.activeTab()).toBe("a");
    // From here on every list decides, with no click to answer.
    controller.handle(tabs("b", last));
    expect(controller.activeTab()).toBe("b");
  });

  it("follows the list that answers a click, whichever tab that names", () => {
    // Sent once, with no other list to follow: the tab woke under a new id; a window opened just
    // after the click, or after one on the tab already shown; the tab had closed.
    for (const [clicked, active, ids] of [
      ["b", "b2", ["a", "b2"]],
      ["b", "w", ["a", "b", "w"]],
      ["a", "w", ["a", "b", "w"]],
      ["b", "a", ["a"]],
    ] as const) {
      const { controller, click } = fixture();
      controller.snapshotApplied(snapshot());
      if (clicked === "b") click("a");
      const number = click(clicked);
      controller.handle(tabs(active, number, [...ids]));
      expect(controller.activeTab()).toBe(active);
    }
  });

  it("asks a new connection for the tab the last one did not answer for", () => {
    const { controller, click, hello, sent } = fixture();
    const number = click("b");
    controller.connectionChanged("closed", true);
    controller.connectionChanged("open", true);
    hello();
    const again = sent().at(-1)!;
    expect(again).toMatchObject({ t: "nav", tab: "b", action: "activate" });
    // The new connection's first list is from before that.
    controller.handle(tabs("a", number));
    expect(controller.activeTab()).toBe("b");
    controller.handle(tabs("b", again.t === "nav" ? again.number : undefined));
    expect(controller.activeTab()).toBe("b");

    // Answered, it is not asked for again: the page may have opened another tab since.
    controller.connectionChanged("closed", true);
    controller.connectionChanged("open", true);
    hello();
    controller.handle(tabs("a"));
    expect(controller.activeTab()).toBe("a");
    // A gateway from before the numbers is taken at its word.
    click("b");
    controller.handle({ t: "tabs", tabs: tabs("a").tabs });
    expect(controller.activeTab()).toBe("a");
  });

  describe("a connection lost for a moment", () => {
    const lost = () => {
      const f = fixture();
      f.controller.snapshotApplied(snapshot());
      f.onInputReady.mockClear();
      f.controller.connectionChanged("closed", true);
      f.controller.connectionChanged("connecting", true);
      return f;
    };

    it("changes nothing for whoever looks, and what is done meanwhile can wait", () => {
      const { controller, host, onInputReady, onGone, hello } = lost();
      vi.advanceTimersByTime(BRIEF_LOSS_MS - 1);
      expect(host.inert).toBe(false);
      expect(controller.canInput("a", "dom")).toBe(false);
      expect(controller.brieflyLost()).toBe(true);
      expect(controller.inputGoes("a", "dom")).toBe("later");
      expect(controller.inputGoes("b", "dom")).toBe("nowhere");
      expect(onInputReady).not.toHaveBeenCalled();
      controller.connectionChanged("open", true);
      hello("driver", ["a"]);
      expect(controller.canInput("a", "dom")).toBe(true);
      expect(controller.brieflyLost()).toBe(false);
      // What waited goes now.
      expect(onInputReady.mock.calls).toEqual([[true]]);
      vi.advanceTimersByTime(BRIEF_LOSS_MS);
      expect(onGone).not.toHaveBeenCalled();
      expect(host.inert).toBe(false);
    });

    it("is said once it has lasted", () => {
      const { controller, host, onInputReady, onGone, hello } = lost();
      vi.advanceTimersByTime(BRIEF_LOSS_MS);
      expect(host.inert).toBe(true);
      expect(onInputReady.mock.calls).toEqual([[false]]);
      expect(onGone).toHaveBeenCalledOnce();
      expect(controller.brieflyLost()).toBe(false);
      controller.connectionChanged("closed", true);
      expect(controller.brieflyLost()).toBe(false);
      controller.connectionChanged("open", true);
      hello("driver", ["a"]);
      expect(host.inert).toBe(false);
    });

    it("lasts from when the page is seen", () => {
      const f = fixture();
      f.controller.snapshotApplied(snapshot());
      f.host.ownerDocument.hidden = true;
      f.controller.connectionChanged("closed", true);
      vi.advanceTimersByTime(60 * 60_000);
      expect(f.onGone).not.toHaveBeenCalled();
      f.host.ownerDocument.hidden = false;
      f.controller.seen();
      f.controller.seen();
      vi.advanceTimersByTime(BRIEF_LOSS_MS - 1);
      expect(f.host.inert).toBe(false);
      vi.advanceTimersByTime(1);
      expect(f.onGone).toHaveBeenCalledOnce();
    });

    it("is no secret when another page took over", () => {
      const { controller, host } = lost();
      controller.connectionChanged("replaced", true);
      expect(controller.brieflyLost()).toBe(false);
      expect(host.inert).toBe(true);
      expect(controller.isDriver()).toBe(false);
    });

    it("goes unsaid too while the page in view is not usable yet, as after a switch", () => {
      const { controller, host, onInputReady, onGone, hello, click } = fixture();
      controller.snapshotApplied(snapshot());
      click("b");
      expect(host.inert).toBe(true);
      onInputReady.mockClear();
      controller.connectionChanged("closed", true);
      expect(controller.brieflyLost()).toBe(true);
      vi.advanceTimersByTime(BRIEF_LOSS_MS - 1);
      expect(onGone).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(onGone).toHaveBeenCalledOnce();
      expect(host.inert).toBe(true);
      expect(onInputReady).not.toHaveBeenCalled();
      // Without a connection there is none to lose.
      controller.connectionChanged("closed", true);
      expect(controller.brieflyLost()).toBe(false);
      controller.connectionChanged("open", true);
      hello();
      controller.connectionChanged("closed", true);
      expect(controller.brieflyLost()).toBe(true);
    });

    it("is said at once when the session's pages were closed", () => {
      const { controller, host, onInputReady } = fixture();
      controller.snapshotApplied(snapshot());
      onInputReady.mockClear();
      controller.connectionChanged("closed", true, "asleep");
      expect(controller.brieflyLost()).toBe(false);
      expect(controller.inputGoes("a", "dom")).toBe("later");
      expect(host.inert).toBe(true);
      expect(onInputReady.mock.calls).toEqual([[false]]);
      // Nor does the wait begin as the page comes on screen, or with the next try.
      controller.seen();
      controller.connectionChanged("connecting", true, "asleep");
      expect(controller.brieflyLost()).toBe(false);
    });
  });

  it("keeps the page behind its picture, and gates delayed input to the owning mode", () => {
    const { controller, mirror, host, sent } = fixture();
    controller.handle({ t: "mode", tab: "a", mode: "px" });
    expect(mirror.pictured).toHaveBeenLastCalledWith(true);
    mirror.handle.mockClear();
    controller.handle(snapshot("b"));
    controller.handle(snapshot("a", 900, 650));
    expect(host.inert).toBe(true);
    controller.handle(snapshot());
    expect(mirror.handle.mock.calls).toEqual([[snapshot("a", 900, 650)], [snapshot()]]);
    expect(sent().at(-1)).toEqual({ t: "view-ack", tab: "a", epoch: 2 });
    expect(controller.canInput("a", "px")).toBe(true);
    // Its text fields are seen through the picture.
    expect(controller.canInput("a", "dom")).toBe(true);

    controller.handle({ t: "mode", tab: "a", mode: "dom" });
    expect(mirror.pictured).toHaveBeenLastCalledWith(false);
    expect(controller.canInput("a", "px")).toBe(false);
  });

  it("puts the page together behind the picture it opens in once that is there", () => {
    const frame: Down = {
      t: "vid",
      tab: "a",
      seq: 1,
      key: true,
      w: 1,
      h: 1,
      data: new Uint8Array(),
    };
    const pages = ({ mirror }: ReturnType<typeof fixture>) =>
      mirror.handle.mock.calls.filter(([message]) => message.t === "snapshot").length;
    const open = () => {
      const f = fixture(null, "px");
      f.controller.handle(snapshot());
      return f;
    };
    const shown = open();
    shown.controller.handle({ t: "mode", tab: "a", mode: "px" });
    shown.controller.handle(frame);
    // Not before it is on the screen.
    expect(pages(shown)).toBe(0);
    vi.advanceTimersByTime(100);
    expect(pages(shown)).toBe(1);
    shown.controller.handle(snapshot());
    expect(pages(shown)).toBe(2);

    const never = open();
    vi.advanceTimersByTime(4_000);
    expect(pages(never)).toBe(1);
  });

  it("has the page of the tab in view under its picture, and no other", () => {
    const { controller, mirror, click } = fixture();
    const document = { querySelectorAll: () => [], adoptedStyleSheets: [] };
    mirror.getIframe.mockReturnValue({ contentDocument: document } as unknown as HTMLIFrameElement);
    expect(controller.copy()).toBe(document);
    // The page of the tab before stays in its place until that of the next one is here.
    mirror.getEpoch.mockImplementation((tab) => (tab === "a" ? 2 : undefined));
    click("b");
    expect(controller.copy()).toBeNull();
    mirror.getEpoch.mockReturnValue(2);
    expect(controller.copy()).toBe(document);
  });

  it("asks the next connection again for the mode the last one did not answer", () => {
    const { controller, hello, sent } = fixture();
    controller.snapshotApplied(snapshot());
    controller.requestMode("px", "balanced");
    controller.connectionChanged("closed", true);
    controller.connectionChanged("open", true);
    const before = sent().length;
    hello("driver", ["a"]);
    controller.handle(tabs("a"));
    const modes = sent()
      .slice(before)
      .filter((message) => message.t === "mode");
    expect(modes).toMatchObject([{ tab: "a", mode: "px" }]);
  });

  it("shows the picture of a chosen tab before anything is done to the page behind it", () => {
    const waiting: (() => void)[] = [];
    const { controller } = fixture(null, null, (work) => waiting.push(work));
    for (const tab of ["a", "b"]) controller.handle({ t: "mode", tab, mode: "px" });
    done.length = 0;
    controller.activate("b");
    // Nor is the page that is left laid out as it is without a picture: it stays behind one.
    expect(done).toEqual(["leave", "picture of b"]);
    waiting.splice(0).forEach((work) => work());
    expect(done.slice(2)).toEqual(["lay"]);
    controller.handle({ t: "mode", tab: "b", mode: "dom" });
    done.length = 0;
    controller.activate("a");
    controller.activate("b");
    // One that is seen again without its picture is as it was before it had one.
    expect(done).toEqual(["leave", "picture of a", "leave", "picture of b", "lift"]);
  });

  it("keeps a page that comes before its picture until that is seen, also after a switch", () => {
    const { controller, mirror } = fixture();
    for (const tab of ["a", "b"]) controller.handle({ t: "mode", tab, mode: "px" });
    controller.activate("b");
    mirror.handle.mockClear();
    const caughtUp = { t: "caught-up", tab: "b", epoch: 1, seq: 4 } as const;
    controller.handle(caughtUp);
    // The page that was kept of it goes on at once; a whole one takes this browser's time.
    expect(mirror.handle).toHaveBeenCalledExactlyOnceWith(caughtUp);
    controller.handle(snapshot("b"));
    controller.handle(caughtUp);
    expect(mirror.handle).toHaveBeenCalledTimes(1);
    controller.handle({
      ...{ t: "vid", tab: "b", seq: 1, key: true, w: 1, h: 1, data: new Uint8Array(1) },
    });
    vi.advanceTimersByTime(100);
    expect(mirror.handle.mock.calls.slice(1)).toEqual([[snapshot("b")], [caughtUp]]);
  });

  it("agrees on a size that the page takes while its first picture is awaited", () => {
    const { controller, mirror, sent } = fixture(null, "px");
    mirror.handle.mockClear();
    controller.handle(snapshot());
    controller.handle({ t: "mode", tab: "a", mode: "px" });
    expect(sent().at(-1)).toEqual({ t: "view-ack", tab: "a", epoch: 2 });
    expect(controller.canInput("a", "px")).toBe(true);
    expect(mirror.handle).not.toHaveBeenCalled();
  });

  it("drops what a page said while its picture was awaited with the connection", () => {
    const { controller, sent } = fixture();
    controller.requestMode("px", "balanced");
    controller.handle(snapshot());
    const before = sent().length;
    controller.connectionChanged("closed", false);
    expect(sent()).toHaveLength(before);
    expect(controller.canInput("a", "dom")).toBe(false);
  });

  it("lets a scroll that ends with its tab tell that page where it ends", () => {
    const { controller, click, sent } = fixture();
    controller.handle({ t: "mode", tab: "a", mode: "px" });
    controller.handle(snapshot());
    click("b");
    const messages = sent();
    const wheel = messages.findIndex((message) => message.t === "ptr");
    expect(messages[wheel]).toEqual(lastWheel("a"));
    // Before the page is left.
    expect(messages.findIndex((message) => message.t === "nav")).toBeGreaterThan(wheel);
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
      vi.advanceTimersByTime(BRIEF_LOSS_MS);
      return host.inert;
    };
    expect(lose()).toBe(true);
    controller.connectionChanged("open", true);
    controller.handle({ t: "hello", viewerId: "me", role: "driver", sessionId: "fixture" });
    vi.runOnlyPendingTimers();
    // A field of the replay, on a desktop too.
    host.ownerDocument.activeElement = { tagName: "TEXTAREA", ownerDocument: {} };
    expect(lose()).toBe(false);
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
    expect(sent()[0]).toMatchObject({ t: "nav", tab: "b", action: "activate" });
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
