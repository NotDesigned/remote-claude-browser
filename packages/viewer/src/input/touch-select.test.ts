// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { Up } from "@mirror/protocol";
import {
  attachTouchSelect,
  createGestureClaim,
  createPressRecognizer,
  DOUBLE_TAP_MS,
  LONG_PRESS_MS,
} from "./touch-select";
import { FakeDocument, FakeElement, fakeEvent } from "./proxy-test-dom";

describe("press recognizer", () => {
  it("is a long press when held still past its time", () => {
    const press = createPressRecognizer();
    expect(press.start(10, 10, 0)).toBe(LONG_PRESS_MS);
    press.move(14, 13);
    expect(press.fire()).toBe(true);
    expect(press.longPressed()).toBe(true);
    // Not also a tap when it comes up.
    expect(press.end(14, 13, 700)).toBe("none");
  });

  it("is no long press once the finger moved past the slop (a scroll)", () => {
    const press = createPressRecognizer();
    press.start(10, 10, 0);
    press.move(10, 30);
    press.move(10, 11);
    expect(press.fire()).toBe(false);
    expect(press.end(10, 11, 600)).toBe("none");
  });

  it("tells a tap, a double tap and two taps apart", () => {
    const press = createPressRecognizer();
    press.start(10, 10, 0);
    expect(press.end(11, 10, 80)).toBe("tap");
    press.start(14, 12, 80 + DOUBLE_TAP_MS - 10);
    expect(press.end(14, 12, 80 + DOUBLE_TAP_MS + 40)).toBe("double-tap");
    // A third tap starts over.
    press.start(14, 12, 500);
    expect(press.end(14, 12, 540)).toBe("tap");
    // Too late, or too far, for a double tap.
    press.start(14, 12, 540 + DOUBLE_TAP_MS + 100);
    expect(press.end(14, 12, 540 + DOUBLE_TAP_MS + 140)).toBe("tap");
    press.start(80, 12, 540 + DOUBLE_TAP_MS + 200);
    expect(press.end(80, 12, 540 + DOUBLE_TAP_MS + 240)).toBe("tap");
  });

  it("is no tap when held long and let go before its timer ran, or cancelled", () => {
    const press = createPressRecognizer();
    press.start(10, 10, 0);
    expect(press.end(10, 10, 650)).toBe("none");
    press.start(10, 10, 1000);
    press.cancel();
    expect(press.end(10, 10, 1040)).toBe("none");
  });
});

function setup(options: { active?: boolean; enabled?: boolean } = {}) {
  const doc = new FakeDocument();
  const textarea = new FakeElement("textarea", doc);
  const button = new FakeElement("button", doc);
  const sent: Up[] = [];
  const calls: string[] = [];
  const timers: Array<{ callback: () => void; ms: number; live: boolean }> = [];
  const claim = createGestureClaim();
  const selection = { anchor: 2, head: 7 };
  const detach = attachTouchSelect({
    doc: doc as never,
    rootDoc: doc as never,
    tab: "t",
    getNodeId: (node) => (node === (textarea as never) ? 5 : -1),
    send: (message) => {
      sent.push(message);
      calls.push(
        `send ${message.t === "ptr" ? `${message.kind}${message.clicks ?? ""}` : message.t}`,
      );
    },
    active: () => options.active ?? true,
    enabled: () => options.enabled ?? true,
    proxy: {
      flush: () => calls.push("flush"),
      pressed: () => calls.push("pressed"),
      pointer: (_field, press) => calls.push(`pointer ${press.phase} ${press.detail}`),
      selection: () => ({ text: "hello world", ...selection }),
    },
    claim,
    ui: {
      opened: (kind) => calls.push(`opened ${kind}`),
      touched: () => calls.push("touched"),
      released: () => calls.push("released"),
    },
    haptic: () => calls.push("haptic"),
    now: () => 0,
    setTimer: (callback, ms) => {
      timers.push({ callback, ms, live: true });
      return timers.length - 1;
    },
    clearTimer: (timer) => {
      timers[timer as number]!.live = false;
    },
  });
  const runTimers = () => {
    for (const timer of timers.splice(0)) if (timer.live) timer.callback();
  };
  const start = (target: FakeElement, x = 5, y = 6, timeStamp = 0) =>
    doc.emit(
      fakeEvent("touchstart", {
        target,
        timeStamp,
        cancelable: true,
        touches: [{ target, clientX: x, clientY: y }],
      }),
    );
  const move = (target: FakeElement, x: number, y: number) =>
    doc.emit(
      fakeEvent("touchmove", {
        target,
        cancelable: true,
        touches: [{ target, clientX: x, clientY: y }],
      }),
    );
  const end = (target: FakeElement, x = 5, y = 6, timeStamp = 50) =>
    doc.emit(
      fakeEvent("touchend", {
        target,
        timeStamp,
        cancelable: true,
        touches: [],
        changedTouches: [{ target, clientX: x, clientY: y }],
      }),
    );
  return {
    doc,
    textarea,
    button,
    sent,
    calls,
    timers,
    runTimers,
    claim,
    selection,
    detach,
    start,
    move,
    end,
  };
}

describe("touch selection gestures", () => {
  it("selects the word under a long press with a trusted mouse double click, and claims it", () => {
    const { textarea, sent, calls, runTimers, claim, start, move, end } = setup();
    start(textarea);
    expect(claim.taken()).toBe(false);
    runTimers();
    expect(claim.taken()).toBe(true);
    expect(sent).toMatchObject([
      { t: "ptr", kind: "move", nodeId: 5, buttons: 0 },
      { t: "ptr", kind: "down", nodeId: 5, button: 0, buttons: 1, clicks: 1, mods: 0 },
      { t: "ptr", kind: "up", nodeId: 5, buttons: 0, clicks: 1 },
      { t: "ptr", kind: "down", nodeId: 5, buttons: 1, clicks: 2 },
      { t: "ptr", kind: "up", nodeId: 5, buttons: 0, clicks: 2 },
    ]);
    // A mouse, not a finger: the page selects the word as a double click does.
    expect(sent.every((message) => message.t === "ptr" && message.pointerType === undefined)).toBe(
      true,
    );
    // Predicted with each press it covers, before that press is sent.
    expect(calls).toEqual([
      "touched",
      "haptic",
      "flush",
      "pressed",
      "send move",
      "send down1",
      "send up1",
      "pointer down 2",
      "send down2",
      "pointer up 2",
      "send up2",
      "opened word",
    ]);
    // A finger held after it neither scrolls nor is a tap.
    expect(move(textarea, 40, 40).defaultPrevented).toBe(true);
    expect(end(textarea, 40, 40, 900).defaultPrevented).toBe(true);
    expect(sent).toHaveLength(5);
  });

  it("opens the bar for the caret when the long press found no word", () => {
    const { textarea, calls, runTimers, selection, start } = setup();
    selection.anchor = selection.head = 3;
    start(textarea);
    runTimers();
    expect(calls.at(-1)).toBe("opened caret");
  });

  it("leaves a press that moves (a scroll), a tap, and presses elsewhere alone", () => {
    const { textarea, button, sent, runTimers, claim, start, move, end } = setup();
    start(textarea);
    expect(move(textarea, 5, 30).defaultPrevented).toBe(false);
    runTimers();
    expect(end(textarea, 5, 30).defaultPrevented).toBe(false);
    start(textarea);
    expect(end(textarea).defaultPrevented).toBe(false);
    start(button);
    runTimers();
    end(button);
    expect(sent).toEqual([]);
    expect(claim.taken()).toBe(false);
  });

  it("selects a word on a double tap in the same field", () => {
    const { textarea, sent, claim, start, end } = setup();
    start(textarea, 5, 6, 0);
    end(textarea, 5, 6, 40);
    expect(claim.taken()).toBe(false);
    start(textarea, 7, 6, 150);
    expect(end(textarea, 7, 6, 190).defaultPrevented).toBe(true);
    expect(claim.taken()).toBe(true);
    expect(sent.map((message) => (message.t === "ptr" ? (message.clicks ?? 0) : -1))).toEqual([
      0, 1, 1, 2, 2,
    ]);
  });

  it("does nothing on a desktop, or with single-writer input off", () => {
    for (const options of [{ enabled: false }, { active: false }]) {
      const { textarea, sent, runTimers, start, end } = setup(options);
      start(textarea);
      runTimers();
      end(textarea, 5, 6, 700);
      start(textarea, 5, 6, 800);
      end(textarea, 5, 6, 840);
      start(textarea, 5, 6, 900);
      end(textarea, 5, 6, 940);
      expect(sent).toEqual([]);
    }
  });

  it("keeps Android's long-press menu and the replay's own selection out of a field", () => {
    const { doc, textarea, button, start } = setup();
    start(textarea);
    expect(doc.emit(fakeEvent("contextmenu", { target: textarea })).defaultPrevented).toBe(true);
    expect(doc.emit(fakeEvent("selectstart", { target: textarea })).defaultPrevented).toBe(true);
    // Text elsewhere in the page is still the replay's to select.
    expect(doc.emit(fakeEvent("selectstart", { target: button })).defaultPrevented).toBe(false);
  });
});
