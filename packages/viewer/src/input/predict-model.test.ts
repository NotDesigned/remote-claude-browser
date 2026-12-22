// @vitest-environment node
import { describe, expect, it } from "vitest";
import { editHash } from "@mirror/protocol";
import type { SettledAck } from "./input-seq";
import { createPredictionModel, type PendingEdit } from "./predict-model";

const typed = (text: string, iseq: number): PendingEdit => ({
  first: iseq,
  last: iseq + 1,
  ops: [{ t: "char", text }],
  iseqs: [iseq],
  text,
});
const ack = (iseq: number, extra: Partial<SettledAck> = {}): SettledAck => ({
  tab: "t",
  iseq,
  mode: "page",
  fenced: true,
  failed: [],
  failedValue: false,
  final: true,
  ...extra,
});
const page = (text: string, sel: [number, number] = [text.length, text.length]) => ({
  edit: { node: 7, len: text.length, hash: editHash(text), sel },
});

function setup(text: string) {
  const time = { now: 0 };
  const model = createPredictionModel({ now: () => time.now, rtt: () => null });
  model.retarget(text);
  return { model, time };
}

describe("prediction model", () => {
  it("adds only the edits the replay does not show yet", () => {
    const { model } = setup("ab");
    model.push(typed("c", 1));
    model.push(typed("d", 3));
    expect(model.project("ab").predicted.text).toBe("abcd");
    const ahead = model.project("abc");
    expect(ahead.remaining.map((edit) => edit.text)).toEqual(["d"]);
    expect(ahead.predicted.text).toBe("abcd");
    expect(model.project("abcd").remaining).toEqual([]);
  });

  it("goes on from the selection the page reports", () => {
    const { model } = setup("hello");
    model.settle(ack(1, page("hello", [0, 5])), 7, "hello");
    model.push(typed("x", 2));
    expect(model.project("hello").predicted).toMatchObject({ text: "x", caret: 1 });
    // A report about another field says nothing about this one.
    model.settle(ack(3, page("zzz")), 8, "x");
    expect(model.selection()).toEqual([0, 5]);
  });

  it("keeps the edits, not what they started from, when the replay is rebuilt", () => {
    const { model } = setup("ab");
    model.push(typed("c", 1));
    model.forgetBase();
    expect(model.project("xy").predicted.text).toBe("xyc");
  });

  it("gives an edit the gateway could not fence up once the field changes, or late", () => {
    const { model, time } = setup("ab");
    model.push(typed("c", 1));
    model.settle(ack(2, { mode: "dispatch" }), 7, "ab");
    model.expire("ab");
    expect(model.edits()).toHaveLength(1);
    time.now = 10_000;
    model.expire("ab");
    expect(model.edits()[0]?.dispatch?.late).toBe(true);
    model.expire("ab");
    expect(model.edits()).toHaveLength(0);

    model.push(typed("c", 3));
    model.settle(ack(4, { mode: "dispatch" }), 7, "ab");
    model.expire("abc");
    expect(model.edits()).toHaveLength(0);
  });

  it("returns the text of what was refused, and of everything given up", () => {
    const { model } = setup("ab");
    model.push(typed("c", 1));
    model.push(typed("d", 3));
    model.push(typed("e", 5));
    expect(model.settle(ack(3, { failed: [3], ...page("abc") }), 7, "abc")).toBe("d");
    expect(model.drop()).toBe("e");
    expect(model.edits()).toHaveLength(0);
  });
});
