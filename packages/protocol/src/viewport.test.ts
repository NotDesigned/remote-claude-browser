import { expect, it } from "vitest";
import { isViewport, viewportWithin } from "./viewport";

it("scales room larger than the screen down to it, and keeps any other", () => {
  const screen = { width: 1920, height: 1080 };
  const room = { w: 1280, h: 720, dpr: 2 };
  expect(viewportWithin(room, screen)).toEqual(room);
  expect(viewportWithin({ w: 3840, h: 1080, dpr: 1 }, screen)).toEqual({ w: 1920, h: 540, dpr: 1 });
  expect(viewportWithin({ w: 3840, h: 1080, dpr: 1 }, undefined).w).toBe(3840);
  expect(viewportWithin({ w: 0, h: 5, dpr: 1 }, screen)).toEqual({ w: 0, h: 5, dpr: 1 });
});

it("knows a size a page can be laid out at", () => {
  expect(isViewport({ w: 390, h: 760, dpr: 3 })).toBe(true);
  for (const wrong of [
    undefined,
    null,
    "390x760",
    {},
    { w: 0, h: 760, dpr: 3 },
    { w: 390.5, h: 760, dpr: 3 },
    { w: 390, h: 20_000, dpr: 3 },
    { w: 390, h: 760, dpr: Infinity },
  ])
    expect(isViewport(wrong)).toBe(false);
});
