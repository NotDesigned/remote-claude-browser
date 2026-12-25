import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDisplayRate, UNSEEN_HZ } from "./display-rate";

const LOWERED_AFTER_MS = 1_000;

describe("how often a display is drawn", () => {
  /** What the display was given, in order: a mode with this rate, or none. */
  let given: (number | null)[] = [];
  let refuses = false;
  const make = () =>
    createDisplayRate(
      "profile a",
      { display: ":5" },
      {
        apply: (server, hz) => {
          expect(server).toEqual({ display: ":5" });
          if (refuses) return Promise.reject(new Error("no"));
          given.push(hz);
          return Promise.resolve();
        },
        loweredAfterMs: LOWERED_AFTER_MS,
      },
    );
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  beforeEach(() => {
    given = [];
    refuses = false;
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("is lowered once nobody has looked for a while, and raised at once", async () => {
    const rate = make();
    rate.setSeen(false);
    await pass(LOWERED_AFTER_MS - 1);
    // Without the mode it started with: another in its place would be followed late.
    expect(given).toEqual([null]);
    // Told the same again, as every few seconds: the wait goes on.
    rate.setSeen(false);
    await pass(1);
    expect(given).toEqual([null, UNSEEN_HZ]);
    expect(console.log).toHaveBeenLastCalledWith("display: profile a is drawn 10 times a second");
    rate.setSeen(false);
    await pass(LOWERED_AFTER_MS);
    expect(given).toEqual([null, UNSEEN_HZ]);
    rate.setSeen(true);
    await pass(0);
    expect(given).toEqual([null, UNSEEN_HZ, null]);
    expect(console.log).toHaveBeenLastCalledWith("display: profile a is drawn 60 times a second");
  });

  it("is left alone when somebody only looks away", async () => {
    const rate = make();
    rate.setSeen(true);
    rate.setSeen(false);
    await pass(LOWERED_AFTER_MS / 2);
    rate.setSeen(true);
    await pass(LOWERED_AFTER_MS);
    expect(given).toEqual([null]);
    expect(console.log).toHaveBeenCalledOnce();
  });

  it("is raised by the next look when the change for the first one failed", async () => {
    const rate = make();
    rate.setSeen(false);
    await pass(LOWERED_AFTER_MS);
    refuses = true;
    rate.setSeen(true);
    await pass(0);
    expect(console.error).toHaveBeenCalledExactlyOnceWith(
      "display: profile a keeps its rate:",
      "no",
    );
    refuses = false;
    rate.setSeen(true);
    await pass(0);
    expect(given).toEqual([null, UNSEEN_HZ, null]);
  });

  it("is lowered later, and from no mode again, when that failed", async () => {
    const rate = make();
    rate.setSeen(false);
    await pass(0);
    refuses = true;
    await pass(LOWERED_AFTER_MS);
    refuses = false;
    rate.setSeen(false);
    await pass(LOWERED_AFTER_MS);
    expect(given).toEqual([null, null, UNSEEN_HZ]);
  });

  it("is left alone once it is closed", async () => {
    const rate = make();
    rate.setSeen(false);
    rate.close();
    await pass(LOWERED_AFTER_MS);
    expect(given).toEqual([null]);
  });
});
