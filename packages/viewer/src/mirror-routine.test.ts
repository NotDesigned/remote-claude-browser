import {
  REPLAY_CARET_RULES,
  REPLAY_CURSOR_PASSTHROUGH_RULE,
  REPLAY_THUMBNAIL_RULES,
} from "./replay-styles";
import type { eventWithTime } from "@mirror/protocol";
import { EventType, IncrementalSource, NATURAL_SIZE } from "@mirror/protocol";
import { afterEach, vi, describe, expect, it } from "vitest";

const fakeRrweb = vi.hoisted(() => {
  class FakeMediaElement {
    currentTime = 4.25;
    playbackRate = 1.5;
    volume = 0.4;
    muted = true;
    loop = true;
    playCalls = 0;
    pauseCalls = 0;
    mutedAtPlay: boolean[] = [];
    rejectPlay = false;
    throwPlay = false;

    constructor(public paused: boolean) {}

    play(): Promise<void> {
      this.playCalls += 1;
      this.mutedAtPlay.push(this.muted);
      if (this.throwPlay) throw new Error("synthetic synchronous autoplay rejection");
      if (this.rejectPlay) return Promise.reject(new Error("synthetic autoplay rejection"));
      this.paused = false;
      return Promise.resolve();
    }

    pause(): void {
      this.pauseCalls += 1;
      this.paused = true;
    }
  }

  class FakeReplayer {
    static instances: FakeReplayer[] = [];
    static throwNextAdd = false;
    static nextMediaElements: FakeMediaElement[] = [];
    static corruptMediaOnPause = false;
    readonly cursorStyle = {
      pointerEvents: "auto",
      priority: "",
      setProperty: (property: string, value: string, priority: string) => {
        if (property === "pointer-events") this.cursorStyle.pointerEvents = value;
        this.cursorStyle.priority = priority;
      },
    };
    readonly iframe: HTMLIFrameElement;
    readonly added: eventWithTime[] = [];
    /** What rrweb keeps of what it was given. */
    readonly service: { state: { context: { events: eventWithTime[] } } };
    readonly handlers = new Map<string, Set<() => void>>();
    readonly config: {
      insertStyleRules?: string[];
      blockClass?: string;
      pauseAnimation?: boolean;
      liveMode?: boolean;
      useVirtualDom?: boolean;
      plugins?: unknown[];
      UNSAFE_replayCanvas?: boolean;
    };
    readonly initialEvents: eventWithTime[];
    readonly mediaElements: FakeMediaElement[];
    readonly iframeAttributes = new Map<string, string>();
    /** Ordered trace of the sync-cast-to-live bridge so a "fix" cannot silently drop pause(). */
    readonly calls: string[] = [];
    /** The replay's nodes by recorder id (getMirror), for the editor catch-up. */
    readonly nodes = new Map<number, object>();
    destroyed = false;

    constructor(events: eventWithTime[], config: FakeReplayer["config"]) {
      this.config = config;
      this.initialEvents = events;
      this.service = { state: { context: { events: [...events] } } };
      this.mediaElements = FakeReplayer.nextMediaElements;
      FakeReplayer.nextMediaElements = [];
      const contentDocument = {
        close: vi.fn(),
        querySelectorAll: () => this.mediaElements,
        querySelector: () => null,
        activeElement: null,
        adoptedStyleSheets: [],
        defaultView: {
          CSSStyleSheet: class {
            replaceSync() {}
          },
        },
        documentElement: { scrollHeight: 0 },
      };
      this.iframe = {
        sandbox: ["allow-same-origin", "allow-scripts"],
        style: { pointerEvents: "none" },
        contentDocument,
        contentWindow: { document: contentDocument, scrollTo: vi.fn() },
        setAttribute: vi.fn((name: string, value: string) => {
          this.iframeAttributes.set(name, value);
        }),
        getAttribute: (name: string) => this.iframeAttributes.get(name) ?? null,
        parentElement: {
          querySelectorAll: () => [{ style: this.cursorStyle }],
        },
      } as unknown as HTMLIFrameElement;
      FakeReplayer.instances.push(this);
    }

    getMirror() {
      return {
        getNode: (id: number) => this.nodes.get(id) ?? null,
        getId: (node: object) => [...this.nodes].find(([, known]) => known === node)?.[0] ?? -1,
      };
    }

    on(event: string, handler: () => void) {
      const handlers = this.handlers.get(event) ?? new Set();
      handlers.add(handler);
      this.handlers.set(event, handlers);
      return this;
    }

    off(event: string, handler: () => void) {
      this.handlers.get(event)?.delete(handler);
      return this;
    }

    play() {
      this.calls.push("play");
      if (this.initialEvents.some((event) => event.type === EventType.FullSnapshot)) {
        for (const handler of [...(this.handlers.get("fullsnapshot-rebuilded") ?? [])]) handler();
      }
    }
    pause() {
      this.calls.push("pause");
      for (const media of this.mediaElements) {
        media.pause();
        if (FakeReplayer.corruptMediaOnPause) {
          media.currentTime = 0;
          media.playbackRate = 1;
          media.volume = 1;
          media.muted = false;
          media.loop = false;
        }
      }
    }
    startLive() {
      this.calls.push("startLive");
    }

    enableInteract() {
      this.iframe.setAttribute("scrolling", "auto");
      this.iframe.style.pointerEvents = "auto";
    }

    addEvent(event: eventWithTime) {
      if (FakeReplayer.throwNextAdd) {
        FakeReplayer.throwNextAdd = false;
        throw new Error("synthetic add failure");
      }
      this.added.push(event);
      this.service.state.context.events.push(event);
      if (event.type === EventType.FullSnapshot) {
        for (const handler of [...(this.handlers.get("fullsnapshot-rebuilded") ?? [])]) handler();
      }
    }

    destroy() {
      this.destroyed = true;
    }
  }

  return { FakeMediaElement, FakeReplayer };
});

vi.mock("@rrweb/replay", () => ({ Replayer: fakeRrweb.FakeReplayer }));
/** Whether a copy's stylesheets are on their way, and what is done once they are there. */
const sheets = vi.hoisted(() => ({ late: false, come: () => {} }));
vi.mock("./first-look", () => ({
  awaitStylesheets(_document: Document, shown: () => void) {
    sheets.come = shown;
    return sheets.late;
  },
}));

import { createMirror, RECONNECT_SNAPSHOT_WAIT_MS, SNAPSHOT_OVERDUE_MS } from "./mirror";
import { EDITABLE_PATCH_RETRY_MS, EDITABLE_PATCH_WAIT_MS } from "./mirror-editor";
import { EventPipeline } from "./pipeline";
import { RebuildRestoreHooks } from "./rebuild-restore";

class FakeElement {
  className = "";
  textContent = "";
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  clientWidth = 800;
  clientHeight = 600;
  readonly children: FakeElement[] = [];
  parent: FakeElement | null = null;
  removed = false;

  constructor(readonly ownerDocument: FakeDocument) {}

  replaceChildren(...children: FakeElement[]) {
    this.children.splice(0, this.children.length, ...children);
  }

  appendChild(child: FakeElement) {
    child.parent = this;
    this.children.push(child);
    return child;
  }

  setAttribute() {}

  remove() {
    this.removed = true;
    this.parent?.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = null;
  }
}

class FakeDocument {
  createElement() {
    return new FakeElement(this);
  }
}

function full(timestamp: number): eventWithTime {
  return { type: EventType.FullSnapshot, timestamp, data: {} } as eventWithTime;
}

function meta(timestamp: number, width: number, height: number): eventWithTime {
  return {
    type: EventType.Meta,
    timestamp,
    data: { href: "https://example.test/", width, height },
  } as eventWithTime;
}

function delta(timestamp: number): eventWithTime {
  return {
    type: EventType.IncrementalSnapshot,
    timestamp,
    data: { source: 3, id: 1, x: 0, y: 1 },
  } as eventWithTime;
}

describe("D10 recovery triggers", () => {
  it("keeps canvas command replay disabled with interactive CSP-protected frames", () => {
    const document = new FakeDocument();
    const mirror = createMirror({
      container: new FakeElement(document) as unknown as HTMLElement,
      pipeline: new EventPipeline(),
      requestResync: () => {},
    });
    mirror.handle({ t: "snapshot", tab: "T1", epoch: 1, seq: 1, data: [full(1000)] });
    const replayer = fakeRrweb.FakeReplayer.instances.at(-1)!;
    expect(replayer.config.UNSAFE_replayCanvas).toBe(true);
    mirror.handle({
      t: "delta",
      tab: "T1",
      epoch: 1,
      seq: 2,
      data: [
        {
          type: EventType.IncrementalSnapshot,
          timestamp: 1001,
          data: {
            source: IncrementalSource.CanvasMutation,
            id: 1,
            type: 0,
            property: "clearRect",
            args: [0, 0, 1, 1],
          },
        } as eventWithTime,
      ],
    });
    expect(replayer.added).toHaveLength(0);
    mirror.handle({ t: "delta", tab: "T1", epoch: 1, seq: 3, data: [delta(1002)] });
    expect(replayer.added).toHaveLength(1);
    mirror.teardown();
    fakeRrweb.FakeReplayer.instances.length = 0;
  });

  it("reports a resize of the page in view between snapshots", () => {
    const document = new FakeDocument();
    const resized = vi.fn();
    const mirror = createMirror({
      container: new FakeElement(document) as unknown as HTMLElement,
      pipeline: new EventPipeline(),
      requestResync: () => {},
      onViewportResized: resized,
    });
    mirror.handle({ t: "snapshot", tab: "T1", epoch: 1, seq: 1, data: [full(1000)] });
    mirror.handle({ t: "delta", tab: "T1", epoch: 1, seq: 2, data: [delta(1001)] });
    expect(resized).not.toHaveBeenCalled();
    mirror.handle({
      t: "delta",
      tab: "T1",
      epoch: 1,
      seq: 3,
      data: [
        {
          type: EventType.IncrementalSnapshot,
          timestamp: 1002,
          data: { source: IncrementalSource.ViewportResize, width: 1920, height: 993 },
        } as eventWithTime,
      ],
    });
    expect(resized).toHaveBeenCalledExactlyOnceWith("T1", { w: 1920, h: 993 });
    mirror.teardown();
    fakeRrweb.FakeReplayer.instances.length = 0;
  });

  it("says when pictures of the page get their size, over which more is kept in place", () => {
    const applying = vi.fn(() => () => {});
    const mirror = createMirror({
      container: new FakeElement(new FakeDocument()) as unknown as HTMLElement,
      pipeline: new EventPipeline(),
      requestResync: () => {},
      applying,
    });
    mirror.handle({ t: "snapshot", tab: "T1", epoch: 1, seq: 1, data: [full(1000)] });
    const attributes = (attributes: Record<string, string>, more = {}) =>
      ({
        type: EventType.IncrementalSnapshot,
        timestamp: 1001,
        data: {
          source: IncrementalSource.Mutation,
          adds: [],
          attributes: [{ id: 2, attributes }],
          ...more,
        },
      }) as unknown as eventWithTime;
    [
      delta(1001),
      attributes({ class: "a" }),
      attributes({ [NATURAL_SIZE]: "300 160" }),
      // The page says that it moves what is read for them.
      attributes({ [NATURAL_SIZE]: "300 160" }, { moves: true }),
    ].forEach((event, index) =>
      mirror.handle({ t: "delta", tab: "T1", epoch: 1, seq: index + 2, data: [event] }),
    );
    const replayer = fakeRrweb.FakeReplayer.instances.at(-1);
    expect(applying.mock.calls).toEqual([
      ["T1", replayer, undefined],
      ["T1", replayer, undefined],
      ["T1", replayer, "pictures"],
      ["T1", replayer, "moving pictures"],
    ]);
    mirror.teardown();
    fakeRrweb.FakeReplayer.instances.length = 0;
  });

  it("shows a large change part by part, and all of it before anything that says where it is", () => {
    const frames: (() => void)[] = [];
    const view = {
      requestAnimationFrame: (shown: () => void) => frames.push(shown),
      setTimeout: (run: () => void, ms: number) => void (ms === 0 && run()),
      clearTimeout: () => {},
    };
    const document = Object.assign(new FakeDocument(), { defaultView: view });
    const mirror = createMirror({
      container: new FakeElement(document) as unknown as HTMLElement,
      pipeline: new EventPipeline(),
      requestResync: () => {},
    });
    mirror.handle({ t: "snapshot", tab: "T1", epoch: 1, seq: 1, data: [full(1000)] });
    const { added } = fakeRrweb.FakeReplayer.instances.at(-1)!;
    const part = (seq: number, more: boolean) =>
      mirror.handle({
        t: "delta",
        tab: "T1",
        epoch: 1,
        seq,
        data: [
          {
            type: EventType.IncrementalSnapshot,
            timestamp: seq,
            data: {
              source: IncrementalSource.Mutation,
              attributes: [],
              adds: [],
              ...(more && { more: [] }),
            },
          } as unknown as eventWithTime,
        ],
      });
    for (const seq of [2, 3, 4]) part(seq, seq < 4);
    expect(added).toHaveLength(1);
    frames.shift()!();
    expect([added.length, mirror.resumeCursor()?.nextSeq]).toEqual([2, 4]);
    mirror.handle({ t: "caught-up", tab: "T1", epoch: 1, seq: 4 });
    expect(added).toHaveLength(3);
    // A page shown again says what it holds, and is not sent that once more.
    for (const seq of [5, 6, 7]) part(seq, seq < 7);
    mirror.hidden(true);
    mirror.hidden(false);
    expect(mirror.heldCursors()).toEqual([{ tab: "T1", epoch: 1, nextSeq: 8 }]);
    mirror.teardown();
    fakeRrweb.FakeReplayer.instances.length = 0;
  });

  it("keeps no large change in the replay once it is applied", () => {
    const mirror = createMirror({
      container: new FakeElement(new FakeDocument()) as unknown as HTMLElement,
      pipeline: new EventPipeline(),
      requestResync: () => {},
    });
    const snapshot = [meta(999, 800, 600), full(1000)];
    mirror.handle({ t: "snapshot", tab: "T1", epoch: 1, seq: 1, data: snapshot });
    const { service } = fakeRrweb.FakeReplayer.instances.at(-1)!;
    const change = (seq: number, nodes: number) => {
      const data = {
        source: IncrementalSource.Mutation,
        attributes: [],
        adds: Array.from({ length: nodes }, (_, id) => ({
          parentId: 1,
          nextId: null,
          node: { id },
        })),
      };
      const event = { type: EventType.IncrementalSnapshot, timestamp: 1_000 + seq, data };
      const events = [event] as unknown as eventWithTime[];
      mirror.handle({ t: "delta", tab: "T1", epoch: 1, seq, data: events });
    };
    change(2, 3);
    expect(service.state.context.events).toHaveLength(3);
    change(3, 2_000);
    expect(service.state.context.events).toEqual(snapshot);
    mirror.teardown();
    fakeRrweb.FakeReplayer.instances.length = 0;
  });

  describe("switching tabs", () => {
    function switching() {
      vi.useFakeTimers();
      fakeRrweb.FakeReplayer.instances.length = 0;
      const document = new FakeDocument();
      const container = new FakeElement(document);
      const requestResync = vi.fn();
      const mirror = createMirror({
        container: container as unknown as HTMLElement,
        pipeline: new EventPipeline(),
        requestResync,
      });
      mirror.handle({ t: "snapshot", tab: "T1", epoch: 5, seq: 1, data: [full(1000)] });
      return { container, mirror, requestResync };
    }
    afterEach(() => {
      vi.useRealTimers();
      fakeRrweb.FakeReplayer.instances.length = 0;
    });

    it("keeps the page in view, unusable, until the new tab's snapshot replaces it", () => {
      const { container, mirror, requestResync } = switching();
      const leaving = container.children[0] as unknown as { inert?: boolean };

      mirror.selectTab("T2");

      expect(mirror.getReplayer()).toBe(fakeRrweb.FakeReplayer.instances[0]);
      expect(leaving.inert).toBe(true);
      expect(container.dataset.switching).toBe("true");
      expect(requestResync).not.toHaveBeenCalled();

      // A lower epoch than the tab being left: epochs belong to their own tab.
      mirror.handle({ t: "resync", tab: "T2" });
      mirror.handle({ t: "snapshot", tab: "T2", epoch: 1, seq: 1, data: [full(1100)] });

      expect(fakeRrweb.FakeReplayer.instances).toHaveLength(2);
      expect(mirror.getReplayer()).toBe(fakeRrweb.FakeReplayer.instances[1]);
      expect(container.dataset.switching).toBeUndefined();
      vi.advanceTimersByTime(5_000);
      expect(requestResync).not.toHaveBeenCalled();
      mirror.teardown();
    });

    it("asks for a snapshot only when the gateway has not answered the switch", () => {
      const { container, mirror, requestResync } = switching();

      mirror.selectTab("T2");
      vi.advanceTimersByTime(1_499);
      expect(requestResync).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);

      expect(requestResync).toHaveBeenCalledExactlyOnceWith("T2", "tab selected");
      expect(mirror.getReplayer()).toBeNull();
      expect(container.dataset.switching).toBeUndefined();
      mirror.teardown();
    });

    it("waits without asking again when the snapshot is on its way", () => {
      const { container, mirror, requestResync } = switching();

      mirror.selectTab("T2");
      mirror.handle({ t: "resync", tab: "T2" });
      vi.advanceTimersByTime(1_500);

      expect(requestResync).not.toHaveBeenCalled();
      expect(container.dataset.mirrorState).toBe("waiting");
      mirror.teardown();
    });

    it("hands the page back when the person returns before anything arrived", () => {
      const { container, mirror, requestResync } = switching();
      const stage = container.children[0] as unknown as { inert?: boolean };

      mirror.selectTab("T2");
      mirror.selectTab("T1");

      expect(stage.inert).toBe(false);
      expect(container.dataset.switching).toBeUndefined();
      vi.advanceTimersByTime(5_000);
      expect(requestResync).not.toHaveBeenCalled();
      expect(mirror.getReplayer()).toBe(fakeRrweb.FakeReplayer.instances[0]);
      mirror.teardown();
    });

    it("keeps the page of the tab left out of use when the connection goes meanwhile", () => {
      const { container, mirror } = switching();
      const stage = container.children[0] as unknown as { inert?: boolean };
      expect([mirror.getEpoch("T1"), mirror.getEpoch("T2")]).toEqual([5, undefined]);

      mirror.selectTab("T2");
      // Each attempt to connect that fails says so again.
      mirror.connectionLost();
      mirror.connectionLost();

      expect(stage.inert).toBe(true);
      expect(mirror.getEpoch("T2")).toBeUndefined();
      mirror.selectTab("T1");
      expect(stage.inert).toBe(false);
      mirror.teardown();
    });

    it("does not carry the old tab's scroll position into the new one", () => {
      vi.useFakeTimers();
      const capture = vi.fn(() => ({}));
      const mirror = createMirror({
        container: new FakeElement(new FakeDocument()) as unknown as HTMLElement,
        pipeline: new EventPipeline(),
        requestResync: () => {},
        restoreHooks: { capture, restore: vi.fn() } as never,
      });
      mirror.handle({ t: "snapshot", tab: "T1", epoch: 1, seq: 1, data: [full(1000)] });

      mirror.handle({ t: "snapshot", tab: "T1", epoch: 2, seq: 2, data: [full(1050)] });
      expect(capture).toHaveBeenCalledOnce();

      mirror.selectTab("T2");
      mirror.handle({ t: "snapshot", tab: "T2", epoch: 1, seq: 1, data: [full(1100)] });
      expect(capture).toHaveBeenCalledOnce();
      mirror.teardown();
    });
  });

  describe("a page behind its picture", () => {
    /** A page of so many paragraphs. */
    const page = (paragraphs: number, epoch = 1, reason?: "nav") => {
      const element = (id: number, tagName: string, childNodes: unknown[] = []) => ({
        ...{ type: 2, id, tagName, attributes: {}, childNodes },
      });
      const body = Array.from({ length: paragraphs }, (_, at) =>
        element(10 + 2 * at, "p", [{ type: 3, id: 11 + 2 * at, textContent: String(at) }]),
      );
      const html = element(2, "html", [element(3, "head"), element(4, "body", body)]);
      const node = { type: 0, id: 1, childNodes: [html] };
      const data = { node, initialOffset: { left: 0, top: 0 } };
      return {
        ...{ t: "snapshot" as const, tab: "T1", epoch, seq: 1, ...(reason && { reason }) },
        data: [meta(1000, 400, 800), { type: EventType.FullSnapshot, timestamp: 1000, data }],
      } as unknown as Extract<
        Parameters<ReturnType<typeof createMirror>["handle"]>[0],
        { t: "snapshot" }
      >;
    };
    function behind() {
      fakeRrweb.FakeReplayer.instances.length = 0;
      const waiting: (() => void)[] = [];
      const container = new FakeElement(new FakeDocument());
      const applied = vi.fn();
      const styled = vi.fn();
      const mirror = createMirror({
        container: container as unknown as HTMLElement,
        pipeline: new EventPipeline(),
        requestResync: vi.fn(),
        onSnapshotApplied: applied,
        onStyled: styled,
        parkedTabs: 1,
        calm: (work) => waiting.push(work),
      });
      mirror.selectTab("T1");
      mirror.pictured(true);
      /** Nobody waits for the browser, as often as something is left to do. */
      const calm = (times = Infinity) => {
        let steps = 0;
        for (; waiting.length > 0 && steps < times; steps++) waiting.shift()!();
        return steps;
      };
      const added = () =>
        fakeRrweb.FakeReplayer.instances
          .at(-1)!
          .added.flatMap(({ data }) => (data as { adds?: { node: { id: number } }[] }).adds ?? [])
          .map(({ node }) => node.id);
      return { mirror, container, calm, added, applied, styled };
    }
    const built = () => fakeRrweb.FakeReplayer.instances;
    afterEach(() => void (built().length = 0));

    it("is put together only while nobody waits for the browser, a part at a time", () => {
      const { mirror, calm, added, applied } = behind();
      // No part is so fast that the next one is made in the same step.
      const clock = vi.spyOn(performance, "now");
      let at = 0;
      clock.mockImplementation(() => (at += 100));
      mirror.handle(page(300));
      mirror.handle({ t: "delta", tab: "T1", epoch: 1, seq: 2, data: [delta(1001)] });
      expect(built()).toHaveLength(0);
      calm(2);
      const some = added().length;
      expect(some).toBeGreaterThan(0);
      expect(some).toBeLessThan(200);
      expect(applied).not.toHaveBeenCalled();
      expect(mirror.getEpoch("T1")).toBeUndefined();
      calm();
      clock.mockRestore();
      expect(added()).toEqual(Array.from({ length: 600 }, (_, node) => 10 + node));
      expect(applied).toHaveBeenCalledOnce();
      // And what came for it meanwhile, once it is all there.
      expect(built()[0]!.added.at(-1)!.timestamp).toBe(1001);
      expect(mirror.resumeCursor()).toEqual({ tab: "T1", epoch: 1, nextSeq: 3 });
      mirror.teardown();
    });

    it("is there at once when its picture ends, and as one page when it has none", () => {
      const { mirror, calm, added, applied } = behind();
      mirror.handle(page(300));
      calm(1);
      mirror.pictured(false);
      expect(applied).toHaveBeenCalledOnce();
      expect(added()).toHaveLength(600);
      mirror.handle(page(300, 2, "nav"));
      expect(applied).toHaveBeenCalledTimes(2);
      expect(built()[1]!.added).toEqual([]);
      mirror.teardown();
    });

    it("is kept from sight without its stylesheets only when its picture has gone", () => {
      const { mirror, container, calm, styled } = behind();
      const stage = () => container.children.find(({ className }) => className === "mirror-stage")!;
      const status = () =>
        container.children.some(({ className }) => className === "mirror-status");
      sheets.late = true;
      mirror.handle(page(10));
      calm();
      // The picture is seen, with what the copy fills it in with as good as it is.
      expect([stage().dataset.unstyled, status()]).toEqual([undefined, false]);
      mirror.pictured(false);
      expect([stage().dataset.unstyled, status()]).toEqual(["", true]);
      mirror.pictured(true);
      expect([stage().dataset.unstyled, status()]).toEqual([undefined, false]);
      mirror.pictured(false);
      sheets.come();
      expect([stage().dataset.unstyled, status()]).toEqual([undefined, false]);
      // What of it is where is another matter then.
      expect(styled).toHaveBeenCalledOnce();
      sheets.late = false;
      mirror.teardown();
    });

    it("is given up for another tab, and for a newer page of its own", () => {
      const { mirror, container, calm, applied } = behind();
      mirror.handle(page(300));
      calm(2);
      mirror.handle(page(300, 2, "nav"));
      calm(3);
      expect(built().map(({ destroyed }) => destroyed)).toEqual([true, false]);
      mirror.selectTab("T2");
      calm();
      expect(built().map(({ destroyed }) => destroyed)).toEqual([true, true]);
      expect(applied).not.toHaveBeenCalled();
      expect(container.children.filter(({ className }) => className === "mirror-stage")).toEqual(
        [],
      );
      mirror.teardown();
    });

    it("leaves the one before in place until it is ready, unless that is another document", () => {
      const { mirror, calm } = behind();
      mirror.handle(page(10));
      calm();
      const first = mirror.getReplayer();
      expect(first).toBe(built()[0]);
      mirror.handle({ t: "resync", tab: "T1" });
      mirror.handle(page(300));
      calm(1);
      expect(mirror.getReplayer()).toBe(first);
      calm();
      expect(mirror.getReplayer()).toBe(built()[1]);
      mirror.handle(page(300, 2, "nav"));
      // Nothing typed into the one that has gone would get anywhere.
      expect(mirror.getReplayer()).toBeNull();
      calm();
      expect(mirror.getEpoch("T1")).toBe(2);
      mirror.teardown();
    });
  });

  describe("returning to a tab left behind", () => {
    function tabs(parkedTabs = 2) {
      /** A large message is on its way. */
      const link = { arriving: false };
      vi.useFakeTimers();
      fakeRrweb.FakeReplayer.instances.length = 0;
      const container = new FakeElement(new FakeDocument());
      const requestResync = vi.fn();
      const applied = vi.fn();
      const mirror = createMirror({
        container: container as unknown as HTMLElement,
        pipeline: new EventPipeline(),
        requestResync,
        arriving: () => link.arriving,
        onSnapshotApplied: applied,
        parkedTabs,
      });
      const open = (tab: string, epoch = 1, at = 1000) => {
        mirror.selectTab(tab);
        mirror.handle({ t: "resync", tab });
        mirror.handle({ t: "snapshot", tab, epoch, seq: 1, data: [full(at)] });
      };
      return { container, mirror, requestResync, applied, open, link };
    }
    const replayers = () => fakeRrweb.FakeReplayer.instances;
    afterEach(() => {
      vi.useRealTimers();
      fakeRrweb.FakeReplayer.instances.length = 0;
    });

    it("shows the page it kept at once, and applies only what it missed", () => {
      const { mirror, requestResync, applied, open } = tabs();
      open("T1");
      mirror.handle({ t: "delta", tab: "T1", epoch: 1, seq: 2, data: [delta(1001)] });
      open("T2");
      expect(replayers()).toHaveLength(2);

      mirror.selectTab("T1");

      // On screen before the gateway has said anything, with no rebuild.
      expect(mirror.getReplayer()).toBe(replayers()[0]);
      expect(replayers()).toHaveLength(2);

      applied.mockClear();
      // An older gateway answers with the snapshot where the page stands, then the deltas since,
      // repeating some the page already has.
      mirror.handle({ t: "resync", tab: "T1" });
      mirror.handle({
        t: "snapshot",
        tab: "T1",
        epoch: 1,
        seq: 2,
        data: [full(1000), delta(1001)],
      });
      mirror.handle({
        t: "delta",
        tab: "T1",
        epoch: 1,
        seq: 2,
        data: [delta(1001), delta(1002), delta(1003)],
      });

      expect(replayers()).toHaveLength(2);
      expect(replayers()[0]?.added.map((event) => event.timestamp)).toEqual([1001, 1002, 1003]);
      expect(applied).toHaveBeenCalledOnce();

      mirror.handle({ t: "delta", tab: "T1", epoch: 1, seq: 5, data: [delta(1004)] });
      expect(replayers()[0]?.added).toHaveLength(4);
      vi.advanceTimersByTime(5_000);
      expect(requestResync).not.toHaveBeenCalled();
      mirror.teardown();
    });

    it("rebuilds rather than keep a stale page when the catch-up's snapshot is ahead of it", () => {
      const { mirror, requestResync, open } = tabs();
      open("T1");
      mirror.handle({ t: "delta", tab: "T1", epoch: 1, seq: 2, data: [delta(1001)] });
      open("T2");
      mirror.selectTab("T1");
      // The gateway's catch-up: its snapshot carries the deltas since, and seq is the last of them.
      mirror.handle({ t: "resync", tab: "T1" });
      mirror.handle({
        t: "snapshot",
        tab: "T1",
        epoch: 1,
        seq: 4,
        data: [full(1000), delta(1001), delta(1002), delta(1003)],
      });
      // Not the page left behind at seq 2: a new replay of everything up to seq 4.
      expect(replayers()).toHaveLength(3);
      expect(mirror.resumeCursor()).toEqual({ tab: "T1", epoch: 1, nextSeq: 5 });
      mirror.handle({ t: "delta", tab: "T1", epoch: 1, seq: 5, data: [delta(1004)] });
      expect(replayers()[2]?.added.map((event) => event.timestamp)).toEqual([1004]);
      vi.advanceTimersByTime(5_000);
      expect(requestResync).not.toHaveBeenCalled();
      mirror.teardown();
    });

    it("confirms the page it kept when the catch-up's snapshot is exactly where it stands", () => {
      const { mirror, requestResync, open } = tabs();
      open("T1");
      mirror.handle({ t: "delta", tab: "T1", epoch: 1, seq: 2, data: [delta(1001)] });
      open("T2");
      mirror.selectTab("T1");
      mirror.handle({ t: "resync", tab: "T1" });
      mirror.handle({
        t: "snapshot",
        tab: "T1",
        epoch: 1,
        seq: 2,
        data: [full(1000), delta(1001)],
      });
      expect(replayers()).toHaveLength(2);
      expect(mirror.getReplayer()).toBe(replayers()[0]);
      mirror.handle({ t: "delta", tab: "T1", epoch: 1, seq: 3, data: [delta(1002)] });
      expect(replayers()[0]?.added.map((event) => event.timestamp)).toEqual([1001, 1002]);
      vi.advanceTimersByTime(5_000);
      expect(requestResync).not.toHaveBeenCalled();
      mirror.teardown();
    });

    it("catches a kept page up from its tail and caught-up, rebuilding nothing", () => {
      vi.useFakeTimers();
      fakeRrweb.FakeReplayer.instances.length = 0;
      const container = new FakeElement(new FakeDocument());
      const requestResync = vi.fn();
      const held: string[] = [];
      const mirror = createMirror({
        container: container as unknown as HTMLElement,
        pipeline: new EventPipeline(),
        requestResync,
        parkedTabs: 2,
        onHeldChange: (cursors) =>
          held.push(cursors.map((c) => `${c.tab}@${c.epoch}:${c.nextSeq}`).join(" ")),
      });
      const open = (tab: string) => {
        mirror.selectTab(tab);
        mirror.handle({ t: "resync", tab });
        mirror.handle({ t: "snapshot", tab, epoch: 1, seq: 1, data: [full(1000)] });
      };
      open("T1");
      mirror.handle({ t: "delta", tab: "T1", epoch: 1, seq: 2, data: [delta(1001)] });
      open("T2");
      held.length = 0;
      const stage = container.children[0] as unknown as { inert?: boolean };

      mirror.selectTab("T1");
      // What it holds is said before the switch goes out, with T1 where it was left.
      expect(held.at(-1)).toBe("T2@1:2 T1@1:3");
      // The tail it lacks, then caught-up.
      mirror.handle({
        t: "delta",
        tab: "T1",
        epoch: 1,
        seq: 3,
        data: [delta(1002), delta(1003)],
      });
      mirror.handle({ t: "caught-up", tab: "T1", epoch: 1, seq: 4 });

      expect(replayers()).toHaveLength(2);
      expect(mirror.getReplayer()).toBe(replayers()[0]);
      expect(replayers()[0]?.added.map((event) => event.timestamp)).toEqual([1001, 1002, 1003]);
      expect(stage.inert).toBe(false);
      expect(mirror.resumeCursor()).toEqual({ tab: "T1", epoch: 1, nextSeq: 5 });
      vi.advanceTimersByTime(10_000);
      expect(requestResync).not.toHaveBeenCalled();
      mirror.teardown();
    });

    it("asks for the tab when caught-up says the page is not where it stands", () => {
      const { mirror, requestResync, open } = tabs();
      open("T1");
      open("T2");
      mirror.selectTab("T1");
      mirror.handle({ t: "caught-up", tab: "T1", epoch: 1, seq: 7 });
      expect(requestResync).toHaveBeenCalledExactlyOnceWith("T1", "caught-up out of step");
      mirror.teardown();
    });

    it("asks for a snapshot when the gateway's answer brings none", () => {
      const { container, mirror, requestResync, open } = tabs();
      open("T1");
      open("T2");
      mirror.selectTab("T1");
      // A hub with no snapshot cached answers with the resync alone.
      mirror.handle({ t: "resync", tab: "T1" });
      expect(mirror.getReplayer()).toBe(replayers()[0]);
      vi.advanceTimersByTime(RECONNECT_SNAPSHOT_WAIT_MS);
      expect(requestResync).toHaveBeenCalledWith("T1", "catch-up without snapshot");

      mirror.handle({ t: "snapshot", tab: "T1", epoch: 2, seq: 1, data: [full(3000)] });
      expect(container.dataset.resyncPending).toBeUndefined();
      expect(mirror.resumeCursor()).toEqual({ tab: "T1", epoch: 2, nextSeq: 2 });
      mirror.teardown();
    });

    it("takes input before the gateway has answered, naming the page it is made on", () => {
      const { container, mirror, open } = tabs();
      open("T1");
      const stage = container.children[0] as unknown as { inert?: boolean };
      open("T2");
      expect(stage.inert).toBe(true);

      mirror.selectTab("T1");
      expect(stage.inert).toBe(false);
      expect(mirror.getEpoch("T1")).toBe(1);
      mirror.handle({ t: "resync", tab: "T1" });
      mirror.handle({ t: "snapshot", tab: "T1", epoch: 1, seq: 1, data: [full(1000)] });
      expect(stage.inert).toBe(false);
      mirror.teardown();
    });

    it("rebuilds when the page moved on while it was away", () => {
      const { mirror, open } = tabs();
      open("T1");
      open("T2");

      mirror.selectTab("T1");
      mirror.handle({ t: "resync", tab: "T1" });
      mirror.handle({ t: "snapshot", tab: "T1", epoch: 2, seq: 7, data: [full(2000)] });

      expect(replayers()).toHaveLength(3);
      expect(mirror.getReplayer()).toBe(replayers()[2]);
      mirror.teardown();
    });

    it("asks again about a silent tab switch, and goes by the snapshot", () => {
      const { mirror, requestResync, open } = tabs();
      open("T1");
      open("T2");

      mirror.selectTab("T1");
      vi.advanceTimersByTime(RECONNECT_SNAPSHOT_WAIT_MS);

      expect(requestResync).toHaveBeenCalledExactlyOnceWith("T1", "tab selected");
      mirror.handle({ t: "resync", tab: "T1" });
      mirror.handle({ t: "snapshot", tab: "T1", epoch: 1, seq: 7, data: [full(1000)] });
      expect(mirror.getReplayer()).toBe(replayers()[2]);
      expect(mirror.resumeCursor()).toEqual({ tab: "T1", epoch: 1, nextSeq: 8 });
      vi.advanceTimersByTime(60_000);
      expect(requestResync).toHaveBeenCalledOnce();
      mirror.teardown();
    });

    it("takes what it missed however late it comes, and is not rebuilt for having asked", () => {
      const { mirror, requestResync, open } = tabs();
      open("T1");
      mirror.hidden(true);
      mirror.hidden(false);
      vi.advanceTimersByTime(RECONNECT_SNAPSHOT_WAIT_MS);
      expect(requestResync).toHaveBeenCalledExactlyOnceWith("T1", "tab selected");
      // It stands where it stood: a connection lost now can go on from there.
      expect(mirror.resumeCursor()).toEqual({ tab: "T1", epoch: 1, nextSeq: 2 });

      mirror.handle({ t: "delta", tab: "T1", epoch: 1, seq: 2, data: [delta(1001), delta(1002)] });
      mirror.handle({ t: "caught-up", tab: "T1", epoch: 1, seq: 3 });
      // The answer to the question, which went out before that came.
      mirror.handle({ t: "resync", tab: "T1" });
      mirror.handle({ t: "delta", tab: "T1", epoch: 1, seq: 4, data: [delta(1003)] });
      mirror.handle({ t: "snapshot", tab: "T1", epoch: 1, seq: 4, data: [full(1000)] });
      mirror.handle({ t: "delta", tab: "T1", epoch: 1, seq: 5, data: [delta(1004)] });
      expect(replayers()).toHaveLength(1);
      expect(replayers()[0]?.added.map((event) => event.timestamp)).toEqual([
        1001, 1002, 1003, 1004,
      ]);
      vi.advanceTimersByTime(60_000);
      expect(requestResync).toHaveBeenCalledOnce();

      // That was the one: the next resync is the gateway's own, and starts the tab anew.
      mirror.handle({ t: "resync", tab: "T1" });
      expect(mirror.resumeCursor()).toBeNull();
      mirror.teardown();
    });

    it.each([
      ["what a page shown again missed", "tab selected", false],
      ["the snapshot its answer announced", "catch-up without snapshot", true],
    ])("does not ask for %s while it is arriving", (_, reason, answered) => {
      const { mirror, requestResync, open, link } = tabs();
      open("T1");
      mirror.hidden(true);
      mirror.hidden(false);
      if (answered) mirror.handle({ t: "resync", tab: "T1" });
      link.arriving = true;
      vi.advanceTimersByTime(60_000);
      expect(requestResync).not.toHaveBeenCalled();
      link.arriving = false;
      vi.advanceTimersByTime(1_000);
      expect(requestResync).toHaveBeenCalledExactlyOnceWith("T1", reason);
      mirror.teardown();
    });

    it("never moves a hidden page, which would reload its iframe", () => {
      const { container, mirror, open } = tabs();
      open("T1");
      const stage = container.children[0] as FakeElement;
      const replaced = vi.spyOn(container, "replaceChildren");
      open("T2");

      expect(stage.dataset.parked).toBe("true");
      expect(container.children).toContain(stage);
      expect(stage.removed).toBe(false);
      expect(replaced).not.toHaveBeenCalled();

      mirror.selectTab("T1");
      expect(stage.dataset.parked).toBeUndefined();
      expect(container.children).toContain(stage);
      mirror.teardown();
      expect(container.children).not.toContain(stage);
    });

    it("keeps only as many as it was told to, dropping the oldest", () => {
      const { mirror, open } = tabs(1);
      open("T1");
      open("T2");
      open("T3");

      expect(replayers()[0]?.destroyed).toBe(true);
      expect(replayers()[1]?.destroyed).toBe(false);
      mirror.teardown();
    });

    it("does not keep a page whose canvases and video cannot come back", () => {
      const { mirror, open } = tabs();
      open("T1");
      (
        replayers()[0]?.iframe.contentDocument as unknown as { querySelector: () => unknown }
      ).querySelector = () => ({});
      open("T2");

      expect(replayers()[0]?.destroyed).toBe(true);
      mirror.selectTab("T1");
      expect(mirror.getReplayer()).toBe(replayers()[1]);
      mirror.teardown();
    });

    it("lets go of the page of a tab that was closed, and keeps the others over a lost connection", () => {
      const { mirror, open } = tabs();
      open("T1");
      open("T2");
      open("T3");
      mirror.keepTabs(["T2", "T3"]);
      expect(replayers()[0]?.destroyed).toBe(true);
      expect(replayers()[1]?.destroyed).toBe(false);

      mirror.connectionLost();
      expect(replayers()[1]?.destroyed).toBe(false);
      mirror.selectTab("T2");
      expect(mirror.getReplayer()).toBe(replayers()[1]);
      mirror.teardown();
    });

    it("is what a page shown again on its own connection does: it stays, and gets what it missed", () => {
      const { mirror, requestResync, open } = tabs();
      open("T1");
      mirror.hidden(true);
      mirror.hidden(false);
      expect(mirror.getReplayer()).toBe(replayers()[0]);
      // What was still on its way as the page was hidden comes first, and once more in the tail.
      mirror.handle({ t: "delta", tab: "T1", epoch: 1, seq: 2, data: [delta(1001)] });
      mirror.handle({ t: "delta", tab: "T1", epoch: 1, seq: 2, data: [delta(1001), delta(1002)] });
      mirror.handle({ t: "caught-up", tab: "T1", epoch: 1, seq: 3 });
      expect(replayers()[0]?.added.map((event) => event.timestamp)).toEqual([1001, 1002]);
      expect(replayers()).toHaveLength(1);
      vi.advanceTimersByTime(5_000);
      expect(requestResync).not.toHaveBeenCalled();

      // Too much was missed: the page as it is now, built anew.
      mirror.hidden(true);
      mirror.hidden(false);
      mirror.handle({ t: "resync", tab: "T1" });
      mirror.handle({ t: "snapshot", tab: "T1", epoch: 1, seq: 9, data: [full(2000)] });
      expect(replayers()).toHaveLength(2);
      mirror.teardown();
    });
  });

  it("rebuilds the Replayer for a resync epoch and runs interaction restore hooks", () => {
    fakeRrweb.FakeReplayer.instances.length = 0;
    const document = new FakeDocument();
    const container = new FakeElement(document) as unknown as HTMLElement;
    let captures = 0;
    let restores = 0;
    const mirror = createMirror({
      container,
      pipeline: new EventPipeline(),
      restoreHooks: new RebuildRestoreHooks().use({
        capture() {
          captures += 1;
          return { typing: true };
        },
        restore(_iframe, state) {
          if (state.typing) restores += 1;
        },
      }),
      requestResync: () => {},
    });

    mirror.handle({
      t: "snapshot",
      tab: "T1",
      epoch: 1,
      seq: 1,
      reason: "nav",
      data: [full(1_000)],
    });
    const original = fakeRrweb.FakeReplayer.instances[0]!;
    expect(original.iframe.getAttribute("scrolling")).toBe("auto");
    expect(original.iframe.style.pointerEvents).toBe("auto");
    expect(original.config.insertStyleRules).toContain(REPLAY_CURSOR_PASSTHROUGH_RULE);
    // A page's own rr-block marks must not paint solid boxes in the replay.
    expect(original.config.blockClass).toBe("mirror-no-capture");
    expect(original.config.insertStyleRules).toEqual(
      expect.arrayContaining(REPLAY_THUMBNAIL_RULES),
    );
    // The replay's editor shows the browser's caret, not the page's drawn copy of its own.
    expect(original.config.insertStyleRules).toEqual(expect.arrayContaining(REPLAY_CARET_RULES));
    expect(original.cursorStyle).toMatchObject({ pointerEvents: "none", priority: "important" });

    mirror.handle({
      t: "snapshot",
      tab: "T1",
      epoch: 2,
      seq: 2,
      reason: "resync",
      data: [full(1_100)],
    });

    expect(fakeRrweb.FakeReplayer.instances).toHaveLength(2);
    expect(original.destroyed).toBe(true);
    expect(fakeRrweb.FakeReplayer.instances[1]!.initialEvents).toEqual([full(1_100)]);
    expect(captures).toBe(1);
    expect(restores).toBe(1);
  });

  it("disables rrweb pauseAnimation so CSS entrance animations stay live, keeping the cast-to-live order", () => {
    // Regression guard for the blank-SPA bug: rrweb's default pauseAnimation freezes CSS
    // animations (opacity 0->1 reveals) at their 0% keyframe, and the fix must NOT be a
    // deletion of the load-bearing pause() (that would strand the machine out of `live` and
    // drop the server-clock jitter baseline). Assert both halves.
    fakeRrweb.FakeReplayer.instances.length = 0;
    const document = new FakeDocument();
    const container = new FakeElement(document) as unknown as HTMLElement;
    const mirror = createMirror({
      container,
      pipeline: new EventPipeline(),
      requestResync: () => {},
    });

    mirror.handle({
      t: "snapshot",
      tab: "T1",
      epoch: 1,
      seq: 1,
      reason: "nav",
      data: [meta(1_000, 800, 600), full(1_001)],
    });

    const replayer = fakeRrweb.FakeReplayer.instances[0]!;
    expect(replayer.config.pauseAnimation).toBe(false);
    expect(replayer.config.liveMode).toBe(true);
    expect(replayer.calls).toEqual(["play", "pause", "startLive"]);
  });

  it("restores recorded playback state after startLive and absorbs rejected autoplay", async () => {
    fakeRrweb.FakeReplayer.instances.length = 0;
    fakeRrweb.FakeReplayer.corruptMediaOnPause = true;
    const playing = new fakeRrweb.FakeMediaElement(false);
    playing.rejectPlay = true;
    const synchronouslyBlocked = new fakeRrweb.FakeMediaElement(false);
    synchronouslyBlocked.throwPlay = true;
    fakeRrweb.FakeReplayer.nextMediaElements = [playing, synchronouslyBlocked];
    const document = new FakeDocument();
    const container = new FakeElement(document) as unknown as HTMLElement;
    const mirror = createMirror({
      container,
      pipeline: new EventPipeline(),
      requestResync: () => {},
    });

    mirror.handle({
      t: "snapshot",
      tab: "T1",
      epoch: 1,
      seq: 1,
      reason: "nav",
      data: [full(1_000)],
    });
    await Promise.resolve();

    expect(fakeRrweb.FakeReplayer.instances[0]!.calls).toEqual(["play", "pause", "startLive"]);
    expect(playing).toMatchObject({
      currentTime: 4.25,
      playbackRate: 1.5,
      volume: 0.4,
      muted: true,
      loop: true,
      pauseCalls: 1,
      playCalls: 1,
      mutedAtPlay: [true],
    });
    expect(synchronouslyBlocked).toMatchObject({ playCalls: 1, mutedAtPlay: [true] });
    expect((container as unknown as FakeElement).dataset.mirrorState).toBe("live");
    fakeRrweb.FakeReplayer.corruptMediaOnPause = false;
  });

  it("does not restart media left paused by a buffered media-interaction delta", () => {
    fakeRrweb.FakeReplayer.instances.length = 0;
    const paused = new fakeRrweb.FakeMediaElement(true);
    fakeRrweb.FakeReplayer.nextMediaElements = [paused];
    const document = new FakeDocument();
    const container = new FakeElement(document) as unknown as HTMLElement;
    const mirror = createMirror({
      container,
      pipeline: new EventPipeline(),
      requestResync: () => {},
    });

    mirror.handle({
      t: "snapshot",
      tab: "T1",
      epoch: 1,
      seq: 2,
      reason: "resync",
      data: [full(1_000), delta(1_001)],
    });

    expect(paused.paused).toBe(true);
    expect(paused.pauseCalls).toBe(1);
    expect(paused.playCalls).toBe(0);
  });

  it.each(["nav", "viewport", "resync"] as const)(
    "resumes full-snapshot media after a %s rebuild",
    (reason) => {
      fakeRrweb.FakeReplayer.instances.length = 0;
      const first = new fakeRrweb.FakeMediaElement(false);
      fakeRrweb.FakeReplayer.nextMediaElements = [first];
      const document = new FakeDocument();
      const container = new FakeElement(document) as unknown as HTMLElement;
      const mirror = createMirror({
        container,
        pipeline: new EventPipeline(),
        requestResync: () => {},
      });
      mirror.handle({
        t: "snapshot",
        tab: "T1",
        epoch: 1,
        seq: 1,
        reason: "nav",
        data: [full(1_000)],
      });

      const rebuiltMedia = new fakeRrweb.FakeMediaElement(false);
      fakeRrweb.FakeReplayer.nextMediaElements = [rebuiltMedia];
      mirror.handle({ t: "resync", tab: "T1" });
      mirror.handle({
        t: "snapshot",
        tab: "T1",
        epoch: reason === "resync" ? 1 : 2,
        seq: 2,
        reason,
        data: [full(1_100)],
      });

      expect(first.playCalls).toBe(1);
      expect(rebuiltMedia.playCalls).toBe(1);
      expect(rebuiltMedia.paused).toBe(false);
    },
  );

  it.each(["nav", "viewport", "resync"] as const)(
    "rebuilds on every gateway %s epoch bump",
    (reason) => {
      fakeRrweb.FakeReplayer.instances.length = 0;
      const document = new FakeDocument();
      const container = new FakeElement(document) as unknown as HTMLElement;
      const mirror = createMirror({
        container,
        pipeline: new EventPipeline(),
        requestResync: () => {},
      });
      mirror.handle({
        t: "snapshot",
        tab: "T1",
        epoch: 1,
        seq: 1,
        reason: "nav",
        data: [full(1_000)],
      });
      const previous = fakeRrweb.FakeReplayer.instances[0]!;
      expect(previous.iframe.getAttribute("scrolling")).toBe("auto");
      mirror.handle({
        t: "snapshot",
        tab: "T1",
        epoch: 2,
        seq: 2,
        reason,
        data: [full(1_100)],
      });
      expect(fakeRrweb.FakeReplayer.instances).toHaveLength(2);
      expect(previous.destroyed).toBe(true);
      const rebuilt = fakeRrweb.FakeReplayer.instances[1]!;
      expect(rebuilt.iframe.getAttribute("scrolling")).toBe("auto");
      expect(mirror.getReplayer()).toBe(rebuilt);
    },
  );

  it("detects a seq gap, keeps the last good iframe visible, and rebuilds a same-epoch resync", () => {
    fakeRrweb.FakeReplayer.instances.length = 0;
    const document = new FakeDocument();
    const rawContainer = new FakeElement(document);
    const requests: string[] = [];
    const mirror = createMirror({
      container: rawContainer as unknown as HTMLElement,
      pipeline: new EventPipeline(),
      requestResync: (_tab, reason) => requests.push(reason),
    });
    mirror.handle({
      t: "snapshot",
      tab: "T1",
      epoch: 1,
      seq: 1,
      reason: "nav",
      data: [full(1_000)],
    });
    const previous = fakeRrweb.FakeReplayer.instances[0]!;

    mirror.handle({ t: "delta", tab: "T1", epoch: 1, seq: 3, data: [delta(1_001)] });
    expect(requests).toEqual(["seq gap: expected 2, got 3"]);
    expect(mirror.getReplayer()).toBe(previous);
    expect(previous.destroyed).toBe(false);
    expect(rawContainer.dataset).toMatchObject({ mirrorState: "live", resyncPending: "true" });

    // A transport reconnect cannot shorten DOM recovery to a delta-only resume.
    mirror.connectionLost();
    expect(mirror.resumeCursor()).toBeNull();
    mirror.connectionRestored();
    // The join payload that follows a reconnect brings its own snapshot.
    expect(requests).toEqual(["seq gap: expected 2, got 3"]);
    expect(rawContainer.dataset.resyncPending).toBe("true");
    mirror.handle({ t: "resync", tab: "T1" });
    mirror.handle({
      t: "snapshot",
      tab: "T1",
      epoch: 1,
      seq: 3,
      reason: "resync",
      data: [full(1_002)],
    });
    expect(previous.destroyed).toBe(true);
    expect(fakeRrweb.FakeReplayer.instances).toHaveLength(2);
    expect(rawContainer.dataset.resyncPending).toBeUndefined();
    expect(rawContainer.dataset.mirrorState).toBe("live");
  });

  it("turns a replayer.addEvent exception into a resync without blanking the mirror", () => {
    fakeRrweb.FakeReplayer.instances.length = 0;
    const document = new FakeDocument();
    const rawContainer = new FakeElement(document);
    const requests: string[] = [];
    const mirror = createMirror({
      container: rawContainer as unknown as HTMLElement,
      pipeline: new EventPipeline(),
      requestResync: (_tab, reason) => requests.push(reason),
    });
    mirror.handle({
      t: "snapshot",
      tab: "T1",
      epoch: 1,
      seq: 1,
      reason: "nav",
      data: [full(1_000)],
    });
    const previous = fakeRrweb.FakeReplayer.instances[0]!;
    fakeRrweb.FakeReplayer.throwNextAdd = true;
    mirror.handle({ t: "delta", tab: "T1", epoch: 1, seq: 2, data: [delta(1_001)] });

    expect(requests).toEqual(["replayer.addEvent: synthetic add failure"]);
    expect(mirror.getReplayer()).toBe(previous);
    expect(previous.destroyed).toBe(false);
    expect(rawContainer.dataset.mirrorState).toBe("live");
  });

  it("keeps the mirror visible across a socket drop and asks for a snapshot only if the join brings none", () => {
    vi.useFakeTimers();
    fakeRrweb.FakeReplayer.instances.length = 0;
    const document = new FakeDocument();
    const rawContainer = new FakeElement(document);
    const requests: string[] = [];
    const mirror = createMirror({
      container: rawContainer as unknown as HTMLElement,
      pipeline: new EventPipeline(),
      requestResync: (_tab, reason) => requests.push(reason),
    });
    mirror.handle({
      t: "snapshot",
      tab: "T1",
      epoch: 1,
      seq: 1,
      reason: "nav",
      data: [full(1_000)],
    });
    const previous = mirror.getReplayer();
    mirror.connectionLost();
    expect(mirror.getReplayer()).toBe(previous);
    expect(rawContainer.dataset).toMatchObject({ mirrorState: "live", connectionStale: "true" });
    mirror.connectionRestored();
    expect(requests).toEqual([]);
    expect(rawContainer.dataset.connectionStale).toBeUndefined();
    vi.advanceTimersByTime(RECONNECT_SNAPSHOT_WAIT_MS);
    expect(requests).toEqual(["ws reconnect"]);
    vi.useRealTimers();
  });

  it("does not ask again for a snapshot that is arriving", () => {
    vi.useFakeTimers();
    fakeRrweb.FakeReplayer.instances.length = 0;
    const requests: string[] = [];
    let arriving = false;
    const mirror = createMirror({
      container: new FakeElement(new FakeDocument()) as unknown as HTMLElement,
      pipeline: new EventPipeline(),
      requestResync: (_tab, reason) => requests.push(reason),
      arriving: () => arriving,
    });
    mirror.handle({ t: "snapshot", tab: "T1", epoch: 1, seq: 1, data: [full(1_000)] });
    mirror.connectionLost();
    mirror.connectionRestored();
    arriving = true;
    vi.advanceTimersByTime(60_000);
    expect(requests).toEqual([]);
    mirror.handle({ t: "snapshot", tab: "T1", epoch: 2, seq: 1, data: [full(2_000)] });
    arriving = false;
    vi.advanceTimersByTime(60_000);
    expect(requests).toEqual([]);
    mirror.teardown();
    vi.useRealTimers();
  });

  it("asks again for a snapshot that does not come", () => {
    vi.useFakeTimers();
    fakeRrweb.FakeReplayer.instances.length = 0;
    const requests: string[] = [];
    const mirror = createMirror({
      container: new FakeElement(new FakeDocument()) as unknown as HTMLElement,
      pipeline: new EventPipeline(),
      requestResync: (_tab, reason) => requests.push(reason),
    });
    mirror.handle({ t: "snapshot", tab: "T1", epoch: 1, seq: 1, data: [full(1_000)] });
    mirror.handle({ t: "delta", tab: "T1", epoch: 1, seq: 5, data: [delta(1_001)] });
    expect(requests).toEqual(["seq gap: expected 2, got 5"]);
    // The request was lost: without another the page would wait for good.
    vi.advanceTimersByTime(SNAPSHOT_OVERDUE_MS);
    expect(requests).toEqual(["seq gap: expected 2, got 5", "snapshot overdue"]);
    vi.advanceTimersByTime(SNAPSHOT_OVERDUE_MS);
    expect(requests).toHaveLength(3);

    mirror.handle({ t: "snapshot", tab: "T1", epoch: 1, seq: 9, data: [full(2_000)] });
    vi.advanceTimersByTime(SNAPSHOT_OVERDUE_MS * 3);
    expect(requests).toHaveLength(3);
    mirror.teardown();
    vi.useRealTimers();
  });

  it("asks again, once connected, for a snapshot asked for while connecting", () => {
    fakeRrweb.FakeReplayer.instances.length = 0;
    const requests: string[] = [];
    const mirror = createMirror({
      container: new FakeElement(new FakeDocument()) as unknown as HTMLElement,
      pipeline: new EventPipeline(),
      requestResync: (_tab, reason) => requests.push(reason),
    });
    mirror.handle({ t: "snapshot", tab: "T1", epoch: 1, seq: 1, data: [full(1_000)] });
    mirror.connectionLost();
    mirror.reconcileEditable("echo reconcile");
    mirror.connectionRestored(true);
    expect(requests).toEqual(["echo reconcile", "ws reconnect"]);
    mirror.teardown();
  });

  it("rebuilds once, from the join payload, after a reconnect that did not resume", () => {
    vi.useFakeTimers();
    fakeRrweb.FakeReplayer.instances.length = 0;
    const document = new FakeDocument();
    const requests: string[] = [];
    const mirror = createMirror({
      container: new FakeElement(document) as unknown as HTMLElement,
      pipeline: new EventPipeline(),
      requestResync: (_tab, reason) => requests.push(reason),
    });
    mirror.handle({ t: "snapshot", tab: "T1", epoch: 7, seq: 1, data: [full(1_000)] });
    mirror.handle({ t: "delta", tab: "T1", epoch: 7, seq: 2, data: [delta(1_001)] });
    mirror.connectionLost();
    mirror.connectionRestored(false);
    // The join payload: resync, the hub's cached snapshot, its buffered deltas.
    mirror.handle({ t: "resync", tab: "T1" });
    mirror.handle({ t: "snapshot", tab: "T1", epoch: 7, seq: 1, data: [full(1_000)] });
    mirror.handle({ t: "delta", tab: "T1", epoch: 7, seq: 2, data: [delta(1_001)] });
    vi.advanceTimersByTime(RECONNECT_SNAPSHOT_WAIT_MS * 2);
    expect(requests).toEqual([]);
    expect(fakeRrweb.FakeReplayer.instances).toHaveLength(2);
    expect(mirror.resumeCursor()).toEqual({ tab: "T1", epoch: 7, nextSeq: 3 });
    mirror.teardown();
    vi.useRealTimers();
  });

  it("rebuilds for a lower epoch: a tab attached again starts a new hub", () => {
    fakeRrweb.FakeReplayer.instances.length = 0;
    const document = new FakeDocument();
    const mirror = createMirror({
      container: new FakeElement(document) as unknown as HTMLElement,
      pipeline: new EventPipeline(),
      requestResync: () => {},
    });
    mirror.handle({ t: "snapshot", tab: "T1", epoch: 9, seq: 40, data: [full(1_000)] });
    mirror.handle({
      t: "snapshot",
      tab: "T1",
      epoch: 1,
      seq: 1,
      reason: "nav",
      data: [full(2_000)],
    });
    expect(fakeRrweb.FakeReplayer.instances).toHaveLength(2);
    expect(mirror.resumeCursor()).toEqual({ tab: "T1", epoch: 1, nextSeq: 2 });
    mirror.teardown();
  });

  it("renews iframe interaction listeners after a routine document rebuild", () => {
    fakeRrweb.FakeReplayer.instances.length = 0;
    const document = new FakeDocument();
    const container = new FakeElement(document) as unknown as HTMLElement;
    let attached = 0;
    let detached = 0;
    const mirror = createMirror({
      container,
      pipeline: new EventPipeline(),
      attachInteraction() {
        attached += 1;
        return () => {
          detached += 1;
        };
      },
      requestResync: () => {},
    });

    mirror.handle({
      t: "snapshot",
      tab: "T1",
      epoch: 1,
      seq: 1,
      reason: "nav",
      data: [full(1_000)],
    });
    mirror.handle({
      t: "snapshot",
      tab: "T1",
      epoch: 2,
      seq: 2,
      reason: "resync",
      data: [full(1_100)],
    });

    expect({ attached, detached }).toEqual({ attached: 2, detached: 1 });
  });

  it("keeps a plain page's DOM cursor and media discovery plugin across reconnects", () => {
    const document = new FakeDocument();
    const requestResync = vi.fn();
    const dispose = vi.fn();
    const mirror = createMirror({
      container: new FakeElement(document) as unknown as HTMLElement,
      pipeline: new EventPipeline(),
      requestResync,
      rtc: {
        createLane: () => "plain-page",
        send: vi.fn(),
        create: () => ({
          replayPlugin: {},
          receive: () => true,
          dispose,
          isLive: () => false,
        }),
      },
    });
    mirror.handle({ t: "snapshot", tab: "T1", epoch: 1, seq: 1, data: [full(1_000)] });
    const previous = mirror.getReplayer();
    mirror.connectionLost();
    expect(mirror.resumeCursor()).toEqual({ tab: "T1", epoch: 1, nextSeq: 2 });
    mirror.connectionRestored(true);
    expect(requestResync).not.toHaveBeenCalled();
    expect(mirror.getReplayer()).toBe(previous);
    expect(dispose).not.toHaveBeenCalled();
    mirror.handle({ t: "delta", tab: "T1", epoch: 1, seq: 2, data: [delta(1_001)] });
    expect(mirror.resumeCursor()?.nextSeq).toBe(3);
    mirror.teardown();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("scopes RTC to each replay and rebuilds media after reconnect instead of resuming DOM alone", () => {
    fakeRrweb.FakeReplayer.instances.length = 0;
    const document = new FakeDocument();
    const container = new FakeElement(document) as unknown as HTMLElement;
    const requestResync = vi.fn();
    const sent: Array<{ tab: string; lane: string; payload: unknown }> = [];
    const controllers: Array<{
      replayPlugin: { name: string };
      receive: ReturnType<typeof vi.fn>;
      dispose: ReturnType<typeof vi.fn>;
      isLive: ReturnType<typeof vi.fn>;
    }> = [];
    let lane = 0;
    const mirror = createMirror({
      container,
      pipeline: new EventPipeline(),
      requestResync,
      rtc: {
        createLane: () => `lane-${++lane}`,
        send: (tab, rtcLane, payload) => sent.push({ tab, lane: rtcLane, payload }),
        create: ({ send }) => {
          send({ type: "video", id: 12 });
          const controller = {
            replayPlugin: { name: `plugin-${lane}` },
            receive: vi.fn(() => true),
            dispose: vi.fn(),
            isLive: vi.fn(() => false),
          };
          controllers.push(controller);
          return controller as never;
        },
      },
    });

    mirror.handle({
      t: "snapshot",
      tab: "T1",
      epoch: 1,
      seq: 1,
      reason: "nav",
      data: [full(1_000)],
    });
    expect(fakeRrweb.FakeReplayer.instances[0]?.config.plugins).toEqual([
      expect.objectContaining({ onBuild: expect.any(Function) }),
      expect.objectContaining({ onBuild: expect.any(Function) }),
      expect.objectContaining({ onBuild: expect.any(Function), settle: expect.any(Function) }),
      expect.objectContaining({ onBuild: expect.any(Function), settle: expect.any(Function) }),
      expect.objectContaining({ handler: expect.any(Function) }),
      expect.objectContaining({ handler: expect.any(Function) }),
      controllers[0]?.replayPlugin,
    ]);
    mirror.handle({
      t: "rtc-sig",
      tab: "T1",
      lane: "stale-lane",
      from: "agent",
      payload: { type: "signal", signal: {} },
    });
    mirror.handle({
      t: "rtc-sig",
      tab: "T1",
      lane: "lane-1",
      from: "agent",
      payload: { type: "signal", signal: { sdp: "offer" } },
    });
    expect(controllers[0]?.receive).toHaveBeenCalledOnce();

    mirror.handle({
      t: "snapshot",
      tab: "T1",
      epoch: 2,
      seq: 2,
      reason: "nav",
      data: [full(1_100)],
    });
    expect(controllers[0]?.dispose).toHaveBeenCalledOnce();
    expect(sent).toContainEqual({ tab: "T1", lane: "lane-1", payload: { type: "close" } });

    mirror.selectTab("T2");
    expect(controllers[1]?.dispose).toHaveBeenCalledOnce();
    expect(sent).toContainEqual({ tab: "T1", lane: "lane-2", payload: { type: "close" } });
    mirror.handle({
      t: "snapshot",
      tab: "T2",
      epoch: 1,
      seq: 1,
      reason: "nav",
      data: [full(1_200)],
    });
    mirror.connectionLost();
    expect(controllers[2]?.dispose).toHaveBeenCalledOnce();
    expect(sent).toContainEqual({ tab: "T2", lane: "lane-3", payload: { type: "close" } });
    expect(mirror.getReplayer()).not.toBeNull();
    expect(mirror.resumeCursor()).toBeNull();
    requestResync.mockClear();
    mirror.connectionRestored(true);
    expect(requestResync).toHaveBeenCalledWith("T2", "ws reconnect");
    mirror.handle({
      t: "snapshot",
      tab: "T2",
      epoch: 1,
      seq: 2,
      reason: "resync",
      data: [full(1_300)],
    });
    expect(sent).toContainEqual({ tab: "T2", lane: "lane-4", payload: { type: "video", id: 12 } });
    expect(mirror.resumeCursor()).toEqual({ tab: "T2", epoch: 1, nextSeq: 3 });
    mirror.teardown();
    expect(controllers[2]?.dispose).toHaveBeenCalledOnce();
    expect(controllers[3]?.dispose).toHaveBeenCalledOnce();
  });

  describe("media over WebRTC and tab switches", () => {
    function withLanes(asksFor: "video" | null) {
      vi.useFakeTimers();
      fakeRrweb.FakeReplayer.instances.length = 0;
      const requestResync = vi.fn();
      const held: string[][] = [];
      const lanes: Array<{ dispose: ReturnType<typeof vi.fn> }> = [];
      let requests = 0;
      const mirror = createMirror({
        container: new FakeElement(new FakeDocument()) as unknown as HTMLElement,
        pipeline: new EventPipeline(),
        requestResync,
        parkedTabs: 2,
        onHeldChange: (cursors) => held.push(cursors.map((cursor) => cursor.tab)),
        rtc: {
          send: (_tab, _lane, { type }) => void (type === "video" && requests++),
          create: ({ send }) => {
            if (asksFor !== null) send({ type: asksFor, id: 12 });
            const lane = {
              replayPlugin: { name: "lane" },
              receive: vi.fn(() => true),
              dispose: vi.fn(),
              isLive: vi.fn(() => false),
            };
            lanes.push(lane);
            return lane as never;
          },
        },
      });
      const show = (tab: string) =>
        mirror.handle({ t: "snapshot", tab, epoch: 1, seq: 1, data: [full(1000)] });
      show("T1");
      return { mirror, requestResync, held, lanes, asked: () => requests, show };
    }

    it("rebuilds a page with video on a quick return: its lane ended when the tab was left", () => {
      const { mirror, held, lanes, show } = withLanes("video");
      mirror.selectTab("T2");
      expect(lanes[0]!.dispose).toHaveBeenCalledOnce();
      mirror.selectTab("T1");
      // The gateway sends the tab whole only if this page does not say it still holds it.
      expect(held.at(-1)).toEqual([]);
      show("T1");
      expect(lanes).toHaveLength(2);
      expect(mirror.resumeCursor()).toEqual({ tab: "T1", epoch: 1, nextSeq: 2 });
      mirror.teardown();
    });

    it("asks again for a page with video when its snapshot does not come", () => {
      const { mirror, requestResync } = withLanes("video");
      mirror.selectTab("T2");
      mirror.selectTab("T1");
      vi.advanceTimersByTime(SNAPSHOT_OVERDUE_MS);
      expect(requestResync).toHaveBeenCalledExactlyOnceWith("T1", "snapshot overdue");
      mirror.teardown();
    });

    it("neither asks for a video nor plays one behind a picture, and does again without", () => {
      const playing = new fakeRrweb.FakeMediaElement(false);
      fakeRrweb.FakeReplayer.nextMediaElements = [playing];
      const { mirror, requestResync, lanes, asked, show } = withLanes("video");
      expect(asked()).toBe(1);
      mirror.pictured(true);
      expect(lanes[0]!.dispose).toHaveBeenCalledOnce();
      expect(playing.paused).toBe(true);
      // The page goes on behind it.
      expect(mirror.resumeCursor()).not.toBeNull();
      fakeRrweb.FakeReplayer.nextMediaElements = [new fakeRrweb.FakeMediaElement(true)];
      mirror.handle({ t: "snapshot", tab: "T1", epoch: 2, seq: 1, data: [full(1000)] });
      expect(asked()).toBe(1);
      expect(requestResync).not.toHaveBeenCalled();
      mirror.pictured(false);
      expect(requestResync).toHaveBeenCalledExactlyOnceWith("T1", "its media is seen again");
      show("T1");
      expect(asked()).toBe(2);
      mirror.teardown();
    });

    it("keeps an unused lane with its page, for a video the page adds later", () => {
      const { mirror, lanes, show } = withLanes(null);
      mirror.selectTab("T2");
      show("T2");
      mirror.selectTab("T1");
      mirror.handle({ t: "caught-up", tab: "T1", epoch: 1, seq: 1 });
      expect(lanes[0]!.dispose).not.toHaveBeenCalled();
      mirror.teardown();
      expect(lanes.every((lane) => lane.dispose.mock.calls.length === 1)).toBe(true);
    });
  });

  it("reports an applied viewport epoch only after replay and CSS-scales a follower to fit", () => {
    fakeRrweb.FakeReplayer.instances.length = 0;
    const document = new FakeDocument();
    const container = new FakeElement(document) as unknown as HTMLElement;
    const applied: Array<{ epoch: number; reason?: string }> = [];
    const mirror = createMirror({
      container,
      pipeline: new EventPipeline(),
      onSnapshotApplied(snapshot) {
        applied.push({ epoch: snapshot.epoch, reason: snapshot.reason });
      },
      requestResync: () => {},
    });

    mirror.handle({
      t: "hello",
      viewerId: "follower-1",
      role: "viewer",
      sessionId: "S1",
      viewportLimit: { width: 1_600, height: 900 },
    });
    mirror.handle({
      t: "snapshot",
      tab: "T1",
      epoch: 1,
      seq: 2,
      reason: "viewport",
      data: [meta(1_000, 1_600, 900), full(1_001)],
    });

    const stage = (container as unknown as FakeElement).children[0]!;
    const mount = stage.children[0]!;
    expect(stage.className).toBe("mirror-stage");
    expect(mount.dataset.viewportRole).toBe("follower");
    expect(mount.style).toMatchObject({
      width: "1600px",
      height: "900px",
      transform: "scale(0.5)",
    });
    expect(applied).toEqual([{ epoch: 1, reason: "viewport" }]);

    const host = container as unknown as FakeElement;
    host.clientWidth = 2400;
    host.clientHeight = 1350;
    mirror.handle({ t: "driver", viewerId: "follower-1" });
    expect(mount.dataset.viewportRole).toBe("driver");
    expect(mount.dataset.fit).toBe("true");
    expect(mount.style).toMatchObject({
      width: "1600px",
      height: "900px",
      transform: "scale(1.5)",
    });
  });
});

describe("an editor's catch-up", () => {
  afterEach(() => {
    vi.useRealTimers();
    fakeRrweb.FakeReplayer.instances.length = 0;
  });

  /** A page in view whose replay has an editing host, id 7. */
  function editing(options: { busy?: () => boolean } = {}) {
    vi.useFakeTimers();
    fakeRrweb.FakeReplayer.instances.length = 0;
    const requestResync = vi.fn();
    const requestCatchUp = vi.fn(() => true);
    const mirror = createMirror({
      container: new FakeElement(new FakeDocument()) as unknown as HTMLElement,
      pipeline: new EventPipeline(),
      requestResync,
      requestCatchUp,
      ...(options.busy === undefined ? {} : { editableBusy: options.busy }),
    });
    mirror.handle({ t: "snapshot", tab: "T1", epoch: 1, seq: 1, data: [full(1000)] });
    const replayer = fakeRrweb.FakeReplayer.instances[0]!;
    const editor = {
      nodeType: 1,
      tagName: "DIV",
      isContentEditable: true,
      isConnected: true,
      parentElement: null,
    };
    replayer.nodes.set(7, editor);
    const focus = (element: object | null) => {
      (replayer.iframe.contentDocument as unknown as { activeElement: unknown }).activeElement =
        element;
    };
    return { mirror, replayer, editor, focus, requestResync, requestCatchUp };
  }

  it("lets go of one the gateway answers with caught-up: the page removed the editor", () => {
    const { mirror, requestResync, requestCatchUp } = editing();
    mirror.reconcileEditable("editable", 7);
    expect(requestCatchUp).toHaveBeenCalledExactlyOnceWith("T1", "editable", 7);
    // A composer mounted anew on sending: the deltas the viewer lacked (which remove the editor
    // here too), then caught-up instead of the editor's subtree.
    mirror.handle({ t: "delta", tab: "T1", epoch: 1, seq: 2, data: [delta(1001)] });
    mirror.handle({ t: "caught-up", tab: "T1", epoch: 1, seq: 2 });
    vi.advanceTimersByTime(EDITABLE_PATCH_WAIT_MS * 2);
    expect(requestResync).not.toHaveBeenCalled();
    expect(fakeRrweb.FakeReplayer.instances).toHaveLength(1);
    expect(mirror.resumeCursor()).toEqual({ tab: "T1", epoch: 1, nextSeq: 3 });
    mirror.teardown();
  });

  it("asks for the page when the editor cannot be patched in place", () => {
    vi.stubGlobal("Node", { ELEMENT_NODE: 1 });
    const { mirror, requestResync } = editing();
    mirror.reconcileEditable("editable", 7);
    // This fake replay cannot be patched.
    mirror.handle({ t: "subtree", tab: "T1", epoch: 1, seq: 1, node: 7, data: [full(1000)] });
    expect(requestResync).toHaveBeenCalledExactlyOnceWith("T1", "editable: editor not patched");
    mirror.teardown();
    vi.unstubAllGlobals();
  });

  it("rebuilds from an answer that is not where the page in view stands", () => {
    const { mirror, requestResync } = editing();
    mirror.reconcileEditable("editable", 7);
    mirror.handle({ t: "subtree", tab: "T1", epoch: 1, seq: 9, node: 7, data: [full(1000)] });
    expect(requestResync).toHaveBeenCalledExactlyOnceWith("T1", "editable: subtree out of step");
    mirror.handle({ t: "snapshot", tab: "T1", epoch: 1, seq: 9, data: [full(1009)] });

    const rebuilt = fakeRrweb.FakeReplayer.instances;
    expect(rebuilt).toHaveLength(2);
    rebuilt[1]!.nodes.set(7, rebuilt[0]!.nodes.get(7)!);
    mirror.reconcileEditable("editable", 7);
    mirror.handle({ t: "snapshot", tab: "T1", epoch: 1, seq: 12, data: [full(1012)] });
    expect(rebuilt).toHaveLength(3);
    expect(mirror.resumeCursor()).toEqual({ tab: "T1", epoch: 1, nextSeq: 13 });
    mirror.teardown();
  });

  it("needs nothing for a named editor that is gone from the page in view", () => {
    const { mirror, replayer, requestResync, requestCatchUp } = editing();
    replayer.nodes.delete(7);
    mirror.reconcileEditable("editable", 7);
    expect(requestCatchUp).not.toHaveBeenCalled();
    expect(requestResync).not.toHaveBeenCalled();
    // Asked for the focused editor, with none focused: the page is recovered, as before.
    mirror.reconcileEditable("editable");
    expect(requestResync).toHaveBeenCalledExactlyOnceWith("T1", "editable");
    mirror.teardown();
  });

  it("catches up the editor last caught up once a press took focus off it", () => {
    const { mirror, replayer, editor, focus, requestResync, requestCatchUp } = editing();
    focus(editor);
    mirror.reconcileEditable("editable");
    expect(requestCatchUp).toHaveBeenLastCalledWith("T1", "editable", 7);
    mirror.handle({ t: "caught-up", tab: "T1", epoch: 1, seq: 1 });
    // A press on the page's send button: the replay's focus is on the button now.
    focus({ tagName: "BUTTON", isContentEditable: false });
    mirror.reconcileEditable("editable");
    expect(requestCatchUp).toHaveBeenCalledTimes(2);
    expect(requestCatchUp).toHaveBeenLastCalledWith("T1", "editable", 7);
    mirror.handle({ t: "caught-up", tab: "T1", epoch: 1, seq: 1 });
    // Once the page has removed it as well, nothing is left to bring back in step.
    replayer.nodes.delete(7);
    mirror.reconcileEditable("editable");
    expect(requestCatchUp).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(EDITABLE_PATCH_WAIT_MS * 2);
    expect(requestResync).not.toHaveBeenCalled();
    expect(fakeRrweb.FakeReplayer.instances).toHaveLength(1);
    mirror.teardown();
  });

  it("asks again for one that comes while the person types, once, and not after another request", () => {
    for (const isAsked of [false, true]) {
      const { mirror, requestCatchUp } = editing({ busy: () => true });
      const copy = () =>
        mirror.handle({ t: "subtree", tab: "T1", epoch: 1, seq: 1, node: 7, data: [full(1000)] });
      mirror.reconcileEditable("editable", 7);
      copy();
      // As they pause, their acknowledgement asks.
      if (isAsked) {
        mirror.reconcileEditable("editable", 7);
        mirror.handle({ t: "caught-up", tab: "T1", epoch: 1, seq: 1 });
      }
      vi.advanceTimersByTime(EDITABLE_PATCH_RETRY_MS);
      expect(requestCatchUp).toHaveBeenCalledTimes(2);
      mirror.teardown();
    }
  });

  it("rebuilds for an editor it could not bring back in step only once typing pauses", () => {
    let busy = true;
    const { mirror, requestResync } = editing({ busy: () => busy });
    mirror.reconcileEditable("editable", 7);
    // No answer: the page has to be rebuilt, but not under the person's fingers.
    vi.advanceTimersByTime(EDITABLE_PATCH_WAIT_MS + EDITABLE_PATCH_RETRY_MS * 3);
    expect(requestResync).not.toHaveBeenCalled();
    busy = false;
    vi.advanceTimersByTime(EDITABLE_PATCH_RETRY_MS);
    expect(requestResync).toHaveBeenCalledExactlyOnceWith("T1", "editable: no catch-up");
    mirror.teardown();
  });
});

describe("what would end an IME's composition", () => {
  function composing() {
    vi.useFakeTimers();
    fakeRrweb.FakeReplayer.instances.length = 0;
    const order: string[] = [];
    let open = true;
    const requestResync = vi.fn();
    const applied: number[] = [];
    const frames: (() => void)[] = [];
    const defaultView = {
      requestAnimationFrame: (shown: () => void) => frames.push(shown),
      setTimeout: (run: () => void, ms: number) => void (ms === 0 && run()),
      clearTimeout: () => {},
    };
    const document = Object.assign(new FakeDocument(), { defaultView });
    const mirror = createMirror({
      container: new FakeElement(document) as unknown as HTMLElement,
      pipeline: new EventPipeline(),
      requestResync,
      composition: { open: () => open, send: () => order.push("sent") },
      onSnapshotApplied: () => order.push("rebuilt"),
      onApplied: (_tab, _epoch, nextSeq) => applied.push(nextSeq),
    });
    const snapshot = (seq: number, epoch = 1) =>
      mirror.handle({ t: "snapshot", tab: "T1", epoch, seq, data: [full(1000 + seq)] });
    const change = (seq: number) =>
      mirror.handle({ t: "delta", tab: "T1", epoch: 1, seq, data: [delta(1000 + seq)] });
    /** The page takes out the box with recorder id `id`; `more` of that change is to come. */
    const remove = (seq: number, id: number, more = false) => {
      const event = {
        type: EventType.IncrementalSnapshot,
        timestamp: 1000 + seq,
        data: {
          source: IncrementalSource.Mutation,
          texts: [],
          attributes: [],
          removes: [{ id, parentId: 1 }],
          adds: [],
          ...(more && { more: [] }),
        },
      } as eventWithTime;
      mirror.handle({ t: "delta", tab: "T1", epoch: 1, seq, data: [event] });
    };
    snapshot(1);
    order.length = applied.length = 0;
    /** The connection comes back without resuming the replay. */
    const comeBack = () => {
      mirror.connectionLost();
      mirror.connectionRestored(false);
      mirror.handle({ t: "resync", tab: "T1" });
    };
    return {
      mirror,
      order,
      applied,
      requestResync,
      snapshot,
      change,
      remove,
      comeBack,
      frame: () => frames.splice(0).forEach((shown) => shown()),
      end: () => (open = false),
    };
  }
  afterEach(() => {
    vi.useRealTimers();
    fakeRrweb.FakeReplayer.instances.length = 0;
  });
  const pages = () => fakeRrweb.FakeReplayer.instances.length;

  it("waits, with all that follows it, until the composition is over", () => {
    const { mirror, order, applied, requestResync, snapshot, change, comeBack, end } = composing();
    comeBack();
    snapshot(5);
    change(6);
    change(7);
    vi.advanceTimersByTime(SNAPSHOT_OVERDUE_MS * 3);
    expect(pages()).toBe(1);
    expect(applied).toEqual([]);
    // It is here already: nobody asks for another one.
    expect(requestResync).not.toHaveBeenCalled();
    end();
    vi.advanceTimersByTime(EDITABLE_PATCH_RETRY_MS);
    expect(pages()).toBe(2);
    // What was composed is on its way before the page is built anew.
    expect(order).toEqual(["sent", "rebuilt"]);
    expect(applied).toEqual([6, 7, 8]);
    change(8);
    expect(applied.at(-1)).toBe(9);
    mirror.teardown();
  });

  it("is replaced by a later one, and shown at once by one that comes after the composition", () => {
    const { mirror, applied, snapshot, change, comeBack, end } = composing();
    comeBack();
    snapshot(5);
    change(6);
    snapshot(9);
    vi.advanceTimersByTime(EDITABLE_PATCH_RETRY_MS * 2);
    expect(pages()).toBe(1);
    end();
    snapshot(12);
    expect(pages()).toBe(2);
    vi.advanceTimersByTime(EDITABLE_PATCH_RETRY_MS * 2);
    expect(pages()).toBe(2);
    change(13);
    expect(applied).toEqual([13, 14]);
    mirror.teardown();
  });

  it("keeps a change that takes the field away waiting too, and does it as the composition ends", () => {
    const { mirror, order, applied, change, remove, end } = composing();
    const field = { nodeType: 1, tagName: "DIV" };
    const page = fakeRrweb.FakeReplayer.instances[0]!;
    page.nodes.set(7, { contains: (node: object) => node === field });
    page.nodes.set(8, { contains: () => false });
    (page.iframe.contentDocument as unknown as { activeElement: object }).activeElement = field;
    remove(2, 8);
    expect(applied).toEqual([3]);
    remove(3, 7);
    change(4);
    vi.advanceTimersByTime(EDITABLE_PATCH_RETRY_MS * 2);
    expect(applied).toEqual([3]);
    // The page in view stands where it was: a connection lost now goes on from there.
    expect(mirror.resumeCursor()).toEqual({ tab: "T1", epoch: 1, nextSeq: 3 });
    mirror.compositionEnded();
    expect(applied).toEqual([3]);
    end();
    mirror.compositionEnded();
    expect(applied).toEqual([3, 4, 5]);
    expect(order).toEqual(["sent"]);
    vi.advanceTimersByTime(EDITABLE_PATCH_RETRY_MS * 2);
    expect(applied).toEqual([3, 4, 5]);
    mirror.teardown();
  });

  it("keeps the order of what waits behind the parts of a large change", () => {
    const { mirror, applied, change, remove, frame, end } = composing();
    const field = { nodeType: 1, tagName: "DIV" };
    const page = fakeRrweb.FakeReplayer.instances[0]!;
    page.nodes.set(7, { contains: (node: object) => node === field });
    (page.iframe.contentDocument as unknown as { activeElement: object }).activeElement = field;
    remove(2, 9, true);
    remove(3, 9);
    // The field goes, with a conversation in its place.
    remove(4, 7, true);
    remove(5, 9);
    change(6);
    expect(applied).toEqual([3]);
    frame();
    expect(applied).toEqual([3, 4]);
    change(7);
    expect(applied).toEqual([3, 4]);
    end();
    mirror.compositionEnded();
    expect(applied).toEqual([3, 4, 5]);
    frame();
    expect(applied).toEqual([3, 4, 5, 6, 7, 8]);
    mirror.teardown();
  });

  it("does not wait for text composed in a document that is gone", () => {
    const { mirror, order, snapshot, comeBack } = composing();
    comeBack();
    snapshot(1, 2);
    expect(order).toEqual(["rebuilt"]);
    mirror.teardown();
  });

  it("goes with its connection", () => {
    const { mirror, snapshot, change, comeBack, end } = composing();
    comeBack();
    snapshot(5);
    comeBack();
    end();
    vi.advanceTimersByTime(EDITABLE_PATCH_RETRY_MS * 2);
    expect(pages()).toBe(1);
    snapshot(6);
    change(7);
    expect(pages()).toBe(2);
    mirror.teardown();
  });
});
