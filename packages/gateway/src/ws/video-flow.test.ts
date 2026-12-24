import { describe, expect, it } from "vitest";
import { createVideoFlow, LATE_MS } from "./video-flow";

function setup() {
  let clock = 1_000;
  const flow = createVideoFlow(() => clock);
  return { flow, pass: (ms: number) => (clock += ms) };
}

describe("a viewer's video", () => {
  it("is behind once a frame takes much longer than they do on this link", () => {
    const { flow, pass } = setup();
    // A link of 300 ms there and back, with four frames on their way at any time.
    for (let seq = 0; seq < 40; seq++) {
      flow.sent(seq);
      if (seq >= 4) flow.came(seq - 4);
      expect(flow.behind()).toBe(false);
      pass(75);
    }
    pass(LATE_MS + 1);
    expect(flow.behind()).toBe(true);
    // A lost packet's frames all come at once.
    flow.came(39);
    expect(flow.behind()).toBe(false);
  });

  it("is behind while more is sent than the link carries", () => {
    const { flow, pass } = setup();
    let came = -1;
    let sent = 0;
    let held = 0;
    for (let ms = 0; ms < 20_000; ms += 40) {
      pass(40);
      if (flow.behind()) held++;
      else flow.sent(sent++);
      // Half of what a page that moves gives.
      if (ms % 80 === 0 && came < sent - 1) flow.came(++came);
      // Never more on the way than makes them this much older.
      expect(sent - came).toBeLessThan(10);
    }
    expect(held).toBeGreaterThan(200);
    expect(came).toBeGreaterThan(200);
  });

  it("does not wait for a viewer that does not say what has come", () => {
    const { flow, pass } = setup();
    for (let seq = 0; seq < 100; seq++) {
      flow.sent(seq);
      pass(40);
    }
    expect(flow.behind()).toBe(false);
  });

  it("starts over with a stream that counts from the beginning", () => {
    const { flow, pass } = setup();
    flow.sent(7);
    flow.came(7);
    flow.sent(8);
    pass(5_000);
    expect(flow.behind()).toBe(true);
    flow.sent(0);
    expect(flow.behind()).toBe(false);
  });
});
