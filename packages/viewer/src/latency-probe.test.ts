import { describe, expect, it } from "vitest";
import { EventType, IncrementalSource, type Down, type eventWithTime } from "@mirror/protocol";
import {
  createLatencyProbe,
  createPictureLatencyProbe,
  PROBE_TIMEOUT_MS,
  startsProbe,
} from "./latency-probe";

function delta(
  timestamp: number,
  source: number = IncrementalSource.Mutation,
  sentAt?: number,
): Extract<Down, { t: "delta" }> {
  return {
    t: "delta",
    tab: "a",
    epoch: 1,
    seq: 1,
    data: [{ type: EventType.IncrementalSnapshot, timestamp, data: { source } } as eventWithTime],
    ...(sentAt === undefined ? {} : { sentAt }),
  };
}

function setup() {
  let local = 0;
  // The server clock runs 1_000_000 ms ahead of this device's.
  const offset = 1_000_000;
  const played: ((played: boolean) => void)[] = [];
  const probe = createLatencyProbe({
    now: () => local,
    serverNow: () => local + offset,
    rtt: () => 80,
    mark: (_tab, callback) => {
      played.push(callback);
      return true;
    },
  });
  return {
    probe,
    played,
    offset,
    at: (value: number) => {
      local = value;
    },
  };
}

const keyDown = { t: "key", tab: "a", kind: "down", key: "a", code: "KeyA" } as const;

describe("latency probe", () => {
  it("times key and pointer presses, text and values, not releases or moves", () => {
    expect(startsProbe(keyDown as never)).toBe(true);
    expect(startsProbe({ ...keyDown, kind: "up" } as never)).toBe(false);
    expect(startsProbe({ t: "ptr", tab: "a", kind: "down", x: 1, y: 1 } as never)).toBe(true);
    expect(startsProbe({ t: "ptr", tab: "a", kind: "move", x: 1, y: 1 } as never)).toBe(false);
    expect(startsProbe({ t: "text", tab: "a", text: "x" } as never)).toBe(true);
  });

  it("splits an input's way to the screen into its parts", () => {
    const { probe, played, offset, at } = setup();
    at(1_000);
    probe.sent(keyDown as never);
    // The input reached the gateway at +40 (half the round trip); the page changed at +70 and
    // the gateway sent the change at +75; it arrived at 120 and was played at 135.
    at(1_120);
    probe.received(delta(1_070 + offset, IncrementalSource.Mutation, 1_075 + offset));
    expect(played).toHaveLength(1);
    at(1_135);
    played[0]!(true);
    expect(probe.breakdown()).toEqual({
      count: 1,
      total: 135,
      page: 30,
      record: 5,
      network: 80,
      replay: 15,
    });
  });

  it("times only the first input after a pause: typing on would take the last key's change", () => {
    const { probe, played, offset, at } = setup();
    at(1_000);
    probe.sent(keyDown as never);
    at(1_100);
    probe.received(delta(1_070 + offset));
    played[0]!(true);
    at(1_200);
    probe.sent(keyDown as never); // 100 ms after the last key: not timed.
    at(1_300);
    probe.received(delta(1_280 + offset));
    expect(played).toHaveLength(1);
    at(1_450);
    probe.sent(keyDown as never); // Still typing (300 ms of quiet counts from the last key).
    at(1_550);
    probe.received(delta(1_530 + offset));
    expect(played).toHaveLength(1);
    at(2_000);
    probe.sent(keyDown as never);
    at(2_100);
    probe.received(delta(2_070 + offset));
    expect(played).toHaveLength(2);
  });

  it("ignores a page change from before the input could reach the page, and other tabs", () => {
    const { probe, played, offset, at } = setup();
    at(1_000);
    probe.sent(keyDown as never);
    probe.received(delta(500 + offset));
    // Sent at 1_000 and 40 ms on the way: a change at 1_010 was something else.
    probe.received(delta(1_010 + offset));
    probe.received({ ...delta(1_070 + offset), tab: "b" });
    expect(played).toHaveLength(0);
    expect(probe.breakdown()).toBeNull();
  });

  it("gives a probe up when more input goes out before the page answers", () => {
    const { probe, played, offset, at } = setup();
    // A press that changes nothing (the caret placed), then a key 200 ms later.
    at(1_000);
    probe.sent({ t: "ptr", tab: "a", kind: "down", x: 1, y: 1 } as never);
    at(1_200);
    probe.sent(keyDown as never);
    at(1_300);
    probe.received(delta(1_260 + offset)); // The key's change, not the press's.
    expect(played).toHaveLength(0);
    expect(probe.breakdown()).toBeNull();
  });

  it("times one input at a time, and gives one up that nothing answered", () => {
    const { probe, played, offset, at } = setup();
    at(1_000);
    probe.sent(keyDown as never);
    at(1_100);
    probe.received(delta(1_050 + offset));
    at(1_110);
    played[0]!(true);
    expect(probe.breakdown()?.total).toBe(110);

    at(2_000);
    probe.sent(keyDown as never);
    at(2_000 + PROBE_TIMEOUT_MS);
    probe.sent(keyDown as never); // The first gave nothing back: this one starts afresh.
    at(2_000 + PROBE_TIMEOUT_MS + 60);
    probe.received(delta(2_000 + PROBE_TIMEOUT_MS + 50 + offset));
    at(2_000 + PROBE_TIMEOUT_MS + 70);
    played[1]!(true);
    expect(probe.breakdown()).toMatchObject({ count: 2 });
  });

  it("leaves the gateway part unknown without sentAt, and a replay that was set aside out", () => {
    const { probe, played, offset, at } = setup();
    at(0);
    probe.sent(keyDown as never);
    at(100);
    probe.received(delta(60 + offset));
    played[0]!(false);
    expect(probe.breakdown()).toBeNull();
    at(500);
    probe.sent(keyDown as never);
    at(600);
    probe.received(delta(560 + offset));
    played[1]!(true);
    expect(probe.breakdown()).toMatchObject({ count: 1, record: null });
  });
});

describe("picture latency probe", () => {
  const move = { t: "ptr", tab: "a", kind: "move", x: 1, y: 1 } as const;
  function picture() {
    let local = 0;
    const probe = createPictureLatencyProbe({ now: () => local, rtt: () => 80 });
    return {
      probe,
      at: (value: number) => {
        local = value;
      },
    };
  }

  it("times a hover from the move to its picture being painted", () => {
    const { probe, at } = picture();
    at(1_000);
    probe.sent(move as never);
    at(1_010);
    probe.sent(move as never); // The pointer travels on: the probe keeps waiting.
    at(1_150);
    probe.received("a");
    at(1_170);
    probe.painted();
    // 170 in all: 80 on the network, 20 decoding and painting here, 70 on the server.
    expect(probe.breakdown()).toEqual({
      count: 1,
      total: 170,
      page: 70,
      record: null,
      network: 80,
      replay: 20,
    });
  });

  it("does not take a picture sooner than the input could have been answered", () => {
    const { probe, at } = picture();
    at(1_000);
    probe.sent(move as never);
    at(1_030);
    probe.received("a"); // Under most of a round trip: the page was changing anyway.
    probe.painted();
    expect(probe.breakdown()).toBeNull();
    at(1_100);
    probe.received("b"); // Another tab.
    probe.painted();
    expect(probe.breakdown()).toBeNull();
    at(1_120);
    probe.received("a");
    at(1_130);
    probe.painted();
    expect(probe.breakdown()).toMatchObject({ total: 130, replay: 10 });
  });

  it("times only an input after a pause", () => {
    const { probe, at } = picture();
    at(1_000);
    probe.sent(move as never);
    at(1_100);
    probe.received("a");
    probe.painted();
    at(1_200);
    probe.sent(move as never); // Still moving.
    at(1_300);
    probe.received("a");
    probe.painted();
    expect(probe.breakdown()?.count).toBe(1);
  });
});
