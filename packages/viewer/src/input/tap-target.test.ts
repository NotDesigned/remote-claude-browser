// @vitest-environment node
// Where a press goes: positions within the pressed node are taken in the replay's own coordinates,
// whatever the viewer does around the replay (fitted scale, the keyboard's shift, scrolling), and a
// press names the small ancestors the gateway may fall back to.
import { describe, expect, it, vi } from "vitest";
import type { Up } from "@mirror/protocol";
import {
  attachPointerCapture,
  pointerAnchors,
  pointerPosition,
  resolveClickTarget,
  toRootViewport,
} from "./pointer";
import { attachTouchCapture } from "./touch";

type Listener = (event: never) => void;
type Rect = { left: number; top: number; width: number; height: number };

class FakeElement {
  querySelectorAll = (): FakeElement[] => [];
  readonly nodeType = 1;
  parentElement: FakeElement | null = null;
  tagName = "DIV";
  scrollLeft = 0;
  scrollTop = 0;
  scrollWidth = 100;
  scrollHeight = 100;
  clientWidth = 100;
  clientHeight = 100;
  overflowX = "visible";
  overflowY = "visible";
  childNodes: FakeElement[] = [];
  constructor(
    readonly nodeId: number,
    public rect: Rect,
    readonly control = false,
  ) {}
  getBoundingClientRect() {
    return this.rect;
  }
  getAttribute() {
    return null;
  }
  closest(): FakeElement | null {
    for (let current: FakeElement | null = this; current; current = current.parentElement)
      if (current.control) return current;
    return null;
  }
  matches() {
    return false;
  }
  in(parent: FakeElement): this {
    this.parentElement = parent;
    return this;
  }
}

class FakeDocument {
  readonly listeners = new Map<string, Set<Listener>>();
  scrollingElement: FakeElement | null = null;
  readonly defaultView = {
    scrollX: 0,
    scrollY: 0,
    requestAnimationFrame: vi.fn(),
    getComputedStyle: (element: FakeElement) => ({
      overflowX: element.overflowX,
      overflowY: element.overflowY,
    }),
    frameElement: null as unknown,
  };
  addEventListener(type: string, listener: Listener) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener);
  }
  fire(type: string, event: object) {
    for (const listener of this.listeners.get(type) ?? []) listener(event as never);
  }
}

const ids = (node: Node) => (node as unknown as FakeElement).nodeId;

/** A claude.ai message: its group, the toolbar under it, and the toolbar's Edit button. */
function message() {
  const group = new FakeElement(10, { left: 0, top: 300, width: 390, height: 320 });
  const toolbar = new FakeElement(11, { left: 0, top: 588, width: 390, height: 32 }).in(group);
  const edit = new FakeElement(12, { left: 262, top: 588, width: 56, height: 32 }, true).in(
    toolbar,
  );
  const label = new FakeElement(-1, { left: 270, top: 596, width: 40, height: 16 }).in(edit);
  return { group, toolbar, edit, label };
}

describe("pointerAnchors", () => {
  it("names the small ancestors of a press with its position in each, innermost first", () => {
    const { edit, label } = message();
    const target = resolveClickTarget(label as unknown as EventTarget, ids);
    expect(target?.element).toBe(edit);
    const anchors = pointerAnchors({ clientX: 290, clientY: 604 }, target, ids);
    // The toolbar is as tall as Edit; the whole message is far taller and ends the list.
    expect(anchors).toEqual([{ nodeId: 11, rx: 290 / 390, ry: 0.5 }]);
  });

  it("skips ancestors the replay did not serialize and stops after three", () => {
    let parent = new FakeElement(1, { left: 0, top: 0, width: 100, height: 40 });
    const chain = [parent];
    for (const id of [2, -1, 3, 4, 5]) {
      parent = new FakeElement(id, { left: 0, top: 0, width: 100, height: 40 }).in(parent);
      chain.push(parent);
    }
    const button = new FakeElement(9, { left: 10, top: 10, width: 20, height: 20 }).in(parent);
    const anchors = pointerAnchors(
      { clientX: 20, clientY: 20 },
      { nodeId: 9, element: button as unknown as Element, rect: button.rect },
      ids,
    );
    expect(anchors.map((anchor) => anchor.nodeId)).toEqual([5, 4, 3]);
  });

  it("names none without a node, or for a node with no height", () => {
    expect(pointerAnchors({ clientX: 0, clientY: 0 }, null, ids)).toEqual([]);
    const { edit } = message();
    edit.rect = { ...edit.rect, height: 0 };
    expect(
      pointerAnchors(
        { clientX: 0, clientY: 0 },
        { nodeId: 12, element: edit as unknown as Element, rect: edit.rect },
        ids,
      ),
    ).toEqual([]);
  });
});

describe("press coordinates", () => {
  /** The viewer's replay iframe, drawn fitted (scaled) and moved up by the keyboard's shift. */
  const viewerFrame = (scale: number, shift: number) => ({
    clientLeft: 0,
    clientTop: 0,
    offsetWidth: 390,
    offsetHeight: 844,
    ownerDocument: {} as Document,
    getBoundingClientRect: () => ({
      left: 0,
      top: 56 - shift,
      width: 390 * scale,
      height: 844 * scale,
    }),
  });

  it.each([
    [1, 0],
    [0.8, 0],
    [1, 344],
    [0.8, 344],
  ])("is the replay's own at scale %s with a keyboard shift of %s px", (scale, shift) => {
    const doc = new FakeDocument();
    doc.defaultView.frameElement = viewerFrame(scale, shift);
    const { edit } = message();
    const target = resolveClickTarget(edit as unknown as EventTarget, ids);
    // Touch and element coordinates inside the replay are both its own: neither the fitted scale
    // nor the keyboard's shift, which are outside it, change the press.
    const position = pointerPosition(
      { clientX: 290, clientY: 604 },
      target,
      doc as unknown as Document,
    );
    expect(position).toEqual({ nodeId: 12, rx: 0.5, ry: 0.5, vx: 290, vy: 604 });
  });

  it("is within the node as scrolled in the replay", () => {
    const { edit } = message();
    // The conversation scrolled by 200px: the node's rect moved with it, and so did the finger.
    edit.rect = { ...edit.rect, top: edit.rect.top - 200 };
    const target = resolveClickTarget(edit as unknown as EventTarget, ids);
    expect(pointerPosition({ clientX: 276, clientY: 396 }, target)).toMatchObject({
      nodeId: 12,
      rx: 0.25,
      ry: 0.25,
    });
  });

  it("is within the node in a nested frame, with the viewport point composed to the root", () => {
    const rootDoc = new FakeDocument();
    const frame = {
      clientLeft: 1,
      clientTop: 1,
      offsetWidth: 202,
      offsetHeight: 102,
      ownerDocument: rootDoc,
      // Drawn at half size by the page's own transform.
      getBoundingClientRect: () => ({ left: 40, top: 500, width: 101, height: 51 }),
    };
    const childDoc = new FakeDocument();
    childDoc.defaultView.frameElement = frame;
    const button = new FakeElement(30, { left: 20, top: 10, width: 40, height: 20 }, true);
    const target = resolveClickTarget(button as unknown as EventTarget, ids);
    const position = pointerPosition(
      { clientX: 30, clientY: 25 },
      target,
      childDoc as unknown as Document,
      rootDoc as unknown as Document,
    );
    expect(position).toMatchObject({ nodeId: 30, rx: 0.25, ry: 0.75 });
    expect({ clientX: position.vx, clientY: position.vy }).toEqual(
      toRootViewport(30, 25, childDoc as unknown as Document, rootDoc as unknown as Document),
    );
    expect(position).toMatchObject({ vx: 40 + 31 * 0.5, vy: 500 + 26 * 0.5 });
  });
});

describe("a press names its anchors", () => {
  it("with the mouse: on the press only", () => {
    const doc = new FakeDocument();
    const sent: Up[] = [];
    attachPointerCapture({
      doc: doc as unknown as Document,
      tab: "T1",
      getNodeId: ids,
      send: (up) => sent.push(up),
      now: () => 1_000,
    });
    const { label } = message();
    const event = {
      target: label,
      isTrusted: true,
      clientX: 290,
      clientY: 604,
      button: 0,
      buttons: 1,
      detail: 1,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
    };
    doc.fire("mousedown", event);
    doc.fire("mouseup", { ...event, buttons: 0 });
    expect(sent.map((up) => [(up as { kind: string }).kind, "anchors" in up])).toEqual([
      ["down", true],
      ["up", false],
    ]);
    expect(sent[0]).toMatchObject({ nodeId: 12, anchors: [{ nodeId: 11 }] });
  });

  it("with a tap: on the press only", () => {
    const doc = new FakeDocument();
    const sent: Up[] = [];
    attachTouchCapture({
      doc: doc as unknown as Document,
      tab: "T1",
      getNodeId: ids,
      send: (up) => sent.push(up),
    });
    const { label } = message();
    const point = { target: label, clientX: 290, clientY: 604 };
    const base = {
      isTrusted: true,
      target: label,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      preventDefault: vi.fn(),
    };
    doc.fire("touchstart", { ...base, touches: [point] });
    doc.fire("touchend", { ...base, touches: [], changedTouches: [point] });
    expect(sent.map((up) => [(up as { kind: string }).kind, "anchors" in up])).toEqual([
      ["move", false],
      ["down", true],
      ["up", false],
    ]);
    expect(sent[1]).toMatchObject({ nodeId: 12, rx: 0.5, ry: 0.5, anchors: [{ nodeId: 11 }] });
  });
});
