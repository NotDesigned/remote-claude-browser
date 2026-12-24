import { describe, expect, it } from "vitest";
import { leanDensity, startsLean } from "./px-density";

describe("the density a picture begins with", () => {
  it.each([
    ["a phone", 390, 755, 3, false, 2],
    ["a laptop", 1440, 815, 2, false, 1.5],
    // 7.6 million pixels at its own density.
    ["a large desktop with small pixels", 1920, 995, 2, true, 1.5],
    ["an ordinary desktop", 1920, 969, 1, false, 1],
    ["a desktop at 125 %", 1536, 700, 1.25, false, 1.25],
  ])("%s", (_, w, h, dpr, tooLarge, lean) => {
    expect(startsLean({ w, h, dpr }, 20)).toBe(tooLarge);
    expect(startsLean({ w, h, dpr }, 80)).toBe(true);
    expect(leanDensity(dpr)).toBe(lean);
  });

  it("takes a server it knows nothing of for one with time", () => {
    expect(startsLean({ w: 390, h: 755, dpr: 3 }, null)).toBe(false);
    expect(startsLean(null, null)).toBe(false);
  });
});
