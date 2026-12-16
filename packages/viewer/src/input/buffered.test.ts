// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { editHash, type Up } from "@mirror/protocol";
import { createBufferedInput } from "./buffered";
import { FakeDocument, FakeEventTarget, fakeEvent } from "./proxy-test-dom";

vi.mock("./hybrid-input", () => ({
  domField: (element: HTMLElement) => ({
    element,
    text: () => element.textContent ?? "",
    write: (text: string) => {
      element.textContent = text;
    },
  }),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function setup() {
  vi.useFakeTimers();
  const doc = new FakeDocument();
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", doc.defaultView);
  const sent: Up[] = [];
  const buffer = createBufferedInput({
    enabled: () => true,
    files: () => {},
    nodeId: () => 9,
    send: (m) => !!sent.push(m),
    lastStamped: () => sent.length,
  });
  const open = (tab = "a") => {
    const frame = new FakeEventTarget();
    const input = new FakeDocument().createElement("div");
    input.closest = (selector) => (selector === "form" ? null : input);
    Object.assign(input.ownerDocument, {
      querySelector: () => null,
      documentElement: { clientWidth: 390 },
    });
    input.focus();
    buffer.attach(tab, frame as unknown as Window);
    const emit = (type: string, init = {}) =>
      frame.emit(fakeEvent(type, { target: input, ...init }));
    emit("focusin");
    const enter = (keyCode = 13) => emit("keydown", { key: "Enter", keyCode });
    return { input, enter, emit };
  };
  const recover = () =>
    (doc.body.children[0] as unknown as HTMLButtonElement).onclick!.call(
      doc.body.children[0] as unknown as HTMLButtonElement,
      {} as PointerEvent,
    );
  const ack = (text: string) =>
    buffer.settled({
      tab: "a",
      iseq: 1,
      mode: "page",
      fenced: true,
      failed: [],
      final: true,
      failedValue: false,
      edit: { node: 9, len: text.length, hash: editHash(text), sel: [0, 0] },
    });
  return { buffer, sent, open, ack, recover };
}

it("keeps candidate confirmation local, including keyCode 229 after compositionend", () => {
  const { open, sent } = setup();
  const { input, enter, emit } = open();
  input.textContent = "你好";
  emit("compositionstart");
  enter();
  emit("compositionend");
  enter(229);
  expect(sent).toEqual([]);
  enter();
  expect(sent).toMatchObject([{ t: "text", insert: "你好" }]);
});

it("keeps interrupted drafts per tab, ignores late acks and forgets closed tabs", () => {
  const { buffer, open, sent, ack, recover } = setup();
  const { input, enter } = open();
  input.textContent = "第一条";
  enter();
  input.textContent = "第二条";
  buffer.hide();
  ack("第一条");
  expect(sent).toHaveLength(1);
  expect(open("b").input.textContent).toBe("");
  const restored = open();
  expect(restored.input.textContent).toBe("第二条");
  recover();
  expect(restored.input.textContent).toBe("第一条");
  buffer.forget("a");
  expect(open().input.textContent).toBe("");
});

it("does not submit a changed remote value or overwrite the next composition", () => {
  const { open, ack, sent, recover } = setup();
  const { input, enter, emit } = open();
  input.textContent = "发送";
  enter();
  emit("compositionstart");
  input.textContent = "zhong";
  ack("发错");
  expect(input.textContent).toBe("zhong");
  emit("compositionend");
  recover();
  expect(input.textContent).toBe("发送");
  expect(sent).toHaveLength(1);
});

it("retains an unconfirmed submission without retrying on timeout", () => {
  const { open, sent, ack } = setup();
  const { input, enter } = open();
  input.textContent = "草稿";
  enter();
  vi.advanceTimersByTime(11000);
  ack("草稿");
  expect(input.textContent).toBe("草稿");
  expect(sent).toHaveLength(1);
});
