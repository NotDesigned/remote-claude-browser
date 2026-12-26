import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createKeyboardReveal,
  frameTransform,
  REVEAL_MARGIN,
  revealShift,
  SHIFT_PROPERTY,
  type RevealGeometry,
} from "./keyboard-reveal";

/** A phone 800 px tall whose mirror fills it below a 44 px bar; the composer is at the bottom. */
const base: RevealGeometry = {
  visibleTop: 0,
  visibleBottom: 800,
  hostTop: 44,
  hostBottom: 800,
  contentBottom: 800,
  caretTop: 740,
  caretBottom: 760,
  fieldBottom: 772,
};

describe("revealShift", () => {
  it("moves nothing without a keyboard", () => {
    expect(revealShift(base)).toBe(0);
  });

  it("lifts the caret line and the field's bottom above a keyboard over the window", () => {
    // iOS, Android Chrome: the visual viewport shrinks to 480 px, the page keeps its height.
    const shift = revealShift({ ...base, visibleBottom: 480 });
    expect(shift).toBe(772 + REVEAL_MARGIN - 480);
    expect(base.caretBottom - shift).toBeLessThanOrEqual(480 - REVEAL_MARGIN);
  });

  it("follows a visual viewport the browser panned", () => {
    // iOS scrolled the window by 100 px itself: what shows is 100..580.
    const shift = revealShift({ ...base, visibleTop: 100, visibleBottom: 580 });
    expect(shift).toBe(772 + REVEAL_MARGIN - 580);
  });

  it("lifts the page a WebView's smaller window clips", () => {
    // Android WebViews: the window, and the mirror, shrink to 480 px; the page keeps 756 px.
    const shift = revealShift({ ...base, visibleBottom: 480, hostBottom: 480 });
    expect(shift).toBe(772 + REVEAL_MARGIN - 480);
  });

  it("never moves the page past its own bottom", () => {
    const shift = revealShift({
      ...base,
      visibleBottom: 480,
      contentBottom: 700,
      caretTop: 680,
      caretBottom: 700,
      fieldBottom: 700,
    });
    expect(shift).toBe(700 - 480);
    // The caret below the page (scrolled out of it) is the page's to bring back, not ours.
    expect(revealShift({ ...base, caretTop: 900, caretBottom: 920, fieldBottom: 930 })).toBe(0);
  });

  it("keeps the caret in view when the whole field does not fit", () => {
    // A tall textarea: its bottom would push the caret off the top.
    const shift = revealShift({
      ...base,
      visibleBottom: 400,
      caretTop: 420,
      caretBottom: 440,
      fieldBottom: 790,
    });
    expect(shift).toBe(420 - 44 - REVEAL_MARGIN);
    expect(440 - shift).toBeLessThanOrEqual(400);
    expect(420 - shift).toBeGreaterThanOrEqual(44);
  });

  it("leaves a caret already above the keyboard where it is", () => {
    expect(
      revealShift({ ...base, visibleBottom: 480, caretTop: 200, caretBottom: 220, fieldBottom: 0 }),
    ).toBe(0);
  });
});

describe("frameTransform", () => {
  /** A document shown in a frame at (left, top), painted at `scale` of its layout size. */
  function frameDoc(parent: object, left: number, top: number, scale: number, border = 0) {
    const frame = {
      ownerDocument: parent,
      offsetWidth: 400,
      clientLeft: border,
      clientTop: border,
      getBoundingClientRect: () => ({ left, top, width: 400 * scale, height: 300 * scale }),
    };
    return { defaultView: { frameElement: frame } };
  }
  const viewer = { defaultView: { frameElement: null } };

  it("maps a replay point into the viewer through a scaled frame", () => {
    const replay = frameDoc(viewer, 100, 50, 0.5);
    const map = frameTransform(replay as never, viewer as never);
    expect(map).toEqual({ x: 100, y: 50, scale: 0.5 });
  });

  it("maps through a frame inside the replay, with its border", () => {
    const replay = frameDoc(viewer, 100, 50, 0.5);
    const inner = frameDoc(replay, 20, 10, 1, 2);
    // The inner document's origin: 20 + 2 in the replay, then halved and moved by the replay's.
    expect(frameTransform(inner as never, viewer as never)).toEqual({
      x: 100 + 22 * 0.5,
      y: 50 + 12 * 0.5,
      scale: 0.5,
    });
  });

  it("is null for a document not inside the viewer", () => {
    const stray = { defaultView: { frameElement: null } };
    expect(frameTransform(stray as never, viewer as never)).toBe(null);
  });
});

class Events {
  readonly listeners = new Map<string, Set<() => void>>();
  addEventListener(type: string, listener: () => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(listener);
  }
  removeEventListener(type: string, listener: () => void) {
    this.listeners.get(type)?.delete(listener);
  }
  emit(type: string) {
    for (const listener of this.listeners.get(type) ?? []) listener();
  }
  count() {
    return [...this.listeners.values()].reduce((sum, set) => sum + set.size, 0);
  }
}

function setup() {
  vi.useFakeTimers();
  const visual = Object.assign(new Events(), { offsetTop: 0, height: 800 });
  const document = new Events();
  let frames: Array<() => void> = [];
  const view = Object.assign(new Events(), {
    visualViewport: visual,
    innerHeight: 800,
    document,
    requestAnimationFrame: (callback: () => void) => frames.push(callback),
    cancelAnimationFrame: () => {},
  });
  const properties = new Map<string, string>();
  const host = {
    dataset: {} as Record<string, string>,
    style: {
      setProperty: (name: string, value: string) => properties.set(name, value),
      removeProperty: (name: string) => properties.delete(name),
    },
    getBoundingClientRect: () => ({ top: 44, bottom: 800 }),
  };
  const state = {
    editing: true,
    caretTop: 740,
    contentBottom: 800,
    /** How far the field and its controls end below the caret's line. */
    below: 12,
    field: {} as Element,
    asked: 0,
  };
  const reveal = createKeyboardReveal({
    view: view as unknown as Window,
    host: host as unknown as HTMLElement,
    editing: () => state.editing,
    // What is drawn moves with the shift, as the replay does.
    caret: () => {
      state.asked += 1;
      return {
        field: state.field,
        top: state.caretTop - reveal.shift(),
        bottom: state.caretTop + 20 - reveal.shift(),
        fieldBottom: state.caretTop + 20 + state.below - reveal.shift(),
      };
    },
    contentBottom: () => state.contentBottom - reveal.shift(),
  });
  const flush = () => {
    const run = frames;
    frames = [];
    for (const callback of run) callback();
    vi.advanceTimersByTime(200);
  };
  return { visual, view, document, host, properties, state, reveal, flush };
}

afterEach(() => vi.useRealTimers());

describe("createKeyboardReveal", () => {
  it("moves the replay when the keyboard opens and back when it closes", () => {
    const { visual, host, properties, reveal, flush } = setup();
    visual.height = 480;
    visual.emit("resize");
    flush();
    const expected = 772 + REVEAL_MARGIN - 480;
    expect(reveal.shift()).toBe(expected);
    expect(properties.get(SHIFT_PROPERTY)).toBe(`${expected}px`);
    expect(host.dataset.keyboardShift).toBe(String(expected));
    // Measured again with the replay moved: it stays put.
    visual.emit("scroll");
    flush();
    expect(reveal.shift()).toBe(expected);
    visual.height = 800;
    visual.emit("resize");
    flush();
    expect(reveal.shift()).toBe(0);
    expect(properties.has(SHIFT_PROPERTY)).toBe(false);
    expect(host.dataset.keyboardShift).toBeUndefined();
  });

  it("follows the caret down a new line while typing", () => {
    const { visual, state, reveal, flush } = setup();
    state.caretTop = 600;
    visual.height = 480;
    visual.emit("resize");
    flush();
    const first = reveal.shift();
    state.caretTop = 640;
    reveal.update();
    flush();
    expect(reveal.shift()).toBe(first + 40);
  });

  it("stays when what is below the field goes, until the caret is elsewhere", () => {
    const { visual, state, reveal, flush } = setup();
    const look = () => {
      reveal.update();
      flush();
      return reveal.shift();
    };
    state.caretTop = 430;
    state.below = 10;
    visual.height = 480;
    const first = look();
    expect(first).toBe(0);
    // Suggestions made of buttons, longer and shorter with each letter.
    state.below = 90;
    const moved = look();
    expect(moved).toBe(540 + REVEAL_MARGIN - 480);
    for (const below of [40, 10, 70]) {
      state.below = below;
      expect(look()).toBe(moved);
    }
    state.below = 10;
    // A long draft was sent, or the page scrolled by hand.
    state.caretTop = 420;
    expect(look()).toBe(0);
    state.below = 90;
    expect(look()).toBe(530 + REVEAL_MARGIN - 480);
    state.below = 10;
    state.field = {} as Element;
    expect(look()).toBe(0);
  });

  it("does not ask where the field is while nothing is hidden", () => {
    const { state, reveal, flush } = setup();
    for (let letter = 0; letter < 3; letter++) {
      reveal.update();
      flush();
    }
    expect(reveal.shift()).toBe(0);
    expect(state.asked).toBe(0);
  });

  it("moves back when the field loses focus", () => {
    const { visual, document, state, reveal, flush } = setup();
    visual.height = 480;
    visual.emit("resize");
    flush();
    expect(reveal.shift()).toBeGreaterThan(0);
    state.editing = false;
    document.emit("focusout");
    flush();
    expect(reveal.shift()).toBe(0);
  });

  it("does nothing while nobody types (a desktop, or no field)", () => {
    const { visual, state, properties, reveal, flush } = setup();
    state.editing = false;
    visual.height = 480;
    visual.emit("resize");
    flush();
    expect(reveal.shift()).toBe(0);
    expect(properties.has(SHIFT_PROPERTY)).toBe(false);
  });

  it("lets go of its listeners and the shift when disposed", () => {
    const { visual, view, document, properties, reveal, flush } = setup();
    visual.height = 480;
    visual.emit("resize");
    flush();
    reveal.dispose();
    expect(reveal.shift()).toBe(0);
    expect(properties.has(SHIFT_PROPERTY)).toBe(false);
    expect(visual.count() + view.count() + document.count()).toBe(0);
  });
});
