import { describe, expect, it } from "vitest";
import { zoomLevelFor } from "./browser/browser-zoom";
import { densityFor, fullColourFor, isBusy } from "./px-density";

describe("the density of a picture", () => {
  it.each([
    // Two would make it as wide as a tablet.
    ["a phone", 390, 755, 3, 1.75, 1.75],
    ["a large phone", 440, 860, 3, 1.5, 1.5],
    ["a small phone", 360, 640, 2, 2, 2],
    ["a laptop", 1440, 815, 2, 2, 1.5],
    // 7.6 million pixels at its own density.
    ["a large desktop with small pixels", 1920, 995, 2, 1.5, 1.5],
    ["an ordinary desktop", 1920, 969, 1, 1, 1],
    ["a desktop at 125 %", 1536, 700, 1.25, 1.25, 1.25],
  ])("%s", (_, w, h, dpr, calm, busy) => {
    const zoom = (isBusy: boolean) => zoomLevelFor(densityFor({ w, h, dpr }, isBusy), w, h);
    expect(zoom(false)).toBe(calm);
    expect(zoom(true)).toBe(busy);
  });

  it("takes a server it knows nothing of for one with time", () => {
    expect([null, 20, 90].map(isBusy)).toEqual([false, false, true]);
  });
});

describe("a colour for each pixel", () => {
  it.each([
    ["an ordinary desktop", 1920, 969, 1, true],
    ["a desktop at 150 %", 1707, 860, 1.5, true],
    ["a large desktop at 150 %", 2560, 1355, 1.5, false],
    ["a laptop with two pixels for one", 1440, 815, 2, false],
    ["a phone", 390, 755, 3, false],
  ])("%s", (_, w, h, dpr, full) => {
    expect(fullColourFor({ w, h, dpr })).toBe(full);
  });
});
