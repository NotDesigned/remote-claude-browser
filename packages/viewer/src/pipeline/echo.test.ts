// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { EventType, IncrementalSource, editHash, type eventWithTime } from "@mirror/protocol";
import { EventPipeline } from "./index";
import { ACK_LIVENESS_MS, createEchoFilter } from "./echo";
import type { SettledAck } from "../input/input-seq";

class FakeInput {
  readonly nodeType = 1;
  readonly tagName = "INPUT";
  type = "text";
  getAttribute() {
    return null;
  }
  value = "";
  selectionStart: number | null = 0;
  selectionEnd: number | null = 0;
  selectionDirection: "forward" | "backward" | "none" | null = "none";

  setSelectionRange(start: number, end: number, direction: "forward" | "backward" | "none") {
    this.selectionStart = start;
    this.selectionEnd = end;
    this.selectionDirection = direction;
  }
}

class FakeContenteditable {
  readonly nodeType = 1;
  readonly tagName = "DIV";
  readonly isContentEditable = true;
  innerHTML = "";
  textContent = "";
  /** Text nodes this editor holds, by rrweb id. */
  readonly children = new Map<number, { textContent: string }>();

  set value(_value: string) {
    throw new Error("contenteditable must never receive a scalar value snap");
  }

  contains(node: unknown): boolean {
    return [...this.children.values()].includes(node as { textContent: string });
  }

  /** The replay's id lookup, as app.tsx wires it from the Replayer's mirror. */
  nodeFor = (id: number) => (this.children.get(id) ?? null) as Node | null;
}

function inputEvent(id: number, text: string, isChecked = false): eventWithTime {
  return {
    type: EventType.IncrementalSnapshot,
    timestamp: 1,
    data: { source: IncrementalSource.Input, id, text, isChecked },
  } as eventWithTime;
}

function focusEvent(id: number, type: 5 | 6 = 5): eventWithTime {
  return {
    type: EventType.IncrementalSnapshot,
    timestamp: 1,
    data: { source: IncrementalSource.MouseInteraction, type, id, x: 0, y: 0 },
  } as eventWithTime;
}

function mutationEvent(
  texts: Array<{ id: number; value: string | null }>,
  adds: Array<{
    parentId: number;
    nextId: number | null;
    node: { id: number; type: number; textContent?: string };
  }> = [],
  removes: Array<{ id: number; parentId: number }> = [],
): eventWithTime {
  return {
    type: EventType.IncrementalSnapshot,
    timestamp: 1,
    data: {
      source: IncrementalSource.Mutation,
      texts,
      attributes: [],
      removes,
      adds,
    },
  } as eventWithTime;
}

function removal(parentId: number, id: number): eventWithTime {
  return {
    type: EventType.IncrementalSnapshot,
    timestamp: 1,
    data: {
      source: IncrementalSource.Mutation,
      texts: [],
      attributes: [],
      removes: [{ parentId, id }],
      adds: [],
    },
  } as eventWithTime;
}

/** Timers the test fires itself. */
function manualTimers() {
  const callbacks: (() => void)[] = [];
  return {
    options: {
      setTimer: ((callback: () => void) => {
        callbacks.push(callback);
        return callbacks.length as unknown as ReturnType<typeof setTimeout>;
      }) as typeof setTimeout,
      clearTimer: (() => {}) as typeof clearTimeout,
    },
    first: () => callbacks[0]!(),
    last: () => callbacks.at(-1)!(),
  };
}

describe("F5 native local typing echo", () => {
  it("suppresses server input during a native-input burst at simulated 150ms RTT", () => {
    let now = 0;
    const timers: Array<() => void> = [];
    const echo = createEchoFilter({
      now: () => now,
      setTimer: ((callback: () => void) => {
        timers.push(callback);
        return timers.length as unknown as ReturnType<typeof setTimeout>;
      }) as typeof setTimeout,
      clearTimer: (() => {}) as typeof clearTimeout,
    });
    const pipeline = new EventPipeline().use(echo).onReset(echo.reset);
    const field = new FakeInput();
    const focus = { element: field as unknown as HTMLInputElement, nodeId: 41 };

    for (const [character, serverValue] of [
      ["a", "a"],
      ["b", "ab"],
      ["c", "abc"],
    ] as const) {
      field.value += character;
      field.selectionStart = field.value.length;
      field.selectionEnd = field.value.length;
      echo.input(focus);
      expect(field.value).toBe(serverValue);
      now += 150;
      expect(pipeline.run(inputEvent(41, serverValue), { tab: "T1", nowMs: now })).toBeNull();
      expect(field.value).toBe(serverValue);
    }

    now = 1_500;
    for (const callback of timers) callback();
    expect(field.value).toBe("abc");
  });

  it("reconciles the authoritative server value on blur and never suppresses checked state", () => {
    let now = 0;
    const echo = createEchoFilter({ now: () => now });
    const field = new FakeInput();
    const focus = { element: field as unknown as HTMLInputElement, nodeId: 7 };
    field.value = "x";
    echo.input(focus);
    now = 150;
    expect(echo(inputEvent(7, "server"), { tab: "T1", nowMs: now })).toBeNull();
    expect(echo(inputEvent(7, "", true), { tab: "T1", nowMs: now })).not.toBeNull();

    echo.setFocused(null);
    expect(field.value).toBe("server");
  });

  it("clears node suppression on pipeline reset", () => {
    const echo = createEchoFilter();
    const pipeline = new EventPipeline().use(echo).onReset(echo.reset);
    const field = new FakeInput();
    field.value = "a";
    echo.input({ element: field as unknown as HTMLInputElement, nodeId: 2 });
    pipeline.reset();
    const event = inputEvent(2, "remote");
    expect(pipeline.run(event, { tab: "T1", nowMs: Date.now() })).toBe(event);
  });

  it("suppresses delayed focus and blur echoes so native focus remains local", () => {
    const echo = createEchoFilter();

    expect(echo(focusEvent(2), { tab: "T1", nowMs: Date.now() })).toBeNull();
    expect(echo(focusEvent(2, 6), { tab: "T1", nowMs: Date.now() })).toBeNull();
  });

  it("restores the predicted value through the H3 rebuild hook", () => {
    const echo = createEchoFilter();
    const before = new FakeInput();
    before.value = "a";
    before.selectionStart = 1;
    before.selectionEnd = 1;
    echo.input({ element: before as unknown as HTMLInputElement, nodeId: 9 });
    const snapshot = echo.restoreHook.capture({} as HTMLIFrameElement);
    expect(snapshot).not.toBeNull();
    echo.reset();

    const after = new FakeInput();
    const iframe = {
      contentDocument: { activeElement: after },
    } as unknown as HTMLIFrameElement;
    echo.restoreHook.restore(iframe, snapshot!);

    expect(after.value).toBe("a");
    expect(echo.getFocused()?.nodeId).toBe(9);
    echo.reset();
  });

  it("preserves the caret when an equal-length authoritative value snaps in", () => {
    let now = 0;
    const echo = createEchoFilter({ now: () => now });
    const field = new FakeInput();
    field.value = "local";
    field.selectionStart = 2;
    field.selectionEnd = 2;
    const focus = { element: field as unknown as HTMLInputElement, nodeId: 12 };
    echo.input(focus);
    now = 100;
    expect(echo(inputEvent(12, "SERVER"), { tab: "T1", nowMs: now })).toBeNull();

    echo.setFocused(null);

    expect(field.value).toBe("SERVER");
    expect(field.selectionStart).toBe(2);
    expect(field.selectionEnd).toBe(2);
  });

  it("suppresses only contenteditable subtree mutations during the native-edit window", () => {
    let now = 0;
    const echo = createEchoFilter({ now: () => now });
    const field = new FakeContenteditable();
    field.innerHTML = "local";
    const focus = {
      element: field as unknown as HTMLElement,
      nodeId: 20,
      subtreeNodeIds: new Set([20, 21]),
    };
    echo.setFocused(focus);
    echo.input(focus);

    now = 150;
    const mixed = mutationEvent([
      { id: 21, value: "server echo" },
      { id: 99, value: "unrelated" },
    ]);
    const filtered = echo(mixed, { tab: "T1", nowMs: now });

    expect(filtered).not.toBeNull();
    expect(filtered).not.toBe(mixed);
    expect((filtered!.data as { texts: Array<{ id: number }> }).texts).toEqual([
      { id: 99, value: "unrelated" },
    ]);
    expect(field.innerHTML).toBe("local");

    // Past the window the page's own change shows, even while the editor keeps focus: holding
    // everything back as long as it had focus left a stale editor for good.
    now = 1_001;
    const authoritative = mutationEvent([{ id: 21, value: "authoritative" }]);
    expect(echo(authoritative, { tab: "T1", nowMs: now })).toBe(authoritative);
    echo.setFocused(null);
    expect(echo(authoritative, { tab: "T1", nowMs: now })).toBe(authoritative);
  });

  it("lets the page's attribute changes on the editor's nodes through while typing", () => {
    const echo = createEchoFilter({ now: () => 100 });
    const field = new FakeContenteditable();
    const paragraph = { textContent: "asd" };
    field.children.set(21, paragraph);
    const echoWithNodes = createEchoFilter({ now: () => 100, nodeFor: field.nodeFor });
    for (const filter of [echo, echoWithNodes]) {
      const focus = {
        element: field as unknown as HTMLElement,
        nodeId: 20,
        subtreeNodeIds: new Set([20, 21, 22]),
      };
      filter.setFocused(focus);
      filter.input(focus);
    }
    const event = {
      type: EventType.IncrementalSnapshot,
      timestamp: 1,
      data: {
        source: IncrementalSource.Mutation,
        texts: [{ id: 21, value: "asd" }],
        // The page took its placeholder class off the paragraph; 22 is not in this replay.
        attributes: [
          { id: 21, attributes: { class: "" } },
          { id: 22, attributes: { class: "x" } },
        ],
        removes: [],
        adds: [],
      },
    } as eventWithTime;
    const passed = echoWithNodes(event, { tab: "T1", nowMs: 100 });
    expect(passed?.data).toMatchObject({ texts: [], attributes: [{ id: 21 }] });
    // Without the replay's nodes nothing is known to be there: held back as before.
    expect(echo(event, { tab: "T1", nowMs: 100 })).toBeNull();
  });

  it("tracks suppressed contenteditable additions and never applies value reconciliation", () => {
    let now = 0;
    const echo = createEchoFilter({ now: () => now });
    const field = new FakeContenteditable();
    field.innerHTML = "<b>local subtree</b>";
    const focus = {
      element: field as unknown as HTMLElement,
      nodeId: 30,
      subtreeNodeIds: new Set([30]),
    };
    echo.setFocused(focus);
    echo.input(focus);

    now = 100;
    expect(
      echo(
        mutationEvent(
          [{ id: 31, value: "same-batch server" }],
          [{ parentId: 30, nextId: null, node: { id: 31, type: 3, textContent: "server" } }],
        ),
        { tab: "T1", nowMs: now },
      ),
    ).toBeNull();
    expect(
      echo(mutationEvent([{ id: 31, value: "server 2" }]), { tab: "T1", nowMs: now }),
    ).toBeNull();

    expect(echo.restoreHook.capture({} as HTMLIFrameElement)).toBeNull();
    echo.setFocused(null);
    expect(field.innerHTML).toBe("<b>local subtree</b>");
  });
  it("lets a clear after the window through, where it applies, without a reconcile", () => {
    let time = 0;
    const reconcile = vi.fn();
    const field = new FakeContenteditable();
    const echo = createEchoFilter({
      now: () => time,
      onContenteditableReconcile: reconcile,
      nodeFor: field.nodeFor,
    });
    field.textContent = "已经发送的问题";
    field.children.set(22, { textContent: "已经发送的问题" });
    const focus = {
      element: field as unknown as HTMLElement,
      nodeId: 20,
      subtreeNodeIds: new Set([20, 21, 22]),
    };
    echo.input(focus);
    time = 2000;
    const clear = mutationEvent([{ id: 22, value: "" }]);
    expect(echo(clear, { nowMs: time } as never)).toBe(clear);
    expect(reconcile).not.toHaveBeenCalled();
    echo.reset();
  });

  it("reconciles when the page changes a node whose addition the echo kept from this replay", () => {
    let time = 0;
    const timers = manualTimers();
    const reconcile = vi.fn();
    const field = new FakeContenteditable();
    const echo = createEchoFilter({
      now: () => time,
      onContenteditableReconcile: reconcile,
      nodeFor: field.nodeFor,
      ...timers.options,
    });
    const focus = {
      element: field as unknown as HTMLElement,
      nodeId: 20,
      subtreeNodeIds: new Set([20]),
    };
    // Typing "hello": the page adds text node 31, which this replay never gets.
    field.textContent = "hello";
    echo.setFocused(focus);
    echo.input(focus);
    time = 80;
    const echoed = mutationEvent(
      [{ id: 31, value: "hello" }],
      [{ parentId: 20, nextId: null, node: { id: 31, type: 3, textContent: "h" } }],
    );
    expect(echo(echoed, { nowMs: time } as never)).toBeNull();
    // Settled: the page holds exactly what was typed here.
    time = 1_000;
    timers.last();
    expect(reconcile).not.toHaveBeenCalled();

    // Sent: the page clears its editor by removing node 31, which this replay cannot do.
    time = 3_000;
    const cleared = removal(20, 31);
    expect(echo(cleared, { nowMs: time } as never)).toBe(cleared);
    expect(reconcile).toHaveBeenCalledOnce();
    // Once until the rebuild that answers it.
    echo(cleared, { nowMs: time } as never);
    expect(reconcile).toHaveBeenCalledOnce();
    echo.reset();
    echo(cleared, { nowMs: time } as never);
    expect(reconcile).toHaveBeenCalledOnce();
  });

  it("reconciles when typing settles on text the page has and this replay lacks", () => {
    let time = 0;
    const timers = manualTimers();
    const reconcile = vi.fn();
    const field = new FakeContenteditable();
    const echo = createEchoFilter({
      now: () => time,
      onContenteditableReconcile: reconcile,
      nodeFor: field.nodeFor,
      ...timers.options,
    });
    const focus = {
      element: field as unknown as HTMLElement,
      nodeId: 20,
      subtreeNodeIds: new Set([20]),
    };
    field.textContent = "hel";
    echo.setFocused(focus);
    echo.input(focus);
    time = 100;
    // The page's editor completed the word on its own.
    echo(
      mutationEvent(
        [],
        [{ parentId: 20, nextId: null, node: { id: 31, type: 3, textContent: "hello world" } }],
      ),
      { nowMs: time } as never,
    );
    expect(reconcile).not.toHaveBeenCalled();
    // Leaving the editor mid-burst waits for the window to end.
    echo.setFocused(null);
    expect(reconcile).not.toHaveBeenCalled();
    time = 1_000;
    timers.last();
    expect(reconcile).toHaveBeenCalledOnce();
  });

  it("does not move the caret for an echo that arrives after its window", () => {
    let time = 0;
    const field = new FakeContenteditable();
    const echo = createEchoFilter({ now: () => time, nodeFor: field.nodeFor });
    field.children.set(21, { textContent: "typed" });
    field.textContent = "typed";
    const focus = {
      element: field as unknown as HTMLElement,
      nodeId: 20,
      subtreeNodeIds: new Set([20, 21]),
    };
    echo.setFocused(focus);
    echo.input(focus);
    time = 1_500;
    expect(echo(mutationEvent([{ id: 21, value: "typed" }]), { nowMs: time } as never)).toBeNull();
    const changed = mutationEvent([{ id: 21, value: "typed!" }]);
    expect(echo(changed, { nowMs: time } as never)).toBe(changed);
    // That change may still wait in the replay buffer: an equal one right after must apply.
    const back = mutationEvent([{ id: 21, value: "typed" }]);
    expect(echo(back, { nowMs: time + 10 } as never)).toBe(back);
  });

  it("keeps new typing protected until the reconciliation window ends", () => {
    let time = 0;
    const timers = manualTimers();
    const reconcile = vi.fn();
    const field = new FakeContenteditable();
    const echo = createEchoFilter({
      now: () => time,
      onContenteditableReconcile: reconcile,
      nodeFor: field.nodeFor,
      ...timers.options,
    });
    field.textContent = "问题一";
    field.children.set(22, { textContent: "问题一" });
    const focus = {
      element: field as unknown as HTMLElement,
      nodeId: 20,
      subtreeNodeIds: new Set([20, 21, 22]),
    };
    echo.input(focus);
    time = 100;
    // The page cleared the sent question; this replay still shows it.
    expect(echo(mutationEvent([{ id: 22, value: "" }]), { nowMs: time } as never)).toBeNull();
    time = 500;
    field.textContent = "问题一下一条问题";
    echo.input(focus);
    time = 1100;
    timers.first();
    expect(reconcile).not.toHaveBeenCalled();
    time = 1500;
    timers.last();
    expect(reconcile).toHaveBeenCalledOnce();
    echo.reset();
  });

  it("does not take other text with the same words for a node the page removed", () => {
    let time = 0;
    const timers = manualTimers();
    const reconcile = vi.fn();
    const field = new FakeContenteditable();
    // Two lines say "ok"; the person deleted the second here, and the page removed its node.
    const deleted = { textContent: "ok" };
    const echo = createEchoFilter({
      now: () => time,
      onContenteditableReconcile: reconcile,
      nodeFor: (id) => (id === 23 ? (deleted as unknown as Node) : field.nodeFor(id)),
      ...timers.options,
    });
    field.children.set(22, { textContent: "ok" });
    field.textContent = "ok";
    const focus = {
      element: field as unknown as HTMLElement,
      nodeId: 20,
      subtreeNodeIds: new Set([20, 22, 23]),
    };
    echo.input(focus);
    time = 100;
    expect(echo(removal(20, 23), { nowMs: time } as never)).toBeNull();
    time = 1_000;
    timers.last();
    expect(reconcile).not.toHaveBeenCalled();

    // This replay still showing the very node the page removed is apart from it.
    echo.input(focus);
    time = 1_100;
    expect(echo(removal(20, 22), { nowMs: time } as never)).toBeNull();
    time = 2_100;
    timers.last();
    expect(reconcile).toHaveBeenCalledOnce();
  });

  it("asks for a reconcile again until the runtime could send it", () => {
    let time = 0;
    const timers = manualTimers();
    const sent: boolean[] = [false, false, true];
    const reconcile = vi.fn(() => sent.shift());
    const field = new FakeContenteditable();
    const echo = createEchoFilter({
      now: () => time,
      onContenteditableReconcile: reconcile,
      nodeFor: field.nodeFor,
      ...timers.options,
    });
    const focus = {
      element: field as unknown as HTMLElement,
      nodeId: 20,
      subtreeNodeIds: new Set([20]),
    };
    echo.input(focus);
    time = 100;
    echo(
      mutationEvent(
        [],
        [{ parentId: 20, nextId: null, node: { id: 31, type: 3, textContent: "x" } }],
      ),
      { nowMs: time } as never,
    );
    // A later change names the node this replay never got.
    time = 3_000;
    echo(mutationEvent([{ id: 31, value: "xy" }]), { nowMs: time } as never);
    expect(reconcile).toHaveBeenCalledOnce();
    timers.last();
    expect(reconcile).toHaveBeenCalledTimes(2);
    timers.last();
    expect(reconcile).toHaveBeenCalledTimes(3);
    // Sent: latched until the rebuild that answers it.
    echo(mutationEvent([{ id: 31, value: "xyz" }]), { nowMs: time } as never);
    expect(reconcile).toHaveBeenCalledTimes(3);
    echo.reset();
  });

  it.each([
    ["", false],
    [", though the focus has left the editor", true],
  ])("shows no part of a change that names a node which this replay never got%s", (_, hasLeft) => {
    let time = 0;
    const reconcile = vi.fn();
    const field = new FakeContenteditable();
    // The line that they are in, which this replay has.
    field.children.set(21, { textContent: "" });
    const echo = createEchoFilter({
      now: () => time,
      onContenteditableReconcile: reconcile,
      nodeFor: field.nodeFor,
    });
    echo.input({
      element: field as unknown as HTMLElement,
      nodeId: 20,
      subtreeNodeIds: new Set([20, 21]),
    });
    const text = (id: number, textContent: string) => ({
      parentId: 21,
      nextId: null,
      node: { id, type: 3, textContent },
    });
    time = 100;
    echo(mutationEvent([], [text(31, "let a")]), { nowMs: time } as never);
    if (hasLeft) echo.setFocused(null);
    // The page colours the word: the text in one node goes, and comes again in two.
    time = 3_000;
    const coloured = mutationEvent(
      [],
      [text(32, "let"), text(33, " a")],
      [{ id: 31, parentId: 21 }],
    );
    expect(echo(coloured, { nowMs: time } as never)).toBeNull();
    expect(reconcile).toHaveBeenCalledOnce();
    // Nor what changes in those later.
    expect(echo(mutationEvent([{ id: 33, value: " ab" }]), { nowMs: time } as never)).toBeNull();
    echo.settled();
    expect(
      echo(mutationEvent([{ id: 33, value: " abc" }]), { nowMs: time } as never),
    ).not.toBeNull();
    echo.reset();
  });

  it("shows the page removing the editor itself, even while typing, and what it puts there", () => {
    let time = 0;
    const reconcile = vi.fn();
    const field = new FakeContenteditable();
    const echo = createEchoFilter({
      now: () => time,
      onContenteditableReconcile: reconcile,
      nodeFor: field.nodeFor,
    });
    const focus = {
      element: field as unknown as HTMLElement,
      nodeId: 20,
      subtreeNodeIds: new Set([20, 21]),
    };
    echo.setFocused(focus);
    echo.input(focus);
    // Enter sent the message: the page replaces the composer with a new one, mid echo window.
    time = 50;
    const replaced = {
      type: EventType.IncrementalSnapshot,
      timestamp: 1,
      data: {
        source: IncrementalSource.Mutation,
        texts: [{ id: 21, value: "late echo" }],
        attributes: [],
        removes: [{ parentId: 10, id: 20 }],
        adds: [
          {
            parentId: 10,
            nextId: null,
            node: { id: 40, type: 2, tagName: "div", attributes: {}, childNodes: [] },
          },
        ],
      },
    } as eventWithTime;
    expect(echo(replaced, { tab: "T1", nowMs: time })).toBe(replaced);
    // Its typing state went with it: nothing of it is held back or reconciled later.
    expect(echo.typingWithin(1_000)).toBe(false);
    const later = mutationEvent([{ id: 21, value: "x" }]);
    expect(echo(later, { tab: "T1", nowMs: 60 })).toBe(later);
    expect(reconcile).not.toHaveBeenCalled();
  });

  it("shows an editor that the page puts in another place with what is around it, even while typing", () => {
    const field = new FakeContenteditable();
    const echo = createEchoFilter({ now: () => 0, nodeFor: field.nodeFor });
    const focus = {
      element: field as unknown as HTMLElement,
      nodeId: 20,
      subtreeNodeIds: new Set([20, 21]),
    };
    echo.setFocused(focus);
    echo.input(focus);
    // rrweb names the outermost node as removed, and adds each node that went with it by itself.
    const node = (id: number) => ({ id, type: 2, tagName: "div", attributes: {}, childNodes: [] });
    const moved = {
      type: EventType.IncrementalSnapshot,
      timestamp: 1,
      data: {
        source: IncrementalSource.Mutation,
        texts: [],
        attributes: [],
        removes: [{ parentId: 10, id: 19 }],
        adds: [
          { parentId: 11, nextId: null, node: node(19) },
          { parentId: 19, nextId: null, node: node(20) },
          { parentId: 20, nextId: null, node: node(21) },
        ],
      },
    } as unknown as eventWithTime;
    expect(echo(moved, { tab: "T1", nowMs: 0 })).toBe(moved);
  });

  it("asks for a reconcile again after an editor patched in place settled the last one", () => {
    let time = 0;
    const reconcile = vi.fn(() => true);
    const field = new FakeContenteditable();
    const echo = createEchoFilter({
      now: () => time,
      onContenteditableReconcile: reconcile,
      nodeFor: field.nodeFor,
    });
    const focus = {
      element: field as unknown as HTMLElement,
      nodeId: 20,
      subtreeNodeIds: new Set([20]),
    };
    echo.input(focus);
    expect(echo.typingWithin(400)).toBe(true);
    const diverge = () => {
      echo(
        mutationEvent(
          [],
          [{ parentId: 20, nextId: null, node: { id: 31, type: 3, textContent: "x" } }],
        ),
        { nowMs: time } as never,
      );
      time += 3_000;
      echo(mutationEvent([{ id: 31, value: "xy" }]), { nowMs: time } as never);
    };
    time = 100;
    diverge();
    expect(reconcile).toHaveBeenCalledOnce();
    expect(echo.typingWithin(400)).toBe(false);
    // Latched until answered; a patch in place answers it without a rebuild's reset.
    echo.settled();
    echo.input(focus);
    diverge();
    expect(reconcile).toHaveBeenCalledTimes(2);
  });

  it("asks for nothing when the page and this replay both emptied the editor", () => {
    let time = 0;
    const timers = manualTimers();
    const reconcile = vi.fn();
    const field = new FakeContenteditable();
    const echo = createEchoFilter({
      now: () => time,
      onContenteditableReconcile: reconcile,
      nodeFor: field.nodeFor,
      ...timers.options,
    });
    field.children.set(22, { textContent: "" });
    const focus = {
      element: field as unknown as HTMLElement,
      nodeId: 20,
      subtreeNodeIds: new Set([20, 22]),
    };
    echo.input(focus);
    time = 100;
    echo(mutationEvent([{ id: 22, value: "" }]), { nowMs: time } as never);
    time = 1_000;
    timers.last();
    expect(reconcile).not.toHaveBeenCalled();
  });
});

/** Input acks as input-seq.ts settles them, driven by the test. */
function fakeAcks(enabled: boolean) {
  const listeners = new Set<(settled: SettledAck) => void>();
  let stamped = 0;
  let settledIseq = 0;
  return {
    acks: {
      enabled: () => enabled,
      subscribe(listener: (settled: SettledAck) => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      outstanding: () => stamped - settledIseq,
      lastStamped: () => stamped,
    },
    /** One input message went out. */
    send: () => ++stamped,
    settle(ack: Partial<SettledAck> & { iseq: number }) {
      settledIseq = ack.iseq;
      for (const listener of listeners)
        listener({
          tab: "T1",
          mode: "page",
          fenced: ack.mode !== "dispatch",
          final: false,
          ...ack,
        });
    },
  };
}

describe("asking for the page's copy, with acks", () => {
  function apart() {
    const acks = fakeAcks(true);
    const reconcile = vi.fn<() => boolean>();
    const field = new FakeContenteditable();
    const echo = createEchoFilter({
      now: () => 0,
      onContenteditableReconcile: reconcile,
      nodeFor: field.nodeFor,
      acks: acks.acks,
      setTimer: (() => 1) as unknown as typeof setTimeout,
      clearTimer: () => undefined,
    });
    const focus = {
      element: field as unknown as HTMLElement,
      nodeId: 20,
      subtreeNodeIds: new Set([20, 22]),
    };
    /** Something typed is acknowledged, and the page's field holds other text. */
    const settleApart = () => {
      acks.send();
      echo.input(focus);
      acks.settle({
        iseq: acks.acks.lastStamped(),
        final: true,
        edit: { node: 20, len: 9, hash: editHash("elsewhere"), sel: [9, 9] },
      });
    };
    return { acks, echo, reconcile, settleApart };
  }

  it("asks again with the next ack for what could not be sent, even after another was applied", () => {
    const { acks, echo, reconcile, settleApart } = apart();
    reconcile.mockReturnValueOnce(false);
    settleApart();
    expect(reconcile).toHaveBeenCalledTimes(1);
    // A copy asked for before that arrives: it may not have what this one was needed for.
    echo.settled();
    expect(reconcile).toHaveBeenCalledTimes(1);
    acks.settle({ iseq: acks.send() });
    expect(reconcile).toHaveBeenCalledTimes(2);
  });

  it("asks once more after one that was on its way when the editor went apart again", () => {
    const { acks, echo, reconcile, settleApart } = apart();
    settleApart();
    settleApart();
    expect(reconcile).toHaveBeenCalledTimes(1);
    echo.settled();
    expect(reconcile).toHaveBeenCalledTimes(2);
    echo.settled();
    acks.settle({ iseq: acks.send() });
    expect(reconcile).toHaveBeenCalledTimes(2);
  });
});

/** Timers on a clock the test moves; in ack mode, none may be shorter than the liveness ceiling. */
function clockTimers(ackMode: boolean) {
  let time = 0;
  const timers: Array<{ at: number; callback: () => void } | null> = [];
  return {
    now: () => time,
    options: {
      setTimer: ((callback: () => void, delay = 0) => {
        if (ackMode && delay < ACK_LIVENESS_MS)
          throw new Error(`ack mode scheduled a ${delay} ms timer`);
        timers.push({ at: time + delay, callback });
        return timers.length as unknown as ReturnType<typeof setTimeout>;
      }) as typeof setTimeout,
      clearTimer: ((id: number) => {
        timers[id - 1] = null;
      }) as unknown as typeof clearTimeout,
    },
    to(ms: number) {
      for (;;) {
        const due = timers
          .map((timer, index) => ({ timer, index }))
          .filter(({ timer }) => timer !== null && timer.at <= ms)
          .sort((a, b) => a.timer!.at - b.timer!.at)[0];
        if (due === undefined) break;
        timers[due.index] = null;
        time = due.timer!.at;
        due.timer!.callback();
      }
      time = ms;
      return { tab: "T1", nowMs: ms };
    },
  };
}

describe.each([
  { mode: "timers", ackMode: false },
  { mode: "ack", ackMode: true },
])("echo window ($mode)", ({ ackMode }) => {
  it("lets a slow page's late text through without writing stale text back", () => {
    const clock = clockTimers(ackMode);
    const acks = fakeAcks(ackMode);
    const echo = createEchoFilter({ now: clock.now, ...clock.options, acks: acks.acks });
    const field = new FakeInput();
    const focus = { element: field as unknown as HTMLInputElement, nodeId: 9 };
    echo.setFocused(focus);
    const written: string[] = [];
    // Three keys in quick succession; the page applies each about 400 ms late.
    for (const [at, value] of [
      [0, "a"],
      [10, "ab"],
      [20, "abc"],
    ] as const) {
      clock.to(at);
      acks.send();
      field.value = value;
      echo.input(focus);
    }
    const watch = () => written.push(field.value);
    expect(echo(inputEvent(9, "a"), clock.to(900))).toBeNull();
    watch();
    expect(echo(inputEvent(9, "ab"), clock.to(1_010))).toBeNull();
    watch();
    clock.to(1_050);
    watch();
    if (ackMode) {
      // Still unacknowledged: held, and the person's text stays.
      expect(echo(inputEvent(9, "abc"), clock.to(1_100))).toBeNull();
      acks.settle({
        iseq: 3,
        final: true,
        edit: { node: 9, len: 3, hash: editHash("abc"), sel: [3, 3] },
      });
      watch();
      expect(written).toEqual(["abc", "abc", "abc", "abc"]);
      // In step: the next echo is the page's own change and shows.
      expect(echo(inputEvent(9, "abcd"), clock.to(1_200))).not.toBeNull();
    } else {
      // The window closed on its timer and wrote the page's stale "ab" over "abc".
      expect(written).toEqual(["abc", "abc", "ab"]);
    }
  });

  it("asks for the page's editor when an input rule rewrote it (-- to —)", () => {
    const clock = clockTimers(ackMode);
    const acks = fakeAcks(ackMode);
    const reconcile = vi.fn(() => true);
    const editor = new FakeContenteditable();
    const echo = createEchoFilter({
      now: clock.now,
      ...clock.options,
      acks: acks.acks,
      onContenteditableReconcile: reconcile,
      nodeFor: editor.nodeFor,
    });
    editor.children.set(22, { textContent: "a--" });
    editor.textContent = "a--";
    const focus = {
      element: editor as unknown as HTMLElement,
      nodeId: 20,
      subtreeNodeIds: new Set([20, 21, 22]),
    };
    echo.setFocused(focus);
    acks.send();
    echo.input(focus);
    // The page's input rule turned the two hyphens into a dash: held back while typing.
    expect(echo(mutationEvent([{ id: 22, value: "a—" }]), clock.to(150))).toBeNull();
    expect(reconcile).not.toHaveBeenCalled();
    if (ackMode) {
      acks.settle({
        iseq: 1,
        final: true,
        edit: { node: 20, len: 2, hash: editHash("a—"), sel: [2, 2] },
      });
      // At once, on the page's own hash: no timer. And it says that the text is another.
      expect(reconcile).toHaveBeenCalledExactlyOnceWith(true);
    } else {
      clock.to(1_200);
      expect(reconcile).toHaveBeenCalledOnce();
    }
  });

  it("drops what it held back, without a reconcile, when the page's hash matches", () => {
    const clock = clockTimers(ackMode);
    const acks = fakeAcks(ackMode);
    const reconcile = vi.fn(() => true);
    const editor = new FakeContenteditable();
    const echo = createEchoFilter({
      now: clock.now,
      ...clock.options,
      acks: acks.acks,
      onContenteditableReconcile: reconcile,
      nodeFor: editor.nodeFor,
    });
    editor.children.set(22, { textContent: "hello" });
    editor.textContent = "hello";
    const focus = {
      element: editor as unknown as HTMLElement,
      nodeId: 20,
      subtreeNodeIds: new Set([20, 21, 22]),
    };
    echo.setFocused(focus);
    acks.send();
    echo.input(focus);
    // The page made its own node for the same text: held back, and this replay never got it.
    expect(
      echo(
        mutationEvent(
          [],
          [{ parentId: 21, nextId: null, node: { id: 40, type: 3, textContent: "hello" } }],
        ),
        clock.to(100),
      ),
    ).toBeNull();
    if (ackMode) {
      acks.settle({
        iseq: 1,
        final: true,
        edit: { node: 20, len: 5, hash: editHash("hello"), sel: [5, 5] },
      });
      expect(echo.typingWithin(50)).toBe(false);
      // The window is closed, but Enter now is still typing: no catch-up under it.
      echo.sent(focus);
      expect(echo.typingWithin(50)).toBe(true);
    } else clock.to(1_200);
    expect(reconcile).not.toHaveBeenCalled();
    // A later change to that node still asks: this replay never got it (the page clearing its
    // composer long after the last ack, for one).
    echo(mutationEvent([{ id: 40, value: "hello!" }]), clock.to(1_300));
    expect(reconcile).toHaveBeenCalledOnce();
  });

  it("asks for the page's editor when it changed after the ack it matched", () => {
    const clock = clockTimers(ackMode);
    const acks = fakeAcks(ackMode);
    const reconcile = vi.fn(() => true);
    const editor = new FakeContenteditable();
    const echo = createEchoFilter({
      now: clock.now,
      ...clock.options,
      acks: acks.acks,
      onContenteditableReconcile: reconcile,
      nodeFor: editor.nodeFor,
    });
    editor.textContent = "hello";
    const focus = {
      element: editor as unknown as HTMLElement,
      nodeId: 20,
      subtreeNodeIds: new Set([20, 21]),
    };
    echo.setFocused(focus);
    acks.send();
    echo.input(focus);
    // The page's text, in a node of its own, then its clear: both held back here.
    echo(
      mutationEvent(
        [],
        [{ parentId: 21, nextId: null, node: { id: 40, type: 3, textContent: "hello" } }],
      ),
      clock.to(100),
    );
    echo(removal(21, 40), clock.to(150));
    // The final ack comes from before the clear: same text as here.
    if (ackMode)
      acks.settle({
        iseq: 1,
        final: true,
        edit: { node: 20, len: 5, hash: editHash("hello"), sel: [5, 5] },
      });
    else clock.to(1_200);
    expect(reconcile).toHaveBeenCalledOnce();
  });

  it("holds the field while input is unacknowledged, whatever the time", () => {
    const clock = clockTimers(ackMode);
    const acks = fakeAcks(ackMode);
    const echo = createEchoFilter({ now: clock.now, ...clock.options, acks: acks.acks });
    const field = new FakeInput();
    const focus = { element: field as unknown as HTMLInputElement, nodeId: 9 };
    acks.send();
    field.value = "x";
    echo.input(focus);
    // A 1.5 s round trip: the page's echo of an earlier state comes before its ack.
    clock.to(1_400);
    expect(echo.typingWithin(400)).toBe(ackMode);
    const passed = echo(inputEvent(9, ""), clock.to(1_500));
    expect(passed === null).toBe(ackMode);
  });
});

describe("echo window with acks the page could not fence", () => {
  it("goes back to the timers after a final dispatch-only ack, and to acks after a fenced one", () => {
    const clock = clockTimers(false);
    const acks = fakeAcks(true);
    const closed: string[] = [];
    const echo = createEchoFilter({
      now: clock.now,
      ...clock.options,
      acks: acks.acks,
      onWindowClosed: ({ ms, how }) => closed.push(`${how}@${ms}`),
    });
    const field = new FakeInput();
    const focus = { element: field as unknown as HTMLInputElement, nodeId: 9 };
    echo.setFocused(focus);
    acks.send();
    field.value = "a";
    echo.input(focus);
    // An agent from before fences: the quiet fence's ack is final, and dispatch only.
    clock.to(100);
    acks.settle({ iseq: 1, mode: "dispatch", final: true });
    // Held by the decay timer, not the 3 s ceiling.
    expect(echo(inputEvent(9, ""), clock.to(500))).toBeNull();
    expect(echo.typingWithin(400)).toBe(false);
    clock.to(1_000);
    expect(closed).toEqual(["decay@1000"]);
    expect(echo(inputEvent(9, "a"), clock.to(1_100))).not.toBeNull();
    // A fenced ack again: the next burst is closed by its final ack.
    acks.settle({ iseq: 1, mode: "page", edit: null });
    clock.to(2_000);
    acks.send();
    field.value = "ab";
    echo.input(focus);
    expect(echo(inputEvent(9, "a"), clock.to(2_050))).toBeNull();
    acks.settle({
      iseq: 2,
      final: true,
      edit: { node: 9, len: 2, hash: editHash("ab"), sel: [2, 2] },
    });
    expect(closed).toEqual(["decay@1000", "ack@50"]);
  });
});

describe("echo window while an IME composes (ack mode)", () => {
  it("keeps a final ack that settles during a composition, and acts on it when it ends", () => {
    const clock = clockTimers(true);
    const acks = fakeAcks(true);
    let composing = false;
    const closed: string[] = [];
    const echo = createEchoFilter({
      now: clock.now,
      ...clock.options,
      acks: acks.acks,
      composing: () => composing,
      onWindowClosed: ({ how }) => closed.push(how),
    });
    const field = new FakeInput();
    const focus = { element: field as unknown as HTMLInputElement, nodeId: 9 };
    echo.setFocused(focus);
    acks.send();
    field.value = "hello";
    echo.input(focus);
    composing = true;
    acks.settle({
      iseq: 1,
      final: true,
      edit: { node: 9, len: 5, hash: editHash("hello"), sel: [5, 5] },
    });
    expect(closed).toEqual([]);
    composing = false;
    echo.compositionEnded();
    expect(closed).toEqual(["ack"]);
    // Acks after it are acted on as usual.
    acks.send();
    field.value = "hello!";
    echo.input(focus);
    acks.settle({
      iseq: 2,
      final: true,
      edit: { node: 9, len: 6, hash: editHash("hello!"), sel: [6, 6] },
    });
    expect(closed).toEqual(["ack", "ack"]);
  });

  it("writes nothing into a composing field when the liveness ceiling passes", () => {
    const clock = clockTimers(true);
    const acks = fakeAcks(true);
    let composing = false;
    const echo = createEchoFilter({
      now: clock.now,
      ...clock.options,
      acks: acks.acks,
      composing: () => composing,
    });
    const field = new FakeInput();
    const focus = { element: field as unknown as HTMLInputElement, nodeId: 9 };
    echo.setFocused(focus);
    acks.send();
    field.value = "hel";
    echo.input(focus);
    composing = true;
    // The page's older value comes, and no final ack: the composition stays open past the ceiling.
    acks.settle({ iseq: 1 });
    expect(echo(inputEvent(9, "he"), clock.to(100))).toBeNull();
    clock.to(ACK_LIVENESS_MS * 3);
    expect(field.value).toBe("hel");
    composing = false;
    echo.compositionEnded();
    clock.to(ACK_LIVENESS_MS * 4);
    // Once it ends, the ceiling lets the field go.
    expect(field.value).toBe("he");
  });
});

describe("echo window over a lost connection", () => {
  it("holds the page's older text back until the input that waited is acknowledged", () => {
    const clock = clockTimers(true);
    const acks = fakeAcks(true);
    const closed: string[] = [];
    const echo = createEchoFilter({
      now: clock.now,
      ...clock.options,
      acks: acks.acks,
      onWindowClosed: ({ how }) => closed.push(how),
    });
    const field = new FakeInput();
    const focus = { element: field as unknown as HTMLInputElement, nodeId: 9 };
    echo.setFocused(focus);
    acks.send();
    field.value = "hello";
    echo.input(focus);
    expect(echo(inputEvent(9, "hel"), clock.to(ACK_LIVENESS_MS * 10))).toBeNull();
    expect(field.value).toBe("hello");
    expect(closed).toEqual([]);
    acks.settle({
      iseq: 1,
      final: true,
      edit: { node: 9, len: 5, hash: editHash("hello"), sel: [5, 5] },
    });
    expect(closed).toEqual(["ack"]);
    expect(field.value).toBe("hello");
  });
});

describe("echo window when the replay an ack was for is gone", () => {
  it("stays on acks: a fenced ack settled as dispatch only is no reason for the timers", () => {
    const clock = clockTimers(true);
    const acks = fakeAcks(true);
    const echo = createEchoFilter({ now: clock.now, ...clock.options, acks: acks.acks });
    const field = new FakeInput();
    const focus = { element: field as unknown as HTMLInputElement, nodeId: 9 };
    echo.setFocused(focus);
    acks.send();
    field.value = "a";
    echo.input(focus);
    acks.settle({ iseq: 1, mode: "dispatch", fenced: true, final: true });
    // Still ack mode: the next burst is held until its own final ack, with no decay timer.
    acks.send();
    field.value = "ab";
    echo.input(focus);
    expect(echo(inputEvent(9, "a"), clock.to(1_500))).toBeNull();
  });
});
