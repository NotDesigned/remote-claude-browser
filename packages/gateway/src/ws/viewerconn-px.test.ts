import { encodeMsg, joinPieces, PIECE_SIZE, type Down } from "@mirror/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PX_MAX_IN_FLIGHT, STALL_BYTES, ViewerConn, type ViewerSocket } from "./viewerconn";

class Socket implements ViewerSocket {
  readyState = 1;
  bufferedAmount = 0;
  sent: Down[] = [];
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Down);
  }
}

const frame = (data: string, tab = "t1"): Extract<Down, { t: "px" }> => ({
  t: "px",
  tab,
  data,
  w: 10,
  h: 10,
});
const deliver = (viewer: ViewerConn, msg: Down) => viewer.send(msg, encodeMsg(msg));
const pixels = (socket: Socket) =>
  socket.sent.filter((msg) => msg.t === "px").map((msg) => (msg as { data: string }).data);

afterEach(() => vi.useRealTimers());

describe("ViewerConn pixel pacing", () => {
  it("keeps a bounded number of frames in flight and sends only the newest waiting frame", () => {
    const socket = new Socket();
    let now = 0;
    const viewer = new ViewerConn(socket, () => [], { now: () => now });

    for (let index = 0; index < PX_MAX_IN_FLIGHT + 3; index++) deliver(viewer, frame(`f${index}`));
    expect(pixels(socket)).toEqual(["f0", "f1"]);

    now = 100;
    viewer.ackPx("t1");
    // f2 and f3 were superseded while waiting; only the newest picture is worth sending.
    expect(pixels(socket)).toEqual(["f0", "f1", "f4"]);
    viewer.ackPx("t1");
    expect(pixels(socket)).toHaveLength(3);
    viewer.dispose();
  });

  it("paces each tab independently", () => {
    const socket = new Socket();
    const viewer = new ViewerConn(socket, () => [], { now: () => 0 });
    deliver(viewer, frame("a0", "a"));
    deliver(viewer, frame("a1", "a"));
    deliver(viewer, frame("a2", "a"));
    deliver(viewer, frame("b0", "b"));
    expect(pixels(socket)).toEqual(["a0", "a1", "b0"]);
    viewer.dispose();
  });

  it("flushes a waiting frame after the ack timeout so static pages never freeze", () => {
    vi.useFakeTimers();
    const socket = new Socket();
    const viewer = new ViewerConn(socket, () => [], { pxAckTimeoutMs: 500, now: () => Date.now() });
    deliver(viewer, frame("f0"));
    deliver(viewer, frame("f1"));
    deliver(viewer, frame("f2"));
    expect(pixels(socket)).toEqual(["f0", "f1"]);
    vi.advanceTimersByTime(499);
    expect(pixels(socket)).toEqual(["f0", "f1"]);
    vi.advanceTimersByTime(1);
    expect(pixels(socket)).toEqual(["f0", "f1", "f2"]);
    viewer.dispose();
  });

  it("drops a waiting frame when the tab leaves pixel mode", () => {
    vi.useFakeTimers();
    const socket = new Socket();
    const viewer = new ViewerConn(socket, () => [], { pxAckTimeoutMs: 500, now: () => Date.now() });
    deliver(viewer, frame("f0"));
    deliver(viewer, frame("f1"));
    deliver(viewer, frame("stale"));
    deliver(viewer, { t: "mode", tab: "t1", mode: "dom" });
    vi.advanceTimersByTime(1_000);
    viewer.ackPx("t1");
    expect(pixels(socket)).toEqual(["f0", "f1"]);
    // Re-entering pixel mode starts with a fresh window.
    deliver(viewer, frame("fresh"));
    expect(pixels(socket)).toEqual(["f0", "f1", "fresh"]);
    viewer.dispose();
  });
});

describe("the page behind its picture", () => {
  const large = (epoch: number): Extract<Down, { t: "snapshot" }> => ({
    t: "snapshot",
    tab: "t1",
    epoch,
    seq: 1,
    data: [
      {
        type: 4,
        timestamp: epoch,
        data: { href: "x".repeat(4 * PIECE_SIZE), width: 1, height: 1 },
      },
    ],
  });
  const delta = (seq: number): Down => ({
    ...{ t: "delta", tab: "t1", epoch: 1, seq },
    data: [{ type: 4, timestamp: seq, data: { href: "", width: 1, height: 1 } }],
  });
  const vid = (seq: number): Down => ({
    ...{ t: "vid", tab: "t1", seq, key: false, w: 1, h: 1, data: new Uint8Array(1) },
  });
  function setup(picture?: "first" | "later", join: Down[] = []) {
    vi.useFakeTimers();
    const sent: string[] = [];
    const arriving: (() => void)[] = [];
    const joiner = joinPieces();
    const viewer = new ViewerConn(
      {
        readyState: 1,
        bufferedAmount: 0,
        send(data) {
          if (typeof data !== "string") return void sent.push("frame");
          const whole = joiner.add(data);
          sent.push(whole === null ? "piece" : (JSON.parse(whole as string) as Down).t);
        },
      },
      () => join,
      { pieces: true, whenHere: (then) => arriving.push(then), ...(picture && { picture }) },
    );
    const give = (message: Down) =>
      viewer.send(message, message.t === "vid" ? new Uint8Array(9) : encodeMsg(message));
    return { sent, give, viewer, come: () => arriving.splice(0).forEach((then) => then()) };
  }

  it("goes piece by piece, with room for the picture's frames, and stays in order", () => {
    const { sent, give, come, viewer } = setup("later");
    give({ t: "mode", tab: "t1", mode: "px" });
    give(large(1));
    give(delta(2));
    expect(sent).toEqual(["mode", "piece", "piece"]);
    give(vid(1));
    expect(sent.at(-1)).toBe("frame");
    for (const _ of [1, 2, 3]) come();
    expect(sent.slice(4)).toEqual(["piece", "piece", "snapshot", "delta"]);
    // What is small goes at once then, and all of it without a picture.
    give(delta(3));
    give(large(2));
    expect(sent.slice(8)).toEqual(["delta", "piece", "piece"]);
    give({ t: "mode", tab: "t1", mode: "dom" });
    expect(sent.slice(11)).toEqual(["mode", "piece", "piece", "snapshot"]);
    viewer.dispose();
  });

  it("does not hold back what the page changes behind the last of the pieces", () => {
    const { sent, give, come, viewer } = setup("later");
    give({ t: "mode", tab: "t1", mode: "px" });
    give(large(1));
    // A page that streams, or somebody types: more messages in a round trip than pieces go in one.
    for (let seq = 2; seq < 42; seq++) give(delta(seq));
    for (const _ of [1, 2]) come();
    expect(sent.filter((what) => what === "delta")).toHaveLength(40);
    viewer.dispose();
  });

  it("goes no further once another tab is in front, whose page is next", () => {
    const { sent, give, come, viewer } = setup("later");
    const inFront = (tab: string): Down => ({
      t: "tabs",
      tabs: ["t1", "t2"].map((id) => ({ id, title: "", url: "", active: id === tab })),
    });
    give(inFront("t1"));
    give({ t: "mode", tab: "t1", mode: "px" });
    give(large(1));
    give(delta(2));
    give(inFront("t2"));
    give({ ...large(2), tab: "t2" });
    for (const _ of [1, 2, 3, 4]) come();
    // Of the first a piece or two, then a word that it ends there; and all of the second.
    expect(sent.slice(2)).toEqual([
      ...["piece", "piece", "piece", "tabs"],
      ...["piece", "piece", "piece", "piece", "snapshot"],
    ]);
    // The list also comes for a title that changes, with the same tab in front.
    give({ ...large(3), tab: "t2" });
    give(inFront("t2"));
    for (const _ of [1, 2, 3, 4]) come();
    expect(sent.at(-1)).toBe("snapshot");
    viewer.dispose();
  });

  it("holds no more than a stalled socket would, and what was left out comes after that", () => {
    const { sent, give, come, viewer } = setup("later", [delta(99)]);
    const much = (seq: number, tab = "t1"): Down => ({
      ...{ t: "delta", tab, epoch: 1, seq },
      data: [{ type: 4, timestamp: seq, data: { href: "x".repeat(2 ** 20), width: 1, height: 1 } }],
    });
    give({ t: "mode", tab: "t1", mode: "px" });
    give(large(1));
    const taken = Array.from({ length: 20 }, (_, at) => give(much(at + 2)));
    expect(taken.lastIndexOf(true)).toBe(STALL_BYTES / 2 ** 20 - 1);
    // The picture goes on meanwhile.
    expect(give(vid(1))).toBe(true);
    expect(sent.at(-1)).toBe("frame");
    // Nothing is added until it has all gone, or changes would be missing in between.
    for (let round = 0; round < 40; round++) come();
    expect(give(delta(98))).toBe(false);
    for (let round = 0; round < 100; round++) come();
    const before = sent.filter((what) => what === "delta").length;
    expect(before).toBe(taken.filter(Boolean).length);
    vi.advanceTimersByTime(1_000);
    expect(sent.filter((what) => what === "delta")).toHaveLength(before + 1);
    expect(give(delta(100))).toBe(true);

    // What another tab missed is of no use in this one.
    give(large(1));
    for (let seq = 101; seq < 121; seq++) give(much(seq));
    give({ t: "tabs", tabs: [{ id: "t2", title: "", url: "", active: true }] });
    expect(give({ ...delta(1), tab: "t2" } as Down)).toBe(true);
    viewer.dispose();
  });

  it("waits for the first picture of a viewer that opens in it, but not for ever", () => {
    for (const comes of [true, false]) {
      const { sent, give, viewer } = setup("first");
      give({ t: "mode", tab: "t1", mode: "dom" });
      give(large(1));
      expect(sent).toEqual(["mode"]);
      if (comes) give(vid(1));
      else vi.advanceTimersByTime(3_000);
      expect(sent.slice(1)).toEqual(
        comes ? ["frame", "piece", "piece"] : ["piece", "piece", "piece", "piece", "snapshot"],
      );
      viewer.dispose();
    }
  });

  it("comes whole after its picture for a viewer from before, which has not kept it", () => {
    const { sent, give, viewer } = setup(undefined, [large(1)]);
    give({ t: "mode", tab: "t1", mode: "dom" });
    give({ t: "mode", tab: "t1", mode: "px" });
    give(large(1));
    give(delta(2));
    viewer.sendJoinPayload();
    expect(sent).toEqual(["mode", "mode"]);
    // One for a new size, and the page of a tab that has no picture yet, are not cut by one.
    for (const whole of [
      { ...large(1), reason: "viewport" as const },
      { ...large(1), tab: "t2" },
    ]) {
      give(whole);
      expect(sent.splice(2)).toEqual(["piece", "piece", "piece", "piece", "snapshot"]);
    }
    give({ t: "mode", tab: "t1", mode: "dom" });
    expect(sent.slice(2)).toEqual(["mode", "piece", "piece", "piece", "piece", "snapshot"]);
    viewer.dispose();
  });
});
