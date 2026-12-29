// @vitest-environment node
import type { Up } from "@mirror/protocol";
import { describe, expect, it, vi } from "vitest";
import { MOVE_INTERVAL_MS } from "./input/pointer";
import { createPxView, type PxViewOptions } from "./pxview";

type Listener = (event: never) => void;

interface FakeDocument {
  addEventListener(type: string, listener: Listener): void;
  removeEventListener(type: string, listener: Listener): void;
  activeElement: FakeCanvas | FakeTextarea | null;
  defaultView: { devicePixelRatio: number };
  createElement(name: string): FakeCanvas | FakeTextarea | FakeGlass;
  body: { appendChild(input: FakeTextarea): FakeTextarea };
}

class FakeTextarea {
  readonly listeners = new Map<string, Set<Listener>>();
  readonly style: Record<string, string> = {};
  className = "";
  tabIndex = -1;
  autocomplete = "";
  spellcheck = true;
  value = "";
  parent: FakeContainer | null = null;
  readonly focus = vi.fn(() => {
    this.ownerDocument.activeElement = this;
  });
  readonly blur = vi.fn(() => {
    if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null;
    // A keyboard ends its composition with the text it shows when the field loses focus.
    if (this.value !== "") this.fire("compositionend", { isTrusted: true, data: this.value });
  });
  constructor(readonly ownerDocument: FakeDocument) {}
  setAttribute() {}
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
  remove() {
    this.parent?.inputs.delete(this);
    this.parent = null;
    if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null;
  }
}

class FakeImage {
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  src = "";
}

class FakeCanvas {
  readonly dataset: Record<string, string> = {};
  readonly listeners = new Map<string, Set<Listener>>();
  readonly documentListeners = new Map<string, Set<Listener>>();
  readonly style: Record<string, string> = {};
  className = "";
  tabIndex = -1;
  private intrinsicWidth = 300;
  private intrinsicHeight = 150;
  readonly dimensionWrites: ["width" | "height", number][] = [];
  painted: FakeImage | null = null;
  parent: FakeContainer | null = null;
  readonly drawImage = vi.fn((image: FakeImage) => {
    this.painted = image;
  });
  readonly focus = vi.fn();
  /** So many of the pixels read from it are white, the first ones. */
  white = 0;

  ownerDocument!: FakeDocument;
  get parentElement() {
    return this.parent;
  }

  get width() {
    return this.intrinsicWidth;
  }
  set width(value: number) {
    this.intrinsicWidth = value;
    this.dimensionWrites.push(["width", value]);
    this.painted = null;
  }
  get height() {
    return this.intrinsicHeight;
  }
  set height(value: number) {
    this.intrinsicHeight = value;
    this.dimensionWrites.push(["height", value]);
    this.painted = null;
  }

  setAttribute() {}
  getContext(type: string) {
    const getImageData = (_x: number, _y: number, width: number, height: number) => ({
      data: new Uint8ClampedArray(width * height * 4).fill(255, 0, this.white * 4),
    });
    return type === "2d" ? { drawImage: this.drawImage, fillRect: () => {}, getImageData } : null;
  }
  getBoundingClientRect() {
    return { left: 10, top: 20, width: 400, height: 200 };
  }
  addEventListener(type: string, listener: Listener) {
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }
  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener);
  }
  /** What lies over it, and takes what a hand does there. */
  glass: FakeGlass | null = null;
  /** Events bubble up to the document, as they do from a real glass. */
  fire(type: string, event: object) {
    const dispatched = { target: this.glass, ...event } as never;
    for (const listener of this.listeners.get(type) ?? []) listener(dispatched);
    for (const listener of this.documentListeners.get(type) ?? []) listener(dispatched);
  }
  /** An event over the page around the picture. */
  fireOutside(type: string, event: object) {
    const dispatched = { target: { outside: true }, ...event } as never;
    for (const listener of this.documentListeners.get(type) ?? []) listener(dispatched);
  }
  remove() {
    if (this.parent?.over === this) this.parent.over = null;
    this.parent = null;
  }
}

class FakeGlass {
  readonly style: Record<string, string> = {};
  canvas!: FakeCanvas;
  addEventListener(type: string, listener: Listener) {
    this.canvas.addEventListener(type, listener);
  }
  removeEventListener(type: string, listener: Listener) {
    this.canvas.removeEventListener(type, listener);
  }
  remove() {}
}

class FakeContainer {
  readonly dataset: Record<string, string> = {};
  clientWidth = 800;
  /** What lies over the page. */
  over: FakeCanvas | null = null;
  readonly canvas = new FakeCanvas();
  readonly inputs = new Set<FakeTextarea>();
  readonly ownerDocument: FakeDocument = {
    addEventListener: (type, listener) => {
      const listeners = this.canvas.documentListeners.get(type) ?? new Set();
      listeners.add(listener);
      this.canvas.documentListeners.set(type, listeners);
    },
    removeEventListener: (type, listener) => {
      this.canvas.documentListeners.get(type)?.delete(listener);
    },
    activeElement: null,
    defaultView: { devicePixelRatio: 1 },
    createElement: (name: string) => {
      if (name === "canvas")
        return Object.assign(this.canvas, { ownerDocument: this.ownerDocument });
      if (name === "textarea") return new FakeTextarea(this.ownerDocument);
      if (name === "div") return new FakeGlass();
      throw new Error(`unexpected element ${name}`);
    },
    body: { appendChild: (input) => this.appendChild(input) },
  };

  appendChild(input: FakeTextarea) {
    input.parent = this;
    this.inputs.add(input);
    return input;
  }

  append(child: FakeCanvas, glass: FakeGlass) {
    this.over = child;
    child.parent = this;
    glass.canvas = child;
    child.glass = glass;
  }
}

function mouse(overrides: Record<string, unknown> = {}) {
  return {
    isTrusted: true,
    clientX: 210,
    clientY: 120,
    button: 0,
    buttons: 1,
    detail: 1,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    preventDefault: vi.fn(),
    ...overrides,
  };
}

function key(overrides: Record<string, unknown> = {}) {
  return {
    isTrusted: true,
    isComposing: false,
    key: "a",
    code: "KeyA",
    keyCode: 65,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    preventDefault: vi.fn(),
    ...overrides,
  };
}

function edit(overrides: Record<string, unknown> = {}) {
  return {
    isTrusted: true,
    isComposing: false,
    inputType: "insertText",
    data: "",
    cancelable: true,
    preventDefault: vi.fn(),
    ...overrides,
  };
}

function pixelInputFixture(options: Partial<PxViewOptions> = {}) {
  const container = new FakeContainer();
  const sent: Up[] = [];
  const image = new FakeImage();
  const view = createPxView({
    container: container as unknown as HTMLElement,
    send: (message) => sent.push(message),
    createImage: () => image as unknown as HTMLImageElement,
    ...options,
  });
  view.selectTab("tab-1");
  view.handle({ t: "mode", tab: "tab-1", mode: "px" });
  view.handle({ t: "px", tab: "tab-1", data: "first", w: 800, h: 400 });
  image.onload!();
  const input = [...container.inputs][0]!;
  return { container, view, input, image, sent };
}

it("knows a picture of the page from before the phone was turned, until the next one", () => {
  const { container, view, image } = pixelInputFixture();
  const { dataset } = container.canvas;
  expect(dataset.otherWidth).toBeUndefined();
  container.clientWidth = 400;
  view.resized();
  expect(dataset.otherWidth).toBeDefined();
  // One that was on its way still shows the wide page.
  for (const [w, h] of [
    [800, 400],
    [400, 800],
  ] as const) {
    view.handle({ t: "px", tab: "tab-1", data: "next", w, h });
    image.onload!();
    expect(dataset.otherWidth === undefined).toBe(w === 400);
  }
  // A keyboard that takes some of the height does not change what the page has where.
  view.resized();
  expect(dataset.otherWidth).toBeUndefined();
  view.destroy();
});

it("finds the page that lies under it once no picture has come for a while", () => {
  vi.useFakeTimers();
  try {
    const look = vi.fn();
    const { view, image } = pixelInputFixture({
      calm: (work) => work(),
      under: () => ({
        ...{ look, show: () => null, stands: () => true },
        ...{ lost: () => {}, rebase: () => {}, far: () => {}, end: () => {} },
      }),
    });
    const areas = [{ x: 0, y: 0, w: 800, h: 400, top: 100, max: 900, still: [] }];
    /** The page is asked about its newest picture, and answers. */
    const answers = () => {
      view.handle({ t: "px-asked", tab: "tab-1", answered: false });
      view.handle({ t: "px-areas", tab: "tab-1", areas });
      view.handle({ t: "px-asked", tab: "tab-1", answered: true });
    };
    answers();
    // Something on the page moves.
    for (let at = 0; at < 5; at++) {
      vi.advanceTimersByTime(500);
      view.handle({ t: "px", tab: "tab-1", data: "next", w: 800, h: 400 });
      image.onload!();
      answers();
    }
    expect(look).not.toHaveBeenCalled();
    vi.advanceTimersByTime(5_000);
    expect(look).toHaveBeenCalledTimes(1);
    // The page under it is another now.
    view.copied();
    vi.advanceTimersByTime(5_000);
    expect(look).toHaveBeenCalledTimes(2);
    view.copied();
    view.destroy();
    vi.advanceTimersByTime(5_000);
    expect(look).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

describe("selecting text in the picture", () => {
  const kinds = (sent: Up[]) =>
    sent.flatMap((message) => (message.t === "ptr" ? [[message.kind, message.vx]] : []));

  it("tells the page where the pointer ended before releasing", () => {
    vi.useFakeTimers();
    try {
      const { container, view, sent } = pixelInputFixture();
      container.canvas.fire("mousedown", mouse({ clientX: 110 }));
      container.canvas.fire("mousemove", mouse({ clientX: 150 }));
      container.canvas.fire("mousemove", mouse({ clientX: 170 }));
      container.canvas.fire("mouseup", mouse({ clientX: 170, buttons: 0 }));
      expect(kinds(sent)).toEqual([
        ["down", 200],
        ["move", 280],
        ["move", 320],
        ["up", 320],
      ]);
      view.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends hover moves about once a frame, the last of a burst included", () => {
    vi.useFakeTimers();
    try {
      const { container, view, sent } = pixelInputFixture();
      container.canvas.fire("mousemove", mouse({ clientX: 110, buttons: 0 }));
      vi.advanceTimersByTime(5);
      container.canvas.fire("mousemove", mouse({ clientX: 150, buttons: 0 }));
      expect(kinds(sent)).toEqual([["move", 200]]);
      vi.advanceTimersByTime(MOVE_INTERVAL_MS);
      expect(kinds(sent)).toEqual([
        ["move", 200],
        ["move", 280],
      ]);
      view.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps following a drag outside the picture until the button comes up", () => {
    const { container, view, sent } = pixelInputFixture();
    const outside = { clientX: 5000 };
    container.canvas.fireOutside("mousemove", mouse(outside));
    expect(sent).toHaveLength(0);

    container.canvas.fire("mousedown", mouse());
    container.canvas.fireOutside("mousemove", mouse(outside));
    container.canvas.fireOutside("mouseup", mouse({ ...outside, buttons: 0 }));
    expect(kinds(sent).map(([kind]) => kind)).toEqual(["down", "move", "up"]);

    sent.length = 0;
    container.canvas.fireOutside("mousemove", mouse(outside));
    container.canvas.fireOutside("mouseup", mouse({ ...outside, buttons: 0 }));
    expect(sent).toHaveLength(0);
    view.destroy();
  });

  it("passes a triple click on, which selects a paragraph", () => {
    const { container, view, sent } = pixelInputFixture();
    container.canvas.fire("mousedown", mouse({ detail: 3 }));
    expect(sent.at(-1)).toMatchObject({ t: "ptr", kind: "down", clicks: 3 });
    view.destroy();
  });
});

describe("P2 viewer pixel fallback", () => {
  it("forwards scaled touch pans to the original scroll target without clicking or opening IME", () => {
    const { container, view, input, sent } = pixelInputFixture();
    container.canvas.width = 800;
    container.canvas.height = 400;
    const touch = (x: number, y: number) => ({ target: container.canvas, clientX: x, clientY: y });
    container.canvas.fire("touchstart", { ...mouse(), touches: [touch(210, 120)] });
    container.canvas.fire("touchmove", { ...mouse(), touches: [touch(210, 70)] });
    container.canvas.fire("touchend", { ...mouse(), changedTouches: [touch(210, 70)] });
    expect(sent).toMatchObject([
      { t: "ptr", kind: "wheel", vx: 400, vy: 200, dx: 0, dy: 100, buttons: 0 },
    ]);
    expect(input.focus).not.toHaveBeenCalled();
    view.destroy();
  });

  it("forwards one touch tap and ignores its compatibility mouse events", () => {
    const { container, view, input, sent } = pixelInputFixture();
    const point = { target: container.canvas, clientX: 210, clientY: 120 };
    container.canvas.fire("touchstart", { ...mouse(), touches: [point] });
    container.canvas.fire("touchend", { ...mouse(), changedTouches: [point] });
    for (const type of ["mousemove", "mousedown", "mouseup"])
      container.canvas.fire(type, mouse({ sourceCapabilities: { firesTouchEvents: true } }));
    expect(sent.map((message) => (message.t === "ptr" ? message.kind : message.t))).toEqual([
      "move",
      "down",
      "up",
    ]);
    expect(input.focus).toHaveBeenCalledOnce();
    container.canvas.fire("mousedown", mouse({ sourceCapabilities: { firesTouchEvents: false } }));
    expect(sent).toHaveLength(4);
    view.destroy();
  });

  it("never turns a canceled or multi-touch gesture into a click", () => {
    const { container, view, input, sent } = pixelInputFixture();
    const point = { target: container.canvas, clientX: 210, clientY: 120 };
    container.canvas.fire("touchstart", { ...mouse(), touches: [point] });
    container.canvas.fire("touchcancel", { ...mouse(), changedTouches: [point] });
    container.canvas.fire("touchend", { ...mouse(), changedTouches: [point] });
    container.canvas.fire("touchstart", {
      ...mouse(),
      touches: [point, { ...point, clientX: 250 }],
    });
    container.canvas.fire("touchend", { ...mouse(), changedTouches: [point] });
    expect(sent).toEqual([]);
    expect(input.focus).not.toHaveBeenCalled();
    view.destroy();
  });
  it("focuses a native textarea after a pixel click and keeps composition preedit local", () => {
    const { container, view, input, sent } = pixelInputFixture();
    const click = mouse();
    container.canvas.fire("mousedown", click);
    expect(container.ownerDocument.activeElement).toBe(input);
    expect(input.className).toBe("px-ime-input");
    expect(input.style.left).toBe("210px");
    expect(input.style.top).toBe("120px");
    expect(click.preventDefault).toHaveBeenCalled();
    sent.length = 0;

    const initialPinyinKey = key({ key: "f", code: "KeyF" });
    input.fire("keydown", initialPinyinKey);
    expect(initialPinyinKey.preventDefault).not.toHaveBeenCalled();
    input.fire("compositionstart", { isTrusted: true, data: "" });
    input.fire("compositionupdate", { isTrusted: true, data: "fenxi" });
    input.fire("keydown", key({ key: "n", code: "KeyN", isComposing: true }));
    input.fire(
      "input",
      edit({ inputType: "insertCompositionText", data: "fenxi", isComposing: true }),
    );
    input.fire("keydown", key({ key: "Enter", code: "Enter", isComposing: true }));
    input.fire("input", edit({ inputType: "insertCompositionText", data: "分析" }));
    expect(sent).toEqual([]);
    input.fire("compositionend", { isTrusted: true, data: "分析" });
    input.fire("input", edit({ data: "分析" }));
    input.fire("keyup", key({ key: "Enter", code: "Enter" }));
    expect(sent).toEqual([{ t: "text", tab: "tab-1", insert: "分析" }]);
    expect(input.value).toBe("");
    view.destroy();
  });

  it("sends a word still in composition before a tap, once", () => {
    const { container, view, input, sent } = pixelInputFixture();
    const point = { target: container.canvas, clientX: 210, clientY: 120 };
    container.canvas.fire("touchstart", { ...mouse(), touches: [point] });
    container.canvas.fire("touchend", { ...mouse(), changedTouches: [point] });
    sent.length = 0;
    // An Android keyboard keeps the whole password in composition.
    input.fire("compositionstart", { isTrusted: true, data: "" });
    input.value = "Secret12";
    input.fire(
      "input",
      edit({ inputType: "insertCompositionText", data: "Secret12", isComposing: true }),
    );
    expect(sent).toEqual([]);
    // Tapping the page's sign-in button.
    container.canvas.fire("touchstart", { ...mouse(), touches: [point] });
    container.canvas.fire("touchend", { ...mouse(), changedTouches: [point] });
    expect(sent.map((message) => message.t)).toEqual(["text", "ptr", "ptr", "ptr"]);
    expect(sent[0]).toEqual({ t: "text", tab: "tab-1", insert: "Secret12" });
    expect(input.blur).toHaveBeenCalledOnce();
    expect(container.ownerDocument.activeElement).toBe(input);
    view.destroy();
  });

  it("releases on the page the keys still held when the view goes away", () => {
    const { container, view, input, sent } = pixelInputFixture();
    container.canvas.fire("focus", {});
    input.fire("keydown", key({ key: "Shift", code: "ShiftLeft" }));
    input.fire("keydown", key({ key: "ArrowDown", code: "ArrowDown" }));
    input.fire("keyup", key({ key: "ArrowDown", code: "ArrowDown" }));
    sent.length = 0;
    view.destroy();
    expect(sent).toMatchObject([{ t: "key", kind: "up", key: "Shift", code: "ShiftLeft" }]);
  });

  it("sends a pending composition when the view goes away", () => {
    const { container, view, input, sent } = pixelInputFixture();
    container.canvas.fire("focus", {});
    input.fire("compositionstart", { isTrusted: true, data: "" });
    input.value = "half";
    input.fire(
      "input",
      edit({ inputType: "insertCompositionText", data: "half", isComposing: true }),
    );
    view.destroy();
    expect(sent).toEqual([{ t: "text", tab: "tab-1", insert: "half" }]);
  });

  it("submits repeated compositions once each and continues with English and navigation keys", () => {
    const { container, view, input, sent } = pixelInputFixture();
    container.canvas.fire("focus", {});
    expect(container.ownerDocument.activeElement).toBe(input);
    for (let index = 0; index < 2; index++) {
      input.fire("compositionstart", { isTrusted: true, data: "" });
      input.fire("compositionend", { isTrusted: true, data: "问题" });
      input.fire("beforeinput", edit({ inputType: "insertFromComposition", data: "问题" }));
      input.fire("input", edit({ data: "问题" }));
    }
    for (const character of "AI") {
      input.fire("keydown", key({ key: character, code: `Key${character}` }));
      input.value = character;
      input.fire("input", edit({ data: character }));
      input.fire("keyup", key({ key: character, code: `Key${character}` }));
    }
    input.fire("keydown", key({ key: "Enter", code: "Enter" }));
    input.fire("keyup", key({ key: "Enter", code: "Enter" }));
    expect(sent).toEqual([
      { t: "text", tab: "tab-1", insert: "问题" },
      { t: "text", tab: "tab-1", insert: "问题" },
      { t: "text", tab: "tab-1", insert: "A" },
      { t: "text", tab: "tab-1", insert: "I" },
      { t: "key", tab: "tab-1", kind: "down", key: "Enter", code: "Enter", mods: 0 },
      { t: "key", tab: "tab-1", kind: "up", key: "Enter", code: "Enter", mods: 0 },
    ]);
    view.destroy();
  });

  it("uses local paste once without forwarding Ctrl-V or canceled IME text", () => {
    const { view, input, sent } = pixelInputFixture();
    input.fire("compositionstart", { isTrusted: true, data: "" });
    input.value = "weizhengshi";
    input.fire("compositionend", { isTrusted: true, data: "" });
    input.fire("keydown", key({ key: "v", code: "KeyV", ctrlKey: true }));
    const paste = {
      isTrusted: true,
      clipboardData: { getData: () => "粘贴\nlocal" },
      preventDefault: vi.fn(),
    };
    input.fire("paste", paste);
    input.fire("input", edit({ inputType: "insertFromPaste", data: "粘贴\nlocal" }));
    input.fire("keyup", key({ key: "v", code: "KeyV", ctrlKey: true }));
    expect(paste.preventDefault).toHaveBeenCalled();
    expect(sent).toEqual([{ t: "text", tab: "tab-1", insert: "粘贴\nlocal" }]);
    view.destroy();
  });

  it("hands on a picture that is pasted, and types no text for it", () => {
    const pasted = vi.fn();
    const { view, input, sent } = pixelInputFixture({ onPasteFiles: pasted });
    const picture = new File(["…"], "image.png", { type: "image/png" });
    const paste = {
      isTrusted: true,
      clipboardData: { getData: () => "", items: [], files: [picture] },
      preventDefault: vi.fn(),
    };
    input.fire("paste", paste);
    expect(pasted).toHaveBeenCalledExactlyOnceWith("tab-1", [picture]);
    expect(paste.preventDefault).toHaveBeenCalled();
    expect(sent).toEqual([]);
    // In the middle of a word, that goes on.
    input.fire("compositionstart", { isTrusted: true, data: "" });
    input.value = "ni";
    input.fire("paste", paste);
    expect(input.value).toBe("ni");
    view.destroy();
  });

  it("accepts committed native input without key events and ignores synthetic composition", () => {
    const { view, input, sent } = pixelInputFixture();
    input.fire("compositionstart", { isTrusted: false, data: "" });
    input.fire("compositionend", { isTrusted: false, data: "synthetic" });
    input.value = "输入";
    input.fire("input", edit({ data: null }));
    expect(sent).toEqual([{ t: "text", tab: "tab-1", insert: "输入" }]);
    expect(input.value).toBe("");
    view.destroy();
  });

  it("accepts an untrusted native end only for the exact preedit proven by trusted events", () => {
    const { view, input, sent } = pixelInputFixture();
    input.fire("compositionstart", { isTrusted: true, data: "" });
    input.fire("compositionupdate", { isTrusted: true, data: "fenxi" });
    input.fire(
      "input",
      edit({ inputType: "insertCompositionText", data: "fenxi", isComposing: true }),
    );
    input.fire("compositionupdate", { isTrusted: true, data: "分析" });
    input.fire(
      "input",
      edit({ inputType: "insertCompositionText", data: "分析", isComposing: true }),
    );
    input.fire("compositionend", { isTrusted: false, data: "分析" });
    input.fire("compositionend", { isTrusted: false, data: "分析" });
    input.fire("input", edit({ data: "分析" }));
    input.fire("input", edit({ data: "AI" }));
    expect(sent).toEqual([
      { t: "text", tab: "tab-1", insert: "分析" },
      { t: "text", tab: "tab-1", insert: "AI" },
    ]);
    view.destroy();
  });

  it("rejects synthetic or mismatched composition ends without trusting their data", () => {
    const { view, input, sent } = pixelInputFixture();
    input.fire("compositionstart", { isTrusted: false, data: "" });
    input.fire("compositionupdate", { isTrusted: false, data: "synthetic" });
    input.fire("input", edit({ isTrusted: false, data: "synthetic", isComposing: true }));
    input.fire("compositionend", { isTrusted: false, data: "synthetic" });
    expect(sent).toEqual([]);

    input.fire("compositionstart", { isTrusted: true, data: "" });
    input.fire(
      "input",
      edit({ inputType: "insertCompositionText", data: "分析", isComposing: true }),
    );
    input.fire("compositionend", { isTrusted: false, data: "different" });
    expect(sent).toEqual([]);
    input.fire("compositionend", { isTrusted: false, data: "分析" });
    expect(sent).toEqual([{ t: "text", tab: "tab-1", insert: "分析" }]);
    view.destroy();
  });

  it("can prove a native composition without start and cancels empty ends without locking input", () => {
    const { view, input, sent } = pixelInputFixture();
    input.fire(
      "input",
      edit({ inputType: "insertCompositionText", data: "分析", isComposing: true }),
    );
    input.fire("compositionend", { isTrusted: false, data: "分析" });
    input.fire("input", edit({ data: "分析" }));
    input.fire("compositionstart", { isTrusted: true, data: "" });
    input.fire(
      "input",
      edit({ inputType: "insertCompositionText", data: "cancel", isComposing: true }),
    );
    input.fire("compositionend", { isTrusted: false, data: "" });
    input.fire("input", edit({ data: "AI" }));
    input.fire("compositionend", { isTrusted: false, data: "cancel" });
    expect(sent).toEqual([
      { t: "text", tab: "tab-1", insert: "分析" },
      { t: "text", tab: "tab-1", insert: "AI" },
    ]);
    view.destroy();
  });

  it("removes native IME state and ignores late commits on mode changes, tab changes, and teardown", () => {
    const { container, view, input, image, sent } = pixelInputFixture();
    input.fire("compositionstart", { isTrusted: true, data: "" });
    const lateCommit = [...input.listeners.get("compositionend")!][0]!;
    view.handle({ t: "mode", tab: "tab-1", mode: "dom" });
    expect(container.inputs.size).toBe(0);
    expect([...input.listeners.values()].every((listeners) => listeners.size === 0)).toBe(true);
    lateCommit({ isTrusted: true, data: "late" } as never);

    view.handle({ t: "mode", tab: "tab-1", mode: "px" });
    view.handle({ t: "px", tab: "tab-1", data: "again", w: 800, h: 400 });
    image.onload!();
    const secondInput = [...container.inputs][0]!;
    secondInput.fire("compositionstart", { isTrusted: true, data: "" });
    view.selectTab("tab-2");
    expect(container.inputs.size).toBe(0);
    secondInput.fire("compositionend", { isTrusted: true, data: "old tab" });
    view.handle({ t: "mode", tab: "tab-2", mode: "px" });
    view.handle({ t: "px", tab: "tab-2", data: "new tab", w: 800, h: 400 });
    image.onload!();
    const thirdInput = [...container.inputs][0]!;
    thirdInput.fire("compositionstart", { isTrusted: true, data: "" });
    view.destroy();
    expect(container.inputs.size).toBe(0);
    thirdInput.fire("compositionend", { isTrusted: true, data: "after destruction" });
    expect(sent).toEqual([]);
  });

  it("paints JPEG frames over the page, sends raw viewport input, and goes without a trace", () => {
    const container = new FakeContainer();
    const images: FakeImage[] = [];
    const sent: Up[] = [];
    const onPaint = vi.fn();
    const view = createPxView({
      container: container as unknown as HTMLElement,
      send: (message) => sent.push(message),
      onPaint,
      createImage: () => {
        const image = new FakeImage();
        images.push(image);
        return image as unknown as HTMLImageElement;
      },
    });

    view.selectTab("tab-1");
    view.handle({ t: "mode", tab: "tab-1", mode: "px" });
    view.handle({ t: "px", tab: "tab-1", data: "broken", w: 800, h: 400 });
    images[0]!.onerror!();
    view.handle({ t: "px", tab: "tab-1", data: "jpeg-base64", w: 800, h: 400 });
    expect(container.over).toBeNull();
    expect(onPaint).not.toHaveBeenCalled();
    expect(images[1]?.src).toBe("data:image/jpeg;base64,jpeg-base64");

    images[1]!.onload!();
    expect(container.over).toBe(container.canvas);
    expect(onPaint).toHaveBeenCalledOnce();
    expect(container.canvas.width).toBe(800);
    expect(container.canvas.height).toBe(400);
    expect(container.canvas.drawImage).toHaveBeenCalledWith(images[1], 0, 0, 800, 400);

    container.canvas.fire("mousedown", mouse());
    expect(sent).toEqual([
      {
        t: "ptr",
        tab: "tab-1",
        kind: "down",
        nodeId: -1,
        rx: 0,
        ry: 0,
        vx: 400,
        vy: 200,
        button: 0,
        buttons: 1,
        mods: 0,
        clicks: 1,
      },
    ]);

    view.handle({ t: "mode", tab: "tab-1", mode: "dom" });
    expect(view.getCanvas()).toBeNull();
    expect(container.over).toBeNull();
    expect(container.canvas.listeners.get("mousedown")?.size).toBe(0);

    view.handle({ t: "px", tab: "tab-1", data: "late", w: 1, h: 1 });
    expect(images).toHaveLength(2);
  });

  it("keeps the painted frame while decoding and coalesces a burst without starving the decoder", async () => {
    const container = new FakeContainer();
    const images: FakeImage[] = [];
    const view = createPxView({
      container: container as unknown as HTMLElement,
      send: vi.fn(),
      createImage: () => {
        const image = new FakeImage();
        images.push(image);
        return image as unknown as HTMLImageElement;
      },
    });
    const decode = async (image: FakeImage) => {
      const onload = image.onload;
      await Promise.resolve();
      onload?.();
    };
    view.selectTab("tab-1");
    view.handle({ t: "mode", tab: "tab-1", mode: "px" });
    view.handle({ t: "px", tab: "tab-1", data: "first", w: 800, h: 400 });
    await decode(images[0]!);
    expect(container.canvas.painted).toBe(images[0]);
    expect(container.canvas.dimensionWrites).toHaveLength(2);

    view.handle({ t: "px", tab: "tab-1", data: "decoding", w: 800, h: 400 });
    const inFlight = images[1]!.onload;
    for (let index = 0; index < 100; index++) {
      view.handle({ t: "px", tab: "tab-1", data: `pending-${index}`, w: 1024, h: 600 });
    }
    expect(images).toHaveLength(2);
    expect(images[1]!.onload).toBe(inFlight);
    expect(container.canvas.painted).toBe(images[0]);
    expect(container.canvas.dimensionWrites).toHaveLength(2);

    await decode(images[1]!);
    expect(container.canvas.painted).toBe(images[1]);
    expect(container.canvas.dimensionWrites).toHaveLength(2);
    expect(images).toHaveLength(3);
    expect(images[2]!.src).toBe("data:image/jpeg;base64,pending-99");
    expect(container.canvas.width).toBe(800);
    expect(container.canvas.height).toBe(400);

    await decode(images[2]!);
    expect(container.canvas.painted).toBe(images[2]);
    expect(container.canvas.dimensionWrites).toEqual([
      ["width", 800],
      ["height", 400],
      ["width", 1024],
      ["height", 600],
    ]);
    expect(container.canvas.drawImage.mock.calls.map(([image]) => image.src)).toEqual([
      "data:image/jpeg;base64,first",
      "data:image/jpeg;base64,decoding",
      "data:image/jpeg;base64,pending-99",
    ]);
    view.destroy();
  });

  it.each([
    ["a pixel for each of the screen's is drawn on just those", 1.5, 2560, "1706.6666666666667px"],
    ["fewer pixels than the screen has fills the box", 1.5, 1707, ""],
    ["twice as many as CSS pixels fills a box of whole pixels", 2, 3414, "1707px"],
  ])("a picture with %s", (_, density, pixels, width) => {
    const { container, view, image } = pixelInputFixture();
    container.ownerDocument.defaultView.devicePixelRatio = density;
    const height = Math.floor((775 * pixels) / 1707 / 2) * 2;
    Object.assign(image, { naturalWidth: pixels, naturalHeight: height });
    view.handle({ t: "px", tab: "tab-1", data: "page", w: 1707, h: 775 });
    image.onload!();
    expect(container.canvas.width).toBe(pixels);
    expect(container.canvas.style.width).toBe(width);
    view.destroy();
  });

  /** A picture view whose decoder gives a frame out when it is told to. */
  const videoFixture = () => {
    const outputs: ((frame: unknown) => void)[] = [];
    vi.stubGlobal(
      "VideoDecoder",
      class {
        state = "unconfigured";
        decodeQueueSize = 0;
        constructor(private init: { output(frame: unknown): void }) {}
        configure() {
          this.state = "configured";
        }
        decode({ timestamp }: { timestamp: number }) {
          outputs.push(() =>
            this.init.output({ timestamp, displayWidth: 800, displayHeight: 400, close() {} }),
          );
        }
        close() {
          this.state = "closed";
        }
      },
    );
    vi.stubGlobal(
      "EncodedVideoChunk",
      class {
        timestamp: number;
        constructor({ timestamp }: { timestamp: number }) {
          this.timestamp = timestamp;
        }
      },
    );
    vi.stubGlobal("requestAnimationFrame", () => 0);
    const fixture = pixelInputFixture();
    const { view } = fixture;
    const file = (data: string) =>
      view.handle({ t: "px", tab: "tab-1", data, w: 800, h: 400, sharp: true });
    const video = (seq: number) =>
      view.handle({
        ...{ t: "vid", tab: "tab-1", seq, key: seq === 1, w: 800, h: 400 },
        data: new Uint8Array(1),
      });
    view.handle({ t: "vid-cfg", tab: "tab-1", codec: "avc1.64001f", description: "" });
    return { ...fixture, outputs, file, video };
  };

  it("reads a video frame no more often when more of a still page has changed", () => {
    const { view, container, image, outputs, file, video } = videoFixture();
    const reads = (parts: number, seq: number) => {
      container.canvas.white = 0;
      file("still");
      image.onload!();
      container.canvas.drawImage.mockClear();
      container.canvas.white = parts;
      video(seq);
      outputs.shift()!(undefined);
      const drawn = container.canvas.drawImage.mock.calls;
      expect(drawn.length).toBeGreaterThan(parts);
      return drawn.filter(([source]) => "displayWidth" in source).length;
    };
    const few = reads(3, 1);
    expect(reads(30, 2)).toBe(few);
    view.destroy();
    vi.unstubAllGlobals();
  });

  it("shows a still page's own picture after the video frames that came before it", () => {
    const { view, container, image, outputs, file, video } = videoFixture();
    video(1);
    video(2);
    image.src = "";
    file("still");
    // Its turn has not come: two frames from before it are in the decoder.
    expect(image.src).toBe("");
    for (const output of outputs.splice(0)) output(undefined);
    expect(image.src).toContain("still");
    image.onload!();
    expect(container.canvas.painted).toBe(image);

    // One that a video frame has overtaken is of a place the page has left while a scroll is on.
    const areas = [{ x: 0, y: 0, w: 800, h: 400, top: 100, max: 900, still: [] }];
    view.handle({ t: "px-areas", tab: "tab-1", areas });
    container.canvas.fire("wheel", mouse({ deltaX: 0, deltaY: 60 }));
    file("late");
    video(3);
    for (const output of outputs.splice(0)) output(undefined);
    const shown = container.canvas.drawImage.mock.calls.length;
    image.onload!();
    expect(container.canvas.drawImage.mock.calls.length).toBe(shown);
    view.destroy();
    vi.unstubAllGlobals();
  });

  it("preserves the last picture on decode failure and ignores late callbacks after a tab switch or destruction", async () => {
    const container = new FakeContainer();
    const images: FakeImage[] = [];
    const view = createPxView({
      container: container as unknown as HTMLElement,
      send: vi.fn(),
      createImage: () => {
        const image = new FakeImage();
        images.push(image);
        return image as unknown as HTMLImageElement;
      },
    });
    view.selectTab("tab-1");
    view.handle({ t: "mode", tab: "tab-1", mode: "px" });
    view.handle({ t: "px", tab: "tab-1", data: "last-good", w: 800, h: 400 });
    images[0]!.onload?.();
    view.handle({ t: "px", tab: "tab-1", data: "broken", w: 1200, h: 900 });
    view.handle({ t: "px", tab: "tab-1", data: "waiting", w: 640, h: 480 });
    await Promise.resolve();
    images[1]!.onerror?.();
    expect(container.canvas.painted).toBe(images[0]);
    expect(container.canvas.dimensionWrites).toHaveLength(2);
    expect(images).toHaveLength(3);

    const afterSwitch = images[2]!.onload;
    view.selectTab("tab-2");
    await Promise.resolve();
    afterSwitch?.();
    expect(container.canvas.drawImage).toHaveBeenCalledTimes(1);
    expect(container.canvas.dimensionWrites).toHaveLength(2);

    view.handle({ t: "mode", tab: "tab-2", mode: "px" });
    view.handle({ t: "px", tab: "tab-2", data: "new-tab", w: 640, h: 480 });
    view.handle({ t: "px", tab: "tab-2", data: "never-decoded", w: 640, h: 480 });
    const afterDestroy = images[3]!.onload;
    view.destroy();
    await Promise.resolve();
    afterDestroy?.();
    expect(container.canvas.drawImage).toHaveBeenCalledTimes(1);
    expect(images).toHaveLength(4);
    expect(view.getCanvas()).toBeNull();
  });

  it("shows a tab's last picture again at once, until its next one is here", () => {
    const container = new FakeContainer();
    const canvases: FakeCanvas[] = [];
    const create = container.ownerDocument.createElement;
    container.ownerDocument.createElement = (name: string) => {
      if (name !== "canvas") return create(name);
      const canvas = Object.assign(new FakeCanvas(), { ownerDocument: container.ownerDocument });
      canvases.push(canvas);
      return canvas;
    };
    let image!: FakeImage;
    const send = vi.fn();
    const view = createPxView({
      container: container as unknown as HTMLElement,
      send,
      createImage: () => (image = new FakeImage()) as unknown as HTMLImageElement,
    });
    const picture = (tab: string) => {
      view.handle({ t: "mode", tab, mode: "px" });
      view.handle({ t: "px", tab, data: "jpeg", w: 800, h: 400 });
      const fields = [{ x: 1, y: 2, w: 30, h: 40 }];
      view.handle({ t: "px-areas", tab, areas: [], fields });
      image.onload!();
    };
    view.selectTab("tab-1");
    picture("tab-1");
    view.selectTab("tab-2");
    expect(container.over).toBeNull();
    picture("tab-2");

    view.selectTab("tab-1");
    expect(container.over).toBe(canvases[0]);
    // The fields of the page are seen through it, and nothing else reaches the page from it.
    expect(view.getCanvas()).toBe(canvases[0]);
    expect(view.said("tab-1")).toMatchObject({ fields: [{ x: 1, y: 2, w: 30, h: 40 }] });
    send.mockClear();
    canvases[0]!.fire("mousedown", mouse());
    expect(send).not.toHaveBeenCalled();
    // Left again before the next one is here.
    view.selectTab("tab-3");
    expect(container.over).toBeNull();
    view.selectTab("tab-1");
    expect(container.over).toBe(canvases[0]);
    picture("tab-1");
    expect(container.over).toBe(view.getCanvas());
    expect(container.over).not.toBe(canvases[0]);

    // The phone has been turned since that tab was left.
    container.clientWidth = 400;
    view.selectTab("tab-2");
    expect(container.over).toBe(canvases[1]);
    expect(canvases[1]!.dataset.otherWidth).toBeDefined();
    view.handle({ t: "mode", tab: "tab-2", mode: "dom" });
    expect(container.over).toBeNull();
    // Page mode in one tab ends the pictures of the others, too.
    view.handle({ t: "mode", tab: "tab-1", mode: "dom" });
    view.selectTab("tab-1");
    expect(container.over).toBeNull();
    view.destroy();
  });

  it("lays nothing over the page until there is a picture", () => {
    const container = new FakeContainer();
    const view = createPxView({
      container: container as unknown as HTMLElement,
      send: vi.fn(),
    });

    view.selectTab("tab-1");
    view.handle({ t: "mode", tab: "tab-1", mode: "dom" });
    view.selectTab("tab-2");
    view.handle({ t: "mode", tab: "tab-2", mode: "px" });

    expect(container.over).toBeNull();
  });
});
