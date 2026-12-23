import { describe, expect, it } from "vitest";
import { createServerClock } from "./clock";

describe("server clock", () => {
  it.each([-5_000, 8_000])("sees past a viewer clock that is off by %dms", (viewerOffset) => {
    const serverNow = 100_000;
    const oneWayMs = 20;
    const clock = createServerClock(() => serverNow + viewerOffset);
    // The gateway stamped this before the one-way trip.
    clock.observeServerTime(serverNow - oneWayMs);
    clock.observeRtt(oneWayMs * 2);
    // A slower sample says less about the way than the best one.
    clock.observeRtt(oneWayMs * 20);
    expect(clock.estimatedServerNow()).toBe(serverNow);
  });

  it("is this device's own clock before the gateway has said anything", () => {
    expect(createServerClock(() => 10_000).estimatedServerNow()).toBe(10_000);
  });
});
