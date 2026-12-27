import {
  encodeMsg,
  EventType,
  IncrementalSource,
  type Down,
  type eventWithTime,
  type TabId,
} from "@mirror/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeDownOnce } from "../hub/tabhub";
import { decodeSent } from "./decode-sent.test-util";
import {
  CATCH_UP_INTERVAL_MS,
  EDITOR_CATCH_UP_INTERVAL_MS,
  STALL_BYTES,
  ViewerConn,
  type ReplayCursor,
  type ViewerSocket,
} from "./viewerconn";

class MockSocket implements ViewerSocket {
  readyState = 1;
  bufferedAmount = 0;
  readonly raw: (string | Uint8Array)[] = [];
  get messages(): Down[] {
    return this.raw.map(decodeSent);
  }
  send(serialized: string | Uint8Array): void {
    this.raw.push(serialized);
  }
}

const delta = (seq: number, tab = "T1", epoch = 1): Extract<Down, { t: "delta" }> => ({
  t: "delta",
  tab,
  epoch,
  seq,
  data: [
    {
      type: EventType.IncrementalSnapshot,
      timestamp: seq,
      data: { source: IncrementalSource.Scroll, id: 1, x: 0, y: seq },
    },
  ],
});
const snapshot = (seq: number, tab = "T1", epoch = 1): Extract<Down, { t: "snapshot" }> => ({
  t: "snapshot",
  tab,
  epoch,
  seq,
  data: [],
});

afterEach(() => vi.useRealTimers());

describe("ViewerConn with the live tree", () => {
  it("gives a page from before the upgrade node ids as they are", () => {
    const page = {
      ...snapshot(1),
      data: [
        {
          type: EventType.FullSnapshot,
          timestamp: 1,
          data: {
            node: { type: 0, id: 7, childNodes: [{ type: 3, textContent: "x", id: 9 }] },
            initialOffset: { top: 0, left: 0 },
          },
        } as eventWithTime,
      ],
    };
    for (const plainIds of [false, true]) {
      const socket = new MockSocket();
      new ViewerConn(socket, () => [], { plainIds }).send(page, encodeMsg(page));
      expect(socket.messages).toEqual([page]);
      expect(String(socket.raw[0]).includes('"steps"')).toBe(!plainIds);
    }
  });

  it("drops a tab's live deltas while its catch-up waits, which then covers them", () => {
    vi.useFakeTimers();
    const socket = new MockSocket();
    const viewer = new ViewerConn(socket, () => [], { catchUpIntervalMs: 1_000, drainPollMs: 10 });
    viewer.send(snapshot(1), JSON.stringify(snapshot(1)));
    // A first catch-up goes at once; a second within the interval waits.
    let current = 1;
    viewer.requestCatchUp("T1", () => [snapshot(current)]);
    viewer.requestCatchUp("T1", () => [snapshot(current)]);
    for (const seq of [2, 3, 4]) {
      current = seq;
      expect(viewer.send(delta(seq), JSON.stringify(delta(seq)))).toBe(false);
    }
    // Another tab's deltas still flow.
    expect(viewer.send(delta(9, "T2"), JSON.stringify(delta(9, "T2")))).toBe(true);
    vi.advanceTimersByTime(1_000);
    const sent = socket.messages.filter((message) => message.t !== "delta" || message.tab === "T1");
    expect(sent.map((message) => `${message.t}:${(message as { seq: number }).seq}`)).toEqual([
      "snapshot:1",
      "snapshot:1",
      "snapshot:4",
    ]);
    // Afterwards deltas flow again, from where the catch-up left the viewer.
    expect(viewer.send(delta(5), JSON.stringify(delta(5)))).toBe(true);
    viewer.dispose();
  });

  it("holds back the tab's deltas the fan-out flushes as a waiting catch-up goes", () => {
    vi.useFakeTimers();
    const socket = new MockSocket();
    const viewer = new ViewerConn(socket, () => [], { catchUpIntervalMs: 1_000, drainPollMs: 10 });
    viewer.send(snapshot(1), JSON.stringify(snapshot(1)));
    let current = 1;
    viewer.requestCatchUp("T1", () => [snapshot(current)]);
    viewer.requestCatchUp("T1", () => [snapshot(current)]);
    current = 2;
    expect(viewer.send(delta(2), JSON.stringify(delta(2)))).toBe(false);
    // The fan-out's pending batch, flushed just before the catch-up is built, holds delta 3: sent
    // ahead of the catch-up, it would reach the viewer after 1, past the 2 it never got.
    viewer.setBeforeResync(() => {
      current = 3;
      viewer.send(delta(3), JSON.stringify(delta(3)));
    });
    vi.advanceTimersByTime(1_000);
    expect(
      socket.messages.map((message) => `${message.t}:${(message as { seq: number }).seq}`),
    ).toEqual(["snapshot:1", "snapshot:1", "snapshot:3"]);
    expect(viewer.send(delta(4), JSON.stringify(delta(4)))).toBe(true);
    viewer.dispose();
  });

  it("keeps a tab's deltas flowing while an editor's catch-up waits, built from what was sent", () => {
    vi.useFakeTimers();
    const socket = new MockSocket();
    const viewer = new ViewerConn(socket, () => [], { catchUpIntervalMs: 1_000, drainPollMs: 10 });
    viewer.send(snapshot(1), JSON.stringify(snapshot(1)));
    // The editor's catch-up: what the viewer lacks after its cursor, then the editor where the
    // page stands.
    let last = 1;
    const editor = (): Down[] => {
      const tail: Down[] = [];
      for (let seq = viewer.cursorFor("T1")!.nextSeq; seq <= last; seq++) tail.push(delta(seq));
      return [...tail, { t: "caught-up", tab: "T1", epoch: 1, seq: last }];
    };
    viewer.requestCatchUp("T1", editor, true);
    viewer.requestCatchUp("T1", editor, true);
    // The page in view goes on while the second waits out the interval.
    for (const seq of [2, 3]) {
      last = seq;
      expect(viewer.send(delta(seq), JSON.stringify(delta(seq)))).toBe(true);
    }
    vi.advanceTimersByTime(1_000);
    expect(
      socket.messages.map((message) => `${message.t}:${(message as { seq: number }).seq}`),
    ).toEqual(["snapshot:1", "caught-up:1", "delta:2", "delta:3", "caught-up:3"]);
    // A catch-up that covers the deltas, asked for while the editor's waits, holds them back.
    viewer.requestCatchUp("T1", editor, true);
    viewer.requestCatchUp("T1", () => [snapshot(4)]);
    expect(viewer.send(delta(4), JSON.stringify(delta(4)))).toBe(false);
    viewer.dispose();
  });

  it("sends an editor's catch-up soon after the last, unless that had the whole page", () => {
    vi.useFakeTimers();
    const socket = new MockSocket();
    const viewer = new ViewerConn(socket, () => []);
    const editor = (): Down[] => [{ t: "caught-up", tab: "T1", epoch: 1, seq: 1 }];
    viewer.requestCatchUp("T1", editor, true);
    for (const payload of [editor, () => [snapshot(1)], editor]) {
      viewer.requestCatchUp("T1", payload, true);
      vi.advanceTimersByTime(EDITOR_CATCH_UP_INTERVAL_MS);
    }
    expect(socket.messages.map(({ t }) => t)).toEqual(["caught-up", "caught-up", "snapshot"]);
    vi.advanceTimersByTime(CATCH_UP_INTERVAL_MS);
    expect(socket.messages.at(-1)!.t).toBe("caught-up");
    viewer.dispose();
  });

  it("drains a stall from its own cursors, so a short one costs only the tail", () => {
    vi.useFakeTimers();
    const socket = new MockSocket();
    let asked: ReadonlyMap<TabId, ReplayCursor> | undefined;
    const viewer = new ViewerConn(
      socket,
      (cursors) => {
        asked = cursors === undefined ? undefined : new Map(cursors);
        return cursors?.has("T1") ? [delta(3)] : [snapshot(3)];
      },
      { drainPollMs: 10 },
    );
    viewer.send(snapshot(1), JSON.stringify(snapshot(1)));
    viewer.send(delta(2), JSON.stringify(delta(2)));
    socket.bufferedAmount = STALL_BYTES + 1;
    expect(viewer.send(delta(3), JSON.stringify(delta(3)))).toBe(false);
    socket.bufferedAmount = 0;
    vi.advanceTimersByTime(20);
    expect(asked).toEqual(new Map([["T1", { epoch: 1, nextSeq: 3 }]]));
    expect(socket.messages.at(-1)).toEqual(delta(3));
    viewer.dispose();
  });

  it("sends a catch-up's text as the hub serialized it", () => {
    const socket = new MockSocket();
    const viewer = new ViewerConn(socket, () => []);
    const message = delta(2);
    const text = encodeDownOnce(message);
    const caughtUp: Down = { t: "caught-up", tab: "T1", epoch: 1, seq: 2 };
    viewer.sendCatchUp([message, caughtUp]);
    expect(socket.raw[0]).toBe(text);
    // caught-up moves the connection's cursor as a delta does.
    expect(viewer.cursorFor("T1")).toEqual({ epoch: 1, nextSeq: 3 });
  });

  it("takes a held replay from before the connection, or no further than it sent", () => {
    const socket = new MockSocket();
    const viewer = new ViewerConn(socket, () => []);
    viewer.send(snapshot(10), JSON.stringify(snapshot(10)));
    viewer.setHeld([
      { tab: "T1", epoch: 1, nextSeq: 8 },
      { tab: "T2", epoch: 1, nextSeq: 3 },
    ]);
    expect(viewer.heldCursor("T1")).toEqual({ epoch: 1, nextSeq: 8 });
    // Nothing was sent of T2 here: the page kept it over a lost connection.
    expect(viewer.heldCursor("T2")).toEqual({ epoch: 1, nextSeq: 3 });
    viewer.setHeld([{ tab: "T1", epoch: 1, nextSeq: 12 }]);
    expect(viewer.heldCursor("T1")).toBeUndefined();
    viewer.setHeld([{ tab: "T1", epoch: 2, nextSeq: 5 }]);
    expect(viewer.heldCursor("T1")).toBeUndefined();
    // A new set replaces the old one.
    viewer.setHeld([]);
    expect(viewer.heldCursor("T1")).toBeUndefined();
  });
});
