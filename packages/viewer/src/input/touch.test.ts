// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Up } from "@mirror/protocol";
import { attachKeyCapture } from "./keys";
import { attachTouchCapture, type TouchCaptureOptions } from "./touch";

type Listener = (event: never) => void;

class FakeElement {
  querySelectorAll = (): FakeElement[] => [];
  readonly nodeType = 1;
  parentElement: FakeElement | null = null;
  closest(): FakeElement | null {
    return null;
  }
  scrollLeft = 0;
  scrollTop = 0;
  scrollWidth = 100;
  scrollHeight = 100;
  clientWidth = 100;
  clientHeight = 100;
  overflowX = "visible";
  overflowY = "visible";
  tagName = "DIV";
  type = "text";
  disabled = false;
  readOnly = false;
  isContentEditable = false;
  childNodes: FakeElement[] = [];

  constructor(
    readonly nodeId: number,
    readonly rect = { left: 0, top: 0, width: 100, height: 100 },
  ) {}

  getBoundingClientRect() {
    return this.rect;
  }

  getAttribute() {
    return null;
  }
}

class FakeDocument {
  readonly listeners = new Map<string, Set<Listener>>();
  activeElement: FakeElement | null = null;
  scrollingElement: FakeElement | null = null;
  /** What is around a finger. */
  beside: FakeElement | null = null;
  elementFromPoint = () => this.beside;
  readonly defaultView = {
    scrollX: 0,
    scrollY: 0,
    requestAnimationFrame: vi.fn(),
    getComputedStyle: (element: FakeElement) => ({
      overflowX: element.overflowX,
      overflowY: element.overflowY,
    }),
  };

  addEventListener(type: string, listener: Listener) {
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener);
  }

  fire(type: string, event: object) {
    for (const listener of this.listeners.get(type) ?? []) listener(event as never);
  }
}

function touch(target: FakeElement, points: Array<{ x: number; y: number }>) {
  return {
    isTrusted: true,
    target,
    touches: points.map(({ x, y }) => ({ target, clientX: x, clientY: y })),
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    preventDefault: vi.fn(),
  };
}

function touchEnd(target: FakeElement, point: { x: number; y: number }) {
  return {
    isTrusted: true,
    target,
    touches: [],
    changedTouches: [{ target, clientX: point.x, clientY: point.y }],
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    preventDefault: vi.fn(),
  };
}

function beforeInput(target: FakeElement, inputType: string) {
  return {
    target,
    inputType,
    isTrusted: true,
    isComposing: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    preventDefault: vi.fn(),
  };
}

function attachTouch(
  doc: FakeDocument,
  sent: Up[],
  timing: Pick<TouchCaptureOptions, "now" | "settleMs" | "afterEvent" | "gliding"> = {},
) {
  return attachTouchCapture({
    doc: doc as unknown as Document,
    tab: "T1",
    getNodeId: (node) => (node as unknown as FakeElement).nodeId,
    send: (message) => sent.push(message),
    ...timing,
  });
}

beforeEach(() => vi.stubGlobal("Element", FakeElement));
afterEach(() => vi.unstubAllGlobals());

describe("mobile input capture", () => {
  it("does not duplicate physical Enter when beforeinput also reports a line break", () => {
    const doc = new FakeDocument();
    const input = Object.assign(new FakeElement(30), { type: "number" });
    input.tagName = "INPUT";
    doc.activeElement = input;
    const sent: Up[] = [];
    attachKeyCapture({
      doc: doc as unknown as Document,
      tab: "T1",
      getNodeId: () => 30,
      send: (message) => sent.push(message),
    });
    const key = {
      target: input,
      key: "Enter",
      code: "Enter",
      isTrusted: true,
      isComposing: false,
      preventDefault: vi.fn(),
    };
    doc.fire("keydown", key);
    doc.fire("beforeinput", beforeInput(input, "insertLineBreak"));
    doc.fire("keyup", key);
    expect(sent.map((message) => message.t)).toEqual(["key", "key"]);
  });

  it("leaves a scroll-pan local without preventing or forwarding it", () => {
    const doc = new FakeDocument();
    const scroller = new FakeElement(10);
    scroller.overflowY = "scroll";
    scroller.scrollHeight = 200;
    scroller.clientHeight = 100;
    const sent: Up[] = [];
    const checks: Array<() => void> = [];
    attachTouch(doc, sent, { afterEvent: (callback) => checks.push(callback) });

    doc.fire("touchstart", touch(scroller, [{ x: 40, y: 80 }]));
    const move = touch(scroller, [{ x: 40, y: 50 }]);
    doc.fire("touchmove", move);
    scroller.scrollTop = 30;
    checks.shift()?.();

    expect(sent).toHaveLength(0);
    expect(move.preventDefault).not.toHaveBeenCalled();
    expect(checks).toHaveLength(0);
  });

  it("forwards an eligible touch scroll only after the settle window expires without movement", () => {
    const doc = new FakeDocument();
    const scroller = new FakeElement(10);
    scroller.overflowY = "scroll";
    scroller.scrollHeight = 200;
    scroller.clientHeight = 100;
    const sent: Up[] = [];
    const checks: Array<() => void> = [];
    let now = 0;
    attachTouch(doc, sent, {
      now: () => now,
      settleMs: 48,
      afterEvent: (callback) => checks.push(callback),
    });

    doc.fire("touchstart", touch(scroller, [{ x: 40, y: 80 }]));
    const firstMove = touch(scroller, [{ x: 40, y: 50 }]);
    doc.fire("touchmove", firstMove);
    for (const frame of [16, 32, 48]) {
      now = frame;
      checks.shift()?.();
    }

    expect(sent).toMatchObject([{ t: "ptr", kind: "wheel", nodeId: 10, dy: 30 }]);
    expect(firstMove.preventDefault).toHaveBeenCalledOnce();
    expect(checks).toHaveLength(0);

    const secondMove = touch(scroller, [{ x: 40, y: 30 }]);
    doc.fire("touchmove", secondMove);
    expect(sent.at(-1)).toMatchObject({ t: "ptr", kind: "wheel", nodeId: 10, dy: 20 });
    expect(secondMove.preventDefault).toHaveBeenCalledOnce();
  });

  it("forwards a hijacked touch pan as exactly one natural-direction wheel step", () => {
    const doc = new FakeDocument();
    const target = new FakeElement(20);
    const sent: Up[] = [];
    attachTouch(doc, sent);

    doc.fire("touchstart", touch(target, [{ x: 20, y: 80 }]));
    const move = touch(target, [{ x: 24, y: 50 }]);
    doc.fire("touchmove", move);

    expect(sent).toEqual([
      {
        t: "ptr",
        tab: "T1",
        kind: "wheel",
        nodeId: 20,
        rx: 0.24,
        ry: 0.5,
        vx: 24,
        vy: 50,
        buttons: 0,
        mods: 0,
        dx: -4,
        dy: 30,
      },
    ]);
    expect(move.preventDefault).toHaveBeenCalledOnce();
  });

  it("drags with a sideways swipe over what cannot scroll sideways, as a slider wants", () => {
    const doc = new FakeDocument();
    const thumb = new FakeElement(20);
    const sent: Up[] = [];
    attachTouch(doc, sent);

    doc.fire("touchstart", touch(thumb, [{ x: 20, y: 50 }]));
    const first = touch(thumb, [{ x: 22, y: 50 }]);
    doc.fire("touchmove", first);
    expect(sent).toHaveLength(0);
    expect(first.preventDefault).toHaveBeenCalledOnce();
    const second = touch(thumb, [{ x: 80, y: 55 }]);
    doc.fire("touchmove", second);
    const end = touchEnd(thumb, { x: 90, y: 55 });
    doc.fire("touchend", end);

    expect(
      sent.map((message) => message.t === "ptr" && [message.kind, message.vx, message.buttons]),
    ).toEqual([
      ["move", 20, 0],
      ["down", 20, 1],
      ["move", 80, 1],
      ["up", 90, 0],
    ]);
    expect(
      sent.every(
        (message) =>
          message.t === "ptr" && message.nodeId === 20 && message.pointerType === "touch",
      ),
    ).toBe(true);
    for (const event of [first, second, end]) expect(event.preventDefault).toHaveBeenCalledOnce();
  });

  it("keeps a sideways swipe over a sideways scroller local, and lets go when a second finger joins a drag", () => {
    const doc = new FakeDocument();
    const strip = new FakeElement(10);
    strip.overflowX = "auto";
    strip.scrollWidth = 300;
    const thumb = new FakeElement(20);
    const sent: Up[] = [];
    attachTouch(doc, sent, { afterEvent: () => undefined });

    doc.fire("touchstart", touch(strip, [{ x: 80, y: 50 }]));
    doc.fire("touchmove", touch(strip, [{ x: 50, y: 50 }]));
    doc.fire("touchend", touchEnd(strip, { x: 50, y: 50 }));
    expect(sent).toEqual([]);

    doc.fire("touchstart", touch(thumb, [{ x: 20, y: 50 }]));
    doc.fire("touchmove", touch(thumb, [{ x: 40, y: 50 }]));
    doc.fire(
      "touchstart",
      touch(thumb, [
        { x: 40, y: 50 },
        { x: 60, y: 90 },
      ]),
    );
    expect(sent.at(-1)).toMatchObject({ kind: "up", vx: 40, buttons: 0 });
  });

  it("does nothing while movement remains below the touch slop", () => {
    const doc = new FakeDocument();
    const target = new FakeElement(20);
    const sent: Up[] = [];
    attachTouch(doc, sent);

    doc.fire("touchstart", touch(target, [{ x: 20, y: 30 }]));
    const move = touch(target, [{ x: 25, y: 34 }]);
    doc.fire("touchmove", move);

    expect(sent).toHaveLength(0);
    expect(move.preventDefault).not.toHaveBeenCalled();
  });

  it("bails cleanly when a second touch joins the gesture", () => {
    const doc = new FakeDocument();
    const target = new FakeElement(20);
    const sent: Up[] = [];
    attachTouch(doc, sent);

    doc.fire("touchstart", touch(target, [{ x: 20, y: 80 }]));
    const move = touch(target, [
      { x: 20, y: 40 },
      { x: 60, y: 40 },
    ]);

    expect(() => doc.fire("touchmove", move)).not.toThrow();
    expect(sent).toHaveLength(0);
    expect(move.preventDefault).not.toHaveBeenCalled();
  });

  it("says of a tap whether something else can be pressed within the finger's reach", () => {
    const doc = new FakeDocument();
    const sent: Up[] = [];
    attachTouch(doc, sent);
    const tap = () => {
      const target = new FakeElement(20);
      doc.fire("touchstart", touch(target, [{ x: 20, y: 30 }]));
      doc.fire("touchend", touchEnd(target, { x: 20, y: 30 }));
      return sent.splice(0)[1];
    };
    expect(tap()).toMatchObject({ kind: "down", clear: true });
    doc.beside = Object.assign(new FakeElement(21), { closest: () => doc.beside });
    expect(tap()).not.toHaveProperty("clear");
  });

  it("forwards one tap after hover preparation and preserves native focus", () => {
    const doc = new FakeDocument();
    const target = new FakeElement(20);
    const sent: Up[] = [];
    attachTouch(doc, sent);

    const start = touch(target, [{ x: 20, y: 30 }]);
    const end = touchEnd(target, { x: 20, y: 30 });
    doc.fire("touchstart", start);
    doc.fire("touchend", end);

    expect(sent.map((message) => message.t)).toEqual(["ptr", "ptr", "ptr"]);
    expect(sent).toMatchObject([
      { t: "ptr", kind: "move", nodeId: 20, buttons: 0 },
      { t: "ptr", kind: "down", nodeId: 20, button: 0, buttons: 1 },
      { t: "ptr", kind: "up", nodeId: 20, button: 0, buttons: 0 },
    ]);
    expect(end.preventDefault).not.toHaveBeenCalled();
    expect(start.preventDefault).not.toHaveBeenCalled();
  });

  it("takes a tap for one that stops a glide only after a finger has scrolled", () => {
    const doc = new FakeDocument();
    const scroller = new FakeElement(10);
    Object.assign(scroller, { overflowY: "scroll", scrollHeight: 200, clientHeight: 100 });
    const sent: Up[] = [];
    let now = 0;
    // Something scrolls all the time: a long draft goes up as one types.
    attachTouch(doc, sent, { gliding: () => true, now: () => now, afterEvent: () => {} });
    const tap = () => {
      sent.length = 0;
      doc.fire("touchstart", touch(scroller, [{ x: 20, y: 30 }]));
      doc.fire("touchend", touchEnd(scroller, { x: 20, y: 30 }));
      return sent.length > 0;
    };
    expect(tap()).toBe(true);
    doc.fire("touchstart", touch(scroller, [{ x: 40, y: 80 }]));
    doc.fire("touchmove", touch(scroller, [{ x: 40, y: 50 }]));
    doc.fire("touchend", touchEnd(scroller, { x: 40, y: 50 }));
    expect(tap()).toBe(false);
    now = 10_000;
    expect(tap()).toBe(true);
  });

  it("does not click after touch cancellation or an untrusted touch", () => {
    const doc = new FakeDocument();
    const target = new FakeElement(20);
    const sent: Up[] = [];
    attachTouch(doc, sent);
    doc.fire("touchstart", touch(target, [{ x: 20, y: 30 }]));
    doc.fire("touchcancel", touchEnd(target, { x: 20, y: 30 }));
    doc.fire("touchend", touchEnd(target, { x: 20, y: 30 }));
    doc.fire("touchstart", { ...touch(target, [{ x: 20, y: 30 }]), isTrusted: false });
    doc.fire("touchend", { ...touchEnd(target, { x: 20, y: 30 }), isTrusted: false });
    expect(sent).toEqual([]);
  });

  it("turns a mobile line break in a number into Enter down and up only", () => {
    const doc = new FakeDocument();
    const number = Object.assign(new FakeElement(30), { type: "number" });
    number.tagName = "INPUT";
    doc.activeElement = number;
    const sent: Up[] = [];
    attachKeyCapture({
      doc: doc as unknown as Document,
      tab: "T1",
      getNodeId: (node) => (node as unknown as FakeElement).nodeId,
      send: (message) => sent.push(message),
    });
    const event = beforeInput(number, "insertLineBreak");

    doc.fire("beforeinput", event);

    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(sent).toEqual([
      {
        t: "key",
        tab: "T1",
        kind: "down",
        key: "Enter",
        code: "Enter",
        mods: 0,
        expect: { node: 30 },
      },
      { t: "key", tab: "T1", kind: "up", key: "Enter", code: "Enter", mods: 0 },
    ]);
    expect(sent.some((message) => message.t === "value" || message.t === "text")).toBe(false);
  });

  it("leaves a mobile line break at a non-echo target untouched", () => {
    const doc = new FakeDocument();
    const target = new FakeElement(30);
    const sent: Up[] = [];
    attachKeyCapture({
      doc: doc as unknown as Document,
      tab: "T1",
      getNodeId: (node) => (node as unknown as FakeElement).nodeId,
      send: (message) => sent.push(message),
    });
    const event = beforeInput(target, "insertLineBreak");

    doc.fire("beforeinput", event);

    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
  });
});
