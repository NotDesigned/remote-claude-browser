// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentMsg } from "@mirror/protocol";
import { createCommandHandler } from "./commands";
import { caretFromEnd, placeCaretFromEnd, revealCaret } from "./caret-view";

afterEach(() => vi.unstubAllGlobals());

/** A text node, as a plain object. */
interface FakeText {
  nodeType: 3;
  nodeName: "#text";
  data: string;
  childNodes: never[];
  parentElement: null;
}

function text(data: string): FakeText {
  return { nodeType: 3, nodeName: "#text", data, childNodes: [], parentElement: null };
}

/** A box of `height` px at `top` scrolling `content` px, and the caret's rect inside it. */
function box(options: { top: number; height: number; content: number; overflowY?: string }) {
  const scroller = {
    nodeType: 1,
    scrollTop: 0,
    clientTop: 0,
    clientHeight: options.height,
    scrollHeight: options.content,
    parentElement: null as unknown,
    getBoundingClientRect: () => ({ top: options.top, bottom: options.top + options.height }),
  };
  // Assignments past the end are clamped, as a browser does.
  let scrollTop = 0;
  Object.defineProperty(scroller, "scrollTop", {
    get: () => scrollTop,
    set: (value: number) =>
      (scrollTop = Math.max(0, Math.min(value, options.content - options.height))),
  });
  return scroller;
}

function caretIn(scroller: ReturnType<typeof box>, caretY: () => number, overflowY = "auto") {
  vi.stubGlobal("Node", { ELEMENT_NODE: 1, TEXT_NODE: 3 });
  const textNode = { nodeType: 3, parentElement: null };
  const page = { nodeType: 1, parentElement: null };
  scroller.parentElement = page;
  const document = {
    scrollingElement: page,
    body: page,
    defaultView: { getComputedStyle: () => ({ overflowY }) },
    getSelection: () => ({ rangeCount: 1, focusNode: textNode, focusOffset: 0 }),
    createRange: () => ({
      setStart: vi.fn(),
      collapse: vi.fn(),
      getClientRects: () => [{ top: caretY(), bottom: caretY() + 20, height: 20 }],
    }),
  };
  const host = {
    nodeType: 1,
    ownerDocument: document,
    parentElement: scroller,
    contains: (node: unknown) => node === textNode,
    scrollHeight: 0,
    clientHeight: 0,
    getBoundingClientRect: () => ({ top: 0, bottom: 0 }),
  };
  return host as unknown as HTMLElement;
}

describe("revealCaret", () => {
  it("scrolls the composer's box down to a caret below it, as typing there would", () => {
    const scroller = box({ top: 500, height: 120, content: 1100 });
    // The caret's line is 1060 px into the content: below the box while it is at its top.
    const host = caretIn(scroller, () => 500 + 1060 - scroller.scrollTop);
    expect(revealCaret(host)).toBe(true);
    expect(scroller.scrollTop).toBe(964);
    // In view now: nothing more to do.
    expect(revealCaret(host)).toBe(false);
    expect(scroller.scrollTop).toBe(964);
  });

  it("scrolls up to a caret above the box", () => {
    const scroller = box({ top: 500, height: 120, content: 1100 });
    scroller.scrollTop = 900;
    const host = caretIn(scroller, () => 500 + 100 - scroller.scrollTop);
    expect(revealCaret(host)).toBe(true);
    expect(scroller.scrollTop).toBe(96);
  });

  it("leaves a box alone where the caret is seen, and a box that does not scroll", () => {
    const seen = box({ top: 500, height: 120, content: 1100 });
    seen.scrollTop = 400;
    expect(revealCaret(caretIn(seen, () => 500 + 450 - seen.scrollTop))).toBe(false);
    expect(seen.scrollTop).toBe(400);
    const hidden = box({ top: 500, height: 120, content: 1100 });
    expect(revealCaret(caretIn(hidden, () => 1560, "hidden"))).toBe(false);
    expect(hidden.scrollTop).toBe(0);
  });

  it("never throws on a page's odd DOM", () => {
    expect(revealCaret({} as HTMLElement)).toBe(false);
  });
});

describe("caret-tail command", () => {
  it("puts the caret back as far from the end as it was before a multi-line insert", () => {
    vi.stubGlobal("NodeFilter", { SHOW_TEXT: 4 });
    vi.stubGlobal("Node", { ELEMENT_NODE: 1, TEXT_NODE: 3 });
    const texts = [text("one"), text("tail")];
    const caret: { node: FakeText; offset: number } = { node: texts[1]!, offset: 0 };
    const document = {
      activeElement: null as unknown,
      defaultView: null,
      getSelection: () => ({
        rangeCount: 1,
        get focusNode() {
          return caret.node;
        },
        get focusOffset() {
          return caret.offset;
        },
        setBaseAndExtent: (node: FakeText, offset: number) =>
          Object.assign(caret, { node, offset }),
      }),
      createRange: () => {
        let start = { node: texts[0]!, offset: 0 };
        return {
          setStart: (node: FakeText, offset: number) => (start = { node, offset }),
          setEnd: vi.fn(),
          collapse: vi.fn(),
          getClientRects: () => [],
          toString: () => {
            const index = texts.indexOf(start.node);
            return (
              start.node.data.slice(start.offset) +
              texts
                .slice(index + 1)
                .map((node) => node.data)
                .join("")
            );
          },
        };
      },
      createTreeWalker: () => {
        let index = 0;
        return { nextNode: () => texts[index++] ?? null };
      },
    };
    const host = {
      nodeType: 1,
      isContentEditable: true,
      parentElement: null,
      ownerDocument: document,
      childNodes: texts,
      contains: (node: FakeText) => texts.includes(node),
    };
    document.activeElement = host;
    vi.stubGlobal("document", document);
    const messages: AgentMsg[] = [];
    const handler = createCommandHandler({ emit: (message) => messages.push(message) }, {});
    handler({ cmd: "caret-tail", reqId: 1, phase: "mark" });
    // Chrome split the inserted text into paragraphs and left the caret inside them.
    texts.splice(1, 0, text("two"), text("three"));
    caret.node = texts[2]!;
    caret.offset = 1;
    handler({ cmd: "caret-tail", reqId: 2, phase: "restore" });
    expect(caret).toEqual({ node: texts[3], offset: 0 });
    expect(messages).toEqual([
      { kind: "cmdres", reqId: 1, ok: true },
      { kind: "cmdres", reqId: 2, ok: true },
    ]);
    // A restore without a mark moves nothing.
    caret.offset = 2;
    handler({ cmd: "caret-tail", reqId: 3, phase: "restore" });
    expect(caret.offset).toBe(2);
  });
});

describe("caret at a distance from the end", () => {
  it("is put back where it was counted from the end of the text", () => {
    vi.stubGlobal("NodeFilter", { SHOW_TEXT: 4 });
    const texts = [text("pasted line 1"), text("pasted line 2"), text("tail")];
    let selected: [unknown, number] | null = null;
    const document = {
      getSelection: () => ({
        rangeCount: 1,
        focusNode: texts[1],
        focusOffset: 3,
        setBaseAndExtent: (node: unknown, offset: number) => (selected = [node, offset]),
      }),
      createRange: () => {
        let start = 0;
        return {
          setStart: (_node: unknown, offset: number) => (start = offset),
          setEnd: vi.fn(),
          // The text after (texts[1], 3): the rest of that node and the next one.
          toString: () => texts[1]!.data.slice(start) + texts[2]!.data,
        };
      },
      createTreeWalker: () => {
        let index = 0;
        return { nextNode: () => texts[index++] ?? null };
      },
    };
    const host = { ownerDocument: document, contains: () => true, childNodes: texts };
    const fromEnd = caretFromEnd(host as unknown as HTMLElement);
    expect(fromEnd).toBe(14);
    expect(placeCaretFromEnd(host as unknown as HTMLElement, 0)).toBe(true);
    expect(selected).toEqual([texts[2], 4]);
    expect(placeCaretFromEnd(host as unknown as HTMLElement, fromEnd!)).toBe(true);
    expect(selected).toEqual([texts[1], 3]);
    expect(placeCaretFromEnd(host as unknown as HTMLElement, 100)).toBe(false);
  });
});
