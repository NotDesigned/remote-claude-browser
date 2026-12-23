// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { InputUp } from "@mirror/protocol";
import { createPressMark, PRESSED_ATTRIBUTE } from "./press-mark";

function setup() {
  const attributes = new Set<string>();
  const row = {
    nodeType: 1,
    closest: () => row,
    setAttribute: (name: string) => void attributes.add(name),
    removeAttribute: (name: string) => void attributes.delete(name),
  };
  const words = { nodeType: 1, closest: () => null };
  const page = { outstanding: true };
  const mark = createPressMark({
    getNode: (id) => ({ 7: row, 8: words })[id] as unknown as Node,
    outstanding: () => page.outstanding,
  });
  const send = (kind: "move" | "down" | "up", nodeId = 7, more: object = {}) =>
    mark.sent({ t: "ptr", tab: "T1", kind, nodeId, button: 0, ...more } as InputUp);
  return { mark, page, send, marked: () => attributes.has(PRESSED_ATTRIBUTE) };
}

describe("the mark of a press", () => {
  it("is on the control from its release until the page has dealt with it", () => {
    const { mark, page, send, marked } = setup();
    send("down");
    expect(marked()).toBe(false);
    send("up");
    mark.settled();
    expect(marked()).toBe(true);
    page.outstanding = false;
    mark.settled();
    expect(marked()).toBe(false);
  });

  it("goes with the next press, and with the page", () => {
    const { mark, send, marked } = setup();
    for (const end of [() => send("down", 8), mark.clear]) {
      send("down");
      send("up");
      expect(marked()).toBe(true);
      end();
      expect(marked()).toBe(false);
    }
  });

  it("is on nothing that was not pressed, or whose press went nowhere", () => {
    const { page, send, marked } = setup();
    // Words, released elsewhere, dragged by a finger, the other button.
    for (const act of [
      () => (send("down", 8), send("up", 8)),
      () => (send("down", 8), send("up")),
      () => (send("down"), send("move", 7, { pointerType: "touch" }), send("up")),
      () => (send("down", 7, { button: 2 }), send("up", 7, { button: 2 })),
    ]) {
      act();
      expect(marked()).toBe(false);
    }
    page.outstanding = false;
    send("down");
    send("up");
    expect(marked()).toBe(false);
  });
});
