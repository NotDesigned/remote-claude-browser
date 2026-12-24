import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDisplayRate, neededHz, PAGE_HZ, PICTURE_HZ, UNSEEN_HZ } from "./display-rate";

const SETTLE_MS = 1_000;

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
        settleMs: SETTLE_MS,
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

  it("is lowered once the lower rate has stayed for a while", async () => {
    make().set(PAGE_HZ);
    await pass(SETTLE_MS - 1);
    expect(given).toEqual([null]);
    await pass(1);
    expect(given).toEqual([null, PAGE_HZ]);
    expect(console.log).toHaveBeenCalledExactlyOnceWith(
      "display: profile a is drawn 30 times a second",
    );
  });

  it("is raised at once, and never goes from one mode straight to another", async () => {
    const rate = make();
    rate.set(UNSEEN_HZ);
    await pass(SETTLE_MS);
    rate.set(PAGE_HZ);
    await pass(0);
    expect(given).toEqual([null, UNSEEN_HZ, null]);
    await pass(SETTLE_MS);
    rate.set(PICTURE_HZ);
    await pass(SETTLE_MS);
    expect(given).toEqual([null, UNSEEN_HZ, null, PAGE_HZ, null, null]);
  });

  it("never gets a rate that was asked for in passing", async () => {
    const rate = make();
    rate.set(UNSEEN_HZ);
    await pass(SETTLE_MS / 2);
    rate.set(PAGE_HZ);
    await pass(SETTLE_MS / 2);
    // Told the same again, as every few seconds: the wait goes on.
    rate.set(PAGE_HZ);
    await pass(SETTLE_MS / 2);
    expect(given.filter((hz) => hz !== null)).toEqual([PAGE_HZ]);
  });

  it("goes on after a change that failed, and says so", async () => {
    const rate = make();
    refuses = true;
    rate.set(UNSEEN_HZ);
    await pass(SETTLE_MS);
    expect(console.error).toHaveBeenCalledWith("display: profile a keeps its rate:", "no");
    refuses = false;
    rate.set(PAGE_HZ);
    await pass(SETTLE_MS);
    expect(given).toEqual([null, PAGE_HZ]);
  });

  it("is left alone once it is closed", async () => {
    const rate = make();
    rate.set(UNSEEN_HZ);
    await pass(0);
    rate.close();
    await pass(SETTLE_MS);
    expect(given).toEqual([null]);
  });
});

describe("what a display needs", () => {
  const page = { seen: true, picture: false };
  const picture = { seen: true, picture: true };
  /** A picture that nobody sees keeps its place for a while. */
  const away = { seen: false, picture: true };

  it("goes by the session that is looked at most closely", () => {
    expect(neededHz([away, page, picture])).toBe(PICTURE_HZ);
    expect(neededHz([away, page])).toBe(PAGE_HZ);
    expect(neededHz([away])).toBe(UNSEEN_HZ);
    expect(neededHz([])).toBe(UNSEEN_HZ);
  });
});
