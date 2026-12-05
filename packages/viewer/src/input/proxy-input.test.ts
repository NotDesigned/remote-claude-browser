// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { editHash, type Up } from "@mirror/protocol";
import { createPredictOverlay, createProxyLab } from "./predict-overlay";
import { BLUR_GRACE_MS, createProxyInput, proxyWindow, WINDOW_BEFORE } from "./proxy-input";
import { FakeDocument, FakeElement, fakeEvent, typeInto } from "./proxy-test-dom";
import type { SettledAck } from "./input-seq";

function setup() {
  const doc = new FakeDocument();
  const replayField = new FakeElement("div", doc);
  replayField.isContentEditable = true;
  replayField.setAttribute("contenteditable", "true");
  replayField.textContent = "";
  const replayText = { value: "" };
  // A contenteditable replay field: its text is one text node.
  Object.defineProperty(replayField, "childNodes", {
    get: () => [{ nodeType: 3, nodeName: "#text", textContent: replayText.value, childNodes: [] }],
  });
  const password = new FakeElement("input", doc);
  password.type = "password";
  const sent: Up[] = [];
  let stamped = 0;
  let settled = 0;
  const lab = createProxyLab();
  const timers: Array<() => void> = [];
  const overlay = createPredictOverlay({
    doc: doc as never,
    node: (id) => (id === 7 ? replayField : id === 8 ? password : null) as never,
    rtt: () => 100,
    lab,
    measure: { caret: () => null, rects: () => [] },
  });
  const proxy = createProxyInput({
    doc: doc as never,
    tab: () => "t",
    send: (message) => {
      if ("iseq" in message) throw new Error("the socket stamps");
      sent.push(message);
      stamped += 1;
      return true;
    },
    lastStamped: () => stamped,
    outstanding: () => stamped - settled,
    overlay,
    node: (id) => (id === 7 ? replayField : id === 8 ? password : null) as never,
    idOf: (node) => (node === (replayField as never) ? 7 : node === (password as never) ? 8 : -1),
    lab,
    // A press at x is at offset x.
    offsetAt: (_field, clientX) => clientX,
    setTimer: (callback) => {
      timers.push(callback);
      return timers.length;
    },
    clearTimer: (timer) => {
      timers[(timer as number) - 1] = () => undefined;
    },
  });
  proxy.remoteFocus({ id: 7, editable: true });
  proxy.focus();
  const settle = (text: string, sel = text.length, extra: Partial<SettledAck> = {}) => {
    settled = stamped;
    proxy.settled({
      tab: "t",
      iseq: stamped,
      mode: "page",
      fenced: true,
      edit: { node: 7, len: text.length, hash: editHash(text), sel: [sel, sel] },
      failed: [],
      failedValue: false,
      final: true,
      ...extra,
    });
  };
  return {
    doc,
    proxy,
    overlay,
    sent,
    lab,
    replayText,
    replayField,
    password,
    settle,
    timers,
    field: () => proxy.element as unknown as FakeElement,
  };
}

const key = (k: string, code = `Key${k.toUpperCase()}`, init: Record<string, unknown> = {}) =>
  fakeEvent("keydown", { key: k, code, keyCode: 65, ...init });

describe("proxy input", () => {
  it("is a focused field in the viewer document, outside the replay", () => {
    const { doc, field } = setup();
    expect(doc.activeElement).toBe(field());
    expect(field().tagName).toBe("TEXTAREA");
    expect(field().getAttribute("data-proxy-input")).toBe("true");
    expect(field().style.opacity).toBe("0");
    expect(field().style.fontSize).toBe("16px");
  });

  it("sends a typed key as that key with its text, and predicts it", () => {
    const { field, sent, overlay } = setup();
    const down = field().emit(key("a"));
    expect(down.defaultPrevented).toBe(false);
    typeInto(field(), "a");
    expect(sent).toEqual([
      { t: "key", tab: "t", kind: "down", key: "a", code: "KeyA", mods: 0, text: "a" },
      { t: "key", tab: "t", kind: "up", key: "a", code: "KeyA", mods: 0 },
    ]);
    expect(overlay.pending()).toBe(1);
    expect(overlay.state().chip).toBe("a");
  });

  it("sends a soft keyboard's text, with no key, as text", () => {
    const { field, sent } = setup();
    typeInto(field(), "hello ");
    expect(sent).toEqual([{ t: "text", tab: "t", insert: "hello " }]);
  });

  it("sends nothing while an IME composes and the commit once", () => {
    const { field, sent, overlay } = setup();
    field().emit(fakeEvent("compositionstart", { data: "" }));
    field().value = "ni";
    field().emit(fakeEvent("compositionupdate", { data: "ni" }));
    field().emit(fakeEvent("input", { isComposing: true, data: "ni" }));
    expect(sent).toEqual([]);
    expect(overlay.state().chip).toBe("ni");
    typeInto(field(), "你好", 2, { isComposing: true, data: "你好" });
    field().emit(fakeEvent("compositionend", { data: "你好" }));
    expect(sent).toEqual([{ t: "text", tab: "t", insert: "你好" }]);
    // Chromium's input after compositionend repeats it: nothing more goes.
    typeInto(field(), "你好", 2, { inputType: "insertText", data: "你好" });
    expect(sent).toHaveLength(1);
  });

  it("draws a preedit next to an emoji whole, never half a surrogate pair", () => {
    const { field, settle, replayText, overlay } = setup();
    typeInto(field(), "😀");
    replayText.value = "😀";
    settle("😀");
    field().emit(fakeEvent("compositionstart", { data: "" }));
    // 😁 before 😀: both start with the same high surrogate.
    field().value = "😁😀";
    field().emit(fakeEvent("compositionupdate", { data: "😁" }));
    field().emit(fakeEvent("input", { isComposing: true, data: "😁" }));
    expect(overlay.state().chip).toBe("😁");
  });

  it("ignores an untrusted compositionend that is not the trusted preedit", () => {
    const { field, sent } = setup();
    field().emit(fakeEvent("compositionstart", { data: "" }));
    field().emit(fakeEvent("compositionupdate", { data: "ni" }));
    field().value = "evil";
    field().emit(fakeEvent("compositionend", { data: "evil", isTrusted: false }));
    expect(sent).toEqual([]);
  });

  it("sends Enter as a key with what the page will hold, and keeps the newline out", () => {
    const { field, sent } = setup();
    typeInto(field(), "hi");
    sent.length = 0;
    const enter = field().emit(fakeEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13 }));
    expect(enter.defaultPrevented).toBe(true);
    expect(sent[0]).toMatchObject({
      t: "key",
      kind: "down",
      key: "Enter",
      expect: { node: 7, len: 2, hash: editHash("hi") },
    });
    field().emit(fakeEvent("keyup", { key: "Enter", code: "Enter" }));
    expect(sent[1]).toMatchObject({ t: "key", kind: "up", key: "Enter" });
    expect(field().value).toBe("");
  });

  it("lets go of a sent message, so an autocorrect just after Enter edits nothing on the page", () => {
    const { field, sent } = setup();
    typeInto(field(), "meet teh");
    field().emit(fakeEvent("keydown", { key: "Enter", code: "Enter" }));
    expect(field().value).toBe("");
    sent.length = 0;
    // The keyboard replaces "teh" in what it still had: the proxy holds nothing to replace.
    typeInto(field(), "the");
    expect(sent).toEqual([{ t: "text", tab: "t", insert: "the" }]);
  });

  it("lets go of its text on release (a click on a send button)", () => {
    const { proxy, field, sent } = setup();
    typeInto(field(), "see teh");
    proxy.release();
    sent.length = 0;
    typeInto(field(), "the");
    expect(sent).toEqual([{ t: "text", tab: "t", insert: "the" }]);
  });

  it("is not refilled from the replay after release until a field is focused again", () => {
    const { proxy, field, replayText, settle } = setup();
    typeInto(field(), "see teh");
    proxy.release();
    replayText.value = "see teh";
    settle("see teh");
    expect(field().value).toBe("");
    proxy.focus();
    expect(field().value).toBe("see teh");
  });

  it("keeps the text on Shift+Enter, which adds a line", () => {
    const { field } = setup();
    typeInto(field(), "line");
    field().emit(fakeEvent("keydown", { key: "Enter", code: "Enter", shiftKey: true }));
    expect(field().value).toBe("line");
  });

  it("sends Shift+Enter with its modifier", () => {
    const { field, sent } = setup();
    field().emit(fakeEvent("keydown", { key: "Enter", code: "Enter", shiftKey: true }));
    expect(sent[0]).toMatchObject({ key: "Enter", mods: 8 });
  });

  it("sends a soft keyboard's Return (a line break with no key) as Enter", () => {
    const { field, sent } = setup();
    const event = field().emit(fakeEvent("beforeinput", { inputType: "insertLineBreak" }));
    expect(event.defaultPrevented).toBe(true);
    expect(sent.map((message) => message.t === "key" && `${message.kind} ${message.key}`)).toEqual([
      "down Enter",
      "up Enter",
    ]);
  });

  it("plans a Backspace the proxy did, and forwards one it cannot do", () => {
    const { field, sent } = setup();
    typeInto(field(), "ab");
    sent.length = 0;
    expect(field().emit(key("Backspace", "Backspace")).defaultPrevented).toBe(false);
    typeInto(field(), "a", 1, { inputType: "deleteContentBackward" });
    expect(sent.map((message) => message.t === "key" && `${message.kind} ${message.key}`)).toEqual([
      "down Backspace",
      "up Backspace",
    ]);
    sent.length = 0;
    field().value = "";
    field().setSelectionRange(0, 0);
    expect(field().emit(key("Backspace", "Backspace")).defaultPrevented).toBe(true);
    expect(sent).toMatchObject([{ t: "key", kind: "down", key: "Backspace" }]);
  });

  it("forwards arrows and shortcuts as keys and moves its own caret with an arrow", () => {
    const { field, sent } = setup();
    typeInto(field(), "abc");
    sent.length = 0;
    expect(field().emit(key("ArrowLeft", "ArrowLeft")).defaultPrevented).toBe(true);
    expect(field().selectionStart).toBe(2);
    expect(field().emit(key("a", "KeyA", { ctrlKey: true })).defaultPrevented).toBe(true);
    expect(sent.map((message) => message.t === "key" && message.key)).toEqual(["ArrowLeft", "a"]);
  });

  it("deletes in the middle of a word after an arrow, as the page's caret is there", () => {
    const { field, sent } = setup();
    typeInto(field(), "abcdef");
    sent.length = 0;
    for (let index = 0; index < 3; index++) field().emit(key("ArrowLeft", "ArrowLeft"));
    typeInto(field(), "abdef", 2, { inputType: "deleteContentBackward" });
    expect(sent.filter((message) => message.t === "key" && message.kind === "down")).toMatchObject([
      { key: "ArrowLeft" },
      { key: "ArrowLeft" },
      { key: "ArrowLeft" },
      { key: "Backspace" },
    ]);
  });

  it("becomes a password field for a password, with corrections off", () => {
    const { proxy, field, doc } = setup();
    proxy.remoteFocus({ id: 8, editable: true, password: true });
    expect(field().tagName).toBe("INPUT");
    expect(field().type).toBe("password");
    expect(doc.activeElement).toBe(field());
    expect(field().getAttribute("autocorrect")).toBe("off");
    expect(field().getAttribute("autocapitalize")).toBe("off");
    expect(field().getAttribute("spellcheck")).toBe("false");
  });

  it("follows a pressed password field before the page reports its focus", () => {
    const { proxy, overlay, field, password } = setup();
    proxy.pressed(password as never);
    expect(field().type).toBe("password");
    expect(overlay.target()).toEqual({ nodeId: 8, password: true });
  });

  it("mirrors the replay field's keyboard settings", () => {
    const { proxy, field, replayField } = setup();
    replayField.setAttribute("autocorrect", "off");
    replayField.setAttribute("inputmode", "email");
    replayField.setAttribute("enterkeyhint", "send");
    proxy.focus();
    expect(field().getAttribute("autocorrect")).toBe("off");
    expect(field().getAttribute("autocapitalize")).toBe("sentences");
    expect(field().getAttribute("inputmode")).toBe("email");
    expect(field().getAttribute("enterkeyhint")).toBe("send");
  });

  it("reseeds from the replay only when nothing is on its way", () => {
    const { proxy, field, replayText, settle } = setup();
    typeInto(field(), "hello");
    // The page cleared its composer after sending; the ack says so and the replay shows it.
    replayText.value = "";
    settle("");
    expect(field().value).toBe("");
    typeInto(field(), "x");
    replayText.value = "zzz";
    // "x" is not acknowledged yet: the replay's text does not replace it.
    proxy.replayApplied();
    expect(field().value).toBe("x");
  });

  it("writes the window around the caret, cut at a line", () => {
    const text = `${"a".repeat(100)}\nline two ${"b".repeat(80)}`;
    const window = proxyWindow(text, 121, 121);
    expect(window.value.startsWith("line two")).toBe(true);
    expect(window.start).toBe(101);
    expect(window.selStart).toBe(20);
    const long = "c".repeat(300);
    const cut = proxyWindow(long, 200, 200);
    expect(cut.value.length).toBe(WINDOW_BEFORE + 32);
  });

  it("blurs only after a grace when the page has no field focused", () => {
    const { proxy, doc, field, timers } = setup();
    proxy.remoteFocus({ id: 3, editable: false });
    expect(doc.activeElement).toBe(field());
    proxy.remoteFocus({ id: 7, editable: true });
    timers.forEach((run) => run());
    expect(doc.activeElement).toBe(field());
    proxy.remoteFocus({ id: 3, editable: false });
    timers.forEach((run) => run());
    expect(doc.activeElement).toBe(null);
    expect(BLUR_GRACE_MS).toBe(300);
  });

  it("counts a blur nobody asked for", () => {
    const { field, lab } = setup();
    field().blur();
    expect(lab.blurs).toBe(1);
  });

  it("commits an open composition on flush, once", () => {
    const { proxy, field, sent } = setup();
    field().emit(fakeEvent("compositionstart", { data: "" }));
    field().value = "wor";
    field().setSelectionRange(3, 3);
    field().emit(fakeEvent("compositionupdate", { data: "wor" }));
    proxy.flush();
    expect(sent).toEqual([{ t: "text", tab: "t", insert: "wor" }]);
    field().emit(fakeEvent("compositionend", { data: "wor" }));
    expect(sent).toHaveLength(1);
  });

  it("puts undelivered text back for the next edit to send", () => {
    const { proxy, field, sent } = setup();
    proxy.putBack("lost");
    expect(field().value).toBe("lost");
    expect(sent).toEqual([]);
    typeInto(field(), "lost!");
    expect(sent).toEqual([{ t: "text", tab: "t", insert: "lost!" }]);
  });

  it("sends an edit too big for presses as select all and the new text, when it holds it all", () => {
    const { field, sent, overlay, lab, replayText, settle } = setup();
    const before = "the quick brown fox jumps over the lazy dog and runs far away";
    typeInto(field(), before);
    replayText.value = before;
    settle(before);
    sent.length = 0;
    // An autocorrect that rewrites most of it, with the caret at its end.
    const after = "A slow red fox walked under a sleepy cat and stayed close by";
    typeInto(field(), after);
    expect(lab.planFallback).toBe(0);
    expect(sent).toEqual([
      { t: "key", tab: "t", kind: "down", key: "a", code: "KeyA", mods: 2 },
      { t: "key", tab: "t", kind: "up", key: "a", code: "KeyA", mods: 2 },
      { t: "text", tab: "t", insert: after },
    ]);
    expect(overlay.predicted()?.text).toBe(after);
  });

  it("selects all of the page's field when the keyboard selects all the proxy holds", () => {
    const { doc, field, sent, overlay, replayText, settle, timers } = setup();
    const text = "x".repeat(150);
    typeInto(field(), text);
    replayText.value = text;
    settle(text);
    sent.length = 0;
    // The window holds the last 64 code units; the keyboard's Select All selects them.
    expect(field().value).toHaveLength(64);
    field().selectionStart = 0;
    field().selectionEnd = 64;
    doc.emit(fakeEvent("selectionchange"));
    for (const timer of timers.splice(0)) timer();
    expect(sent).toEqual([
      { t: "key", tab: "t", kind: "down", key: "a", code: "KeyA", mods: 2 },
      { t: "key", tab: "t", kind: "up", key: "a", code: "KeyA", mods: 2 },
    ]);
    expect(overlay.predicted()).toMatchObject({ anchor: 0, caret: 150 });
    // The proxy now holds all of it, selected: Backspace deletes it all on the page too.
    expect(field().value).toBe(text);
    expect([field().selectionStart, field().selectionEnd]).toEqual([0, 150]);
    sent.length = 0;
    typeInto(field(), "", 0);
    expect(sent).toEqual([
      { t: "key", tab: "t", kind: "down", key: "Backspace", code: "Backspace", mods: 0 },
      { t: "key", tab: "t", kind: "up", key: "Backspace", code: "Backspace", mods: 0 },
    ]);
    expect(overlay.predicted()?.text).toBe("");
  });

  it("releases forwarded keys on dispose", () => {
    const { proxy, field, sent } = setup();
    field().emit(key("ArrowUp", "ArrowUp"));
    proxy.dispose();
    expect(sent.at(-1)).toMatchObject({ t: "key", kind: "up", key: "ArrowUp" });
    vi.restoreAllMocks();
  });
});

describe("proxy input: caret and selection", () => {
  /** "hello world" typed, on the page and in the replay, caret at its end. */
  function typed() {
    const context = setup();
    typeInto(context.field(), "hello world");
    context.replayText.value = "hello world";
    context.settle("hello world");
    context.sent.length = 0;
    return context;
  }
  const keysDown = (sent: Up[]) =>
    sent.flatMap((message) =>
      message.t === "key" && message.kind === "down"
        ? [`${message.mods & 8 ? "Shift+" : ""}${message.key}`]
        : [],
    );
  const selection = (field: FakeElement) => [field.selectionStart, field.selectionEnd];

  it("predicts an arrow's move at once, and the next character lands there", () => {
    const { field, overlay, sent } = typed();
    for (let index = 0; index < 5; index++) field().emit(key("ArrowLeft", "ArrowLeft"));
    expect(overlay.predicted()).toMatchObject({ caret: 6, anchor: 6 });
    expect(selection(field())).toEqual([6, 6]);
    expect(keysDown(sent)).toEqual(Array(5).fill("ArrowLeft"));
    sent.length = 0;
    field().emit(key("X", "KeyX"));
    typeInto(field(), "hello Xworld", 7);
    expect(keysDown(sent)).toEqual(["X"]);
    expect(overlay.predicted()).toMatchObject({ text: "hello Xworld", caret: 7 });
  });

  it("goes to the ends with Home and End, by words with Ctrl", () => {
    const { field, overlay } = typed();
    field().emit(key("Home", "Home"));
    expect(overlay.predicted()).toMatchObject({ caret: 0, anchor: 0 });
    expect(selection(field())).toEqual([0, 0]);
    field().emit(key("ArrowRight", "ArrowRight", { ctrlKey: true }));
    expect(overlay.predicted()?.caret).toBeGreaterThanOrEqual(5);
    field().emit(key("End", "End"));
    expect(overlay.predicted()).toMatchObject({ caret: 11, anchor: 11 });
  });

  it("keeps the column of a run of Up and Down presses, as the page does", () => {
    const { field, overlay } = typed();
    const again: boolean[] = [];
    overlay.vertical = (_head, _direction, keep) => {
      again.push(keep);
      return null;
    };
    field().emit(key("ArrowUp", "ArrowUp"));
    field().emit(key("ArrowDown", "ArrowDown"));
    field().emit(key("ArrowLeft", "ArrowLeft"));
    field().emit(key("ArrowUp", "ArrowUp"));
    expect(again).toEqual([false, true, false]);
  });

  it("extends a selection with Shift+arrows, and typing replaces it", () => {
    const { field, overlay, sent } = typed();
    for (let index = 0; index < 5; index++)
      field().emit(key("ArrowLeft", "ArrowLeft", { shiftKey: true }));
    expect(overlay.predicted()).toMatchObject({ caret: 6, anchor: 11 });
    expect(selection(field())).toEqual([6, 11]);
    expect(field().selectionDirection).toBe("backward");
    expect(keysDown(sent)).toEqual(Array(5).fill("Shift+ArrowLeft"));
    sent.length = 0;
    field().emit(key("X", "KeyX"));
    typeInto(field(), "hello X", 7);
    // The page has the selection too: the key types over it, nothing is deleted first.
    expect(keysDown(sent)).toEqual(["X"]);
    expect(overlay.predicted()).toMatchObject({ text: "hello X", caret: 7, anchor: 7 });
  });

  it("selects everything with Ctrl+A", () => {
    const { field, overlay, sent } = typed();
    field().emit(key("a", "KeyA", { ctrlKey: true }));
    expect(overlay.predicted()).toMatchObject({ caret: 11, anchor: 0 });
    expect(selection(field())).toEqual([0, 11]);
    expect(keysDown(sent)).toEqual(["a"]);
  });

  it("takes the page's selection from its ack, backward ones too", () => {
    const { field, overlay, settle } = typed();
    field().emit(key("ArrowLeft", "ArrowLeft", { shiftKey: true }));
    // The page made more of it than predicted (a word, say).
    settle("hello world", 11, {
      edit: { node: 7, len: 11, hash: editHash("hello world"), sel: [11, 6] },
    });
    expect(overlay.pending()).toBe(0);
    expect(overlay.predicted()).toMatchObject({ caret: 6, anchor: 11 });
    expect(selection(field())).toEqual([6, 11]);
    expect(field().selectionDirection).toBe("backward");
  });

  it("copies and cuts the selected text through the proxy's own events", () => {
    const { field, sent, overlay } = typed();
    for (let index = 0; index < 5; index++)
      field().emit(key("ArrowLeft", "ArrowLeft", { shiftKey: true }));
    sent.length = 0;
    // Ctrl+C is the proxy's own: not prevented, not sent to the page.
    expect(field().emit(key("c", "KeyC", { ctrlKey: true })).defaultPrevented).toBe(false);
    expect(sent).toEqual([]);
    const clipboard = new Map<string, string>();
    const clipboardData = { setData: (type: string, data: string) => clipboard.set(type, data) };
    expect(field().emit(fakeEvent("copy", { clipboardData })).defaultPrevented).toBe(true);
    expect(clipboard.get("text/plain")).toBe("world");
    clipboard.clear();
    expect(field().emit(key("x", "KeyX", { ctrlKey: true })).defaultPrevented).toBe(false);
    expect(field().emit(fakeEvent("cut", { clipboardData })).defaultPrevented).toBe(true);
    expect(clipboard.get("text/plain")).toBe("world");
    expect(keysDown(sent)).toEqual(["Backspace"]);
    expect(overlay.predicted()).toMatchObject({ text: "hello ", caret: 6 });
  });

  it("places the caret with a press, extends it with a drag, selects a word on a double press", () => {
    const { proxy, overlay, field, replayField } = typed();
    const press = (phase: "down" | "move" | "up", at: number, detail = 1, shift = false) =>
      proxy.pointer(replayField as never, { phase, clientX: at, clientY: 0, detail, shift });
    press("down", 3);
    expect(overlay.predicted()).toMatchObject({ caret: 3, anchor: 3 });
    expect(selection(field())).toEqual([3, 3]);
    press("move", 8);
    press("up", 8);
    expect(overlay.predicted()).toMatchObject({ caret: 8, anchor: 3 });
    expect(selection(field())).toEqual([3, 8]);
    // One prediction per gesture's input, not one per move.
    expect(overlay.pending()).toBe(1);
    press("down", 1, 1, true);
    expect(overlay.predicted()).toMatchObject({ caret: 1, anchor: 3 });
    press("up", 1);
    press("down", 8, 2);
    expect(overlay.predicted()).toMatchObject({ anchor: 6, caret: 11 });
    press("up", 8, 2);
  });

  it("follows a soft keyboard moving its caret with arrow presses", () => {
    const { field, sent, timers, overlay, doc } = typed();
    field().setSelectionRange(8, 8);
    doc.emit(fakeEvent("selectionchange"));
    timers.at(-1)!();
    expect(keysDown(sent)).toEqual(["ArrowLeft", "ArrowLeft", "ArrowLeft"]);
    expect(overlay.predicted()).toMatchObject({ caret: 8, anchor: 8 });
    sent.length = 0;
    // A selection made with the keyboard's handles: Shift held.
    field().setSelectionRange(6, 8);
    doc.emit(fakeEvent("selectionchange"));
    timers.at(-1)!();
    expect(keysDown(sent)).toEqual([
      "ArrowLeft",
      "ArrowLeft",
      "Shift+ArrowRight",
      "Shift+ArrowRight",
    ]);
    expect(overlay.predicted()).toMatchObject({ anchor: 6, caret: 8 });
    // Its own selection, set when it follows the page, sends nothing.
    sent.length = 0;
    doc.emit(fakeEvent("selectionchange"));
    timers.at(-1)!();
    expect(sent).toEqual([]);
  });
});

describe("a proxy that follows the page by itself sends the page nothing", () => {
  const run = (timers: Array<() => void>) => {
    for (const timer of timers.splice(0)) timer();
  };

  it("leaves a caret moved without the person in the proxy alone, on the page", () => {
    // Focused because the page focused its composer (focus-follow), never typed in.
    const { doc, field, sent, replayText, proxy, timers } = setup();
    replayText.value = "draft heard0 heard1";
    proxy.replayApplied();
    expect(field().value).toBe("draft heard0 heard1");
    sent.length = 0;
    // The browser or a keyboard puts the caret elsewhere in the field focused by script.
    field().setSelectionRange(0, 0);
    doc.emit(fakeEvent("selectionchange"));
    run(timers);
    expect(sent).toEqual([]);
    // The proxy goes back to where the page has its caret, so typing would land there.
    expect([field().selectionStart, field().selectionEnd]).toEqual([19, 19]);
  });

  it("sends nothing after a press elsewhere, while the page types into its composer", () => {
    const { doc, field, sent, replayText, settle, proxy, timers } = setup();
    typeInto(field(), "draft");
    replayText.value = "draft";
    settle("draft");
    // The person presses the page's mic button: the proxy lets go.
    proxy.release();
    sent.length = 0;
    // The page puts focus back into its composer and types what it hears; the viewer follows.
    proxy.remoteFocus({ id: 7, editable: true });
    proxy.focus();
    for (const heard of [" heard0", " heard1", " heard2"]) {
      replayText.value += heard;
      proxy.replayApplied();
      field().setSelectionRange(2, 2);
      doc.emit(fakeEvent("selectionchange"));
      run(timers);
    }
    expect(sent).toEqual([]);
  });

  it("follows the caret again once the person types or presses the field", () => {
    const { doc, field, sent, replayText, proxy, timers } = setup();
    replayText.value = "hello world";
    proxy.replayApplied();
    proxy.pressed(field() as never);
    sent.length = 0;
    field().setSelectionRange(8, 8);
    doc.emit(fakeEvent("selectionchange"));
    run(timers);
    expect(sent.filter((message) => message.t === "key" && message.kind === "down")).toHaveLength(
      3,
    );
  });
});

describe("proxy input: touch selection", () => {
  const long = Array.from({ length: 80 }, (_, index) => `word${index}`).join(" ");
  function typed(text = "hello world") {
    const context = setup();
    typeInto(context.field(), text);
    context.replayText.value = text;
    context.settle(text);
    context.sent.length = 0;
    return context;
  }
  const keysDown = (sent: Up[]) =>
    sent.flatMap((message) =>
      message.t === "key" && message.kind === "down"
        ? [`${message.mods & 8 ? "Shift+" : ""}${message.key}`]
        : [],
    );

  it("walks the page's selection to a dragged range with arrows, its anchor known", () => {
    const { proxy, overlay, replayField, sent } = typed();
    // A word selected (a long press: the proxy's double-press prediction).
    const press = { clientX: 1, clientY: 0, detail: 2, shift: false };
    proxy.pointer(replayField as never, { ...press, phase: "down" });
    proxy.pointer(replayField as never, { ...press, phase: "up" });
    expect(proxy.selection()).toMatchObject({ anchor: 0, head: 5 });
    sent.length = 0;
    // Its end handle dragged two further.
    expect(proxy.selectRange(0, 7)).toBe(true);
    expect(keysDown(sent)).toEqual(["ArrowLeft", ...Array(7).fill("Shift+ArrowRight")]);
    expect(overlay.predicted()).toMatchObject({ anchor: 0, caret: 7 });
    expect(proxy.selectedText()).toBe("hello w");
  });

  it("applies a dragged range from the page's selection, not the handle's preview", () => {
    const { proxy, overlay, sent } = typed();
    proxy.selectRange(6, 11);
    sent.length = 0;
    proxy.previewSelection(11, 2);
    expect(overlay.predicted()).toMatchObject({ anchor: 11, caret: 2 });
    expect(sent).toEqual([]);
    expect(proxy.selectRange(11, 2, { anchor: 6, head: 11 })).toBe(true);
    // To the end nearer the new anchor (11), then Shift+Left to 2.
    expect(keysDown(sent)).toEqual(["ArrowRight", ...Array(9).fill("Shift+ArrowLeft")]);
    expect(overlay.predicted()).toMatchObject({ anchor: 11, caret: 2 });
  });

  it("selects all through the select-all mapping, and refuses a walk too long", () => {
    const { proxy, sent } = typed(long);
    expect(proxy.selectRange(0, long.length)).toBe(true);
    expect(sent).toEqual([
      { t: "key", tab: "t", kind: "down", key: "a", code: "KeyA", mods: 2 },
      { t: "key", tab: "t", kind: "up", key: "a", code: "KeyA", mods: 2 },
    ]);
    sent.length = 0;
    expect(proxy.selectRange(1, long.length - 1, { anchor: 0, head: 0 })).toBe(false);
    expect(sent).toEqual([]);
  });

  it("copies the whole selected text, past the proxy's window", () => {
    const { proxy, field, replayText, settle, sent } = setup();
    // A long draft already in the page's field: the proxy holds a window at the caret (the end).
    replayText.value = long;
    settle(long);
    expect(field().value.length).toBeLessThan(long.length);
    expect(long.endsWith(field().value)).toBe(true);
    // Two words at the end, inside the window.
    expect(proxy.selectRange(long.length - 12, long.length)).toBe(true);
    expect(proxy.selectedText()).toBe(long.slice(-12));
    // To the anchor, then Shift+arrows to the head: 24 presses, and Ctrl+A.
    proxy.selectAll();
    expect(sent.filter((message) => message.t === "key" && message.kind === "down")).toHaveLength(
      25,
    );
    expect(proxy.selectedText()).toBe(long);
  });

  it("cuts with one Backspace over the page's selection, and types text at the caret", () => {
    const { proxy, overlay, sent } = typed();
    proxy.selectRange(6, 11);
    sent.length = 0;
    expect(proxy.deleteSelection()).toBe(true);
    expect(keysDown(sent)).toEqual(["Backspace"]);
    expect(overlay.predicted()).toMatchObject({ text: "hello ", caret: 6 });
    sent.length = 0;
    expect(proxy.deleteSelection()).toBe(false);
    proxy.insertText("there");
    expect(sent).toEqual([{ t: "text", tab: "t", insert: "there" }]);
    expect(overlay.predicted()).toMatchObject({ text: "hello there", caret: 11 });
  });

  it("types pasted text over a selection, replacing it", () => {
    const { proxy, overlay, sent } = typed();
    proxy.selectRange(0, 5);
    sent.length = 0;
    proxy.insertText("howdy");
    expect(sent).toEqual([{ t: "text", tab: "t", insert: "howdy" }]);
    expect(overlay.predicted()).toMatchObject({ text: "howdy world", caret: 5 });
  });

  it("has no selection for a password", () => {
    const { proxy, password } = setup();
    proxy.pressed(password as never);
    expect(proxy.selection()).toBeNull();
    expect(proxy.selectRange(0, 1)).toBe(false);
  });
});
