// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { editHash, type Up } from "@mirror/protocol";
import { createBufferedInput } from "./buffered";
import { FakeDocument, FakeEventTarget, fakeEvent } from "./proxy-test-dom";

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
    nodeId: () => 9,
    send: (m) => !!sent.push(m),
    lastStamped: () => sent.length,
  });
  const open = async (tab = "a") => {
    const frame = new FakeEventTarget();
    const field = new FakeDocument().createElement("div");
    field.closest = () => field;
    field.focus();
    buffer.attach(tab, frame as unknown as Window);
    frame.emit(fakeEvent("focusin", { target: field }));
    await Promise.resolve();
    const fields = doc.body.children[0]!.children.filter((el) => el.tagName === "TEXTAREA");
    return { input: fields[1]! as unknown as HTMLTextAreaElement, previous: fields[0]! };
  };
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
  return { buffer, sent, open, ack };
}
function enter(input: HTMLTextAreaElement, keyCode = 13) {
  input.onkeydown!(fakeEvent("keydown", { key: "Enter", keyCode }) as unknown as KeyboardEvent);
}

it("keeps candidate confirmation local, including keyCode 229 after compositionend", async () => {
  const { open, sent } = setup();
  const { input } = await open();
  const field = input as unknown as FakeEventTarget;
  input.value = "你好";
  field.emit(fakeEvent("compositionstart"));
  enter(input);
  field.emit(fakeEvent("compositionend"));
  enter(input, 229);
  expect(sent).toEqual([]);
  enter(input);
  expect(sent).toMatchObject([{ t: "text", insert: "你好" }]);
});

it("keeps interrupted drafts per tab, ignores late acks and forgets closed tabs", async () => {
  const { buffer, open, sent, ack } = setup();
  const { input } = await open();
  input.value = "第一条";
  enter(input);
  input.value = "第二条";
  buffer.hide();
  ack("第一条");
  expect(sent).toHaveLength(1);
  expect((await open("b")).input.value).toBe("");
  const restored = await open();
  expect(restored.previous.value).toBe("第一条");
  expect(restored.input.value).toBe("第二条");
  buffer.forget("a");
  expect((await open()).input.value).toBe("");
});

it("does not submit a changed remote value or overwrite the next composition", async () => {
  const { open, ack, sent } = setup();
  const { input, previous } = await open();
  input.value = "发送";
  enter(input);
  (input as unknown as FakeEventTarget).emit(fakeEvent("compositionstart"));
  input.value = "zhong";
  ack("发错");
  expect(input.value).toBe("zhong");
  expect(previous.value).toBe("发送");
  expect(sent).toHaveLength(1);
});

it("retains an unconfirmed submission without retrying on timeout", async () => {
  const { open, sent, ack } = setup();
  const { input } = await open();
  input.value = "草稿";
  enter(input);
  vi.advanceTimersByTime(11000);
  ack("草稿");
  expect(input.value).toBe("草稿");
  expect(sent).toHaveLength(1);
});
