// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  barsReducer,
  initialBars,
  isBarsKey,
  restingPlace,
  type BarsAction,
  type BarsState,
} from "./use-bars";

const stored = (value: string | null) =>
  initialBars({ getItem: () => value, setItem: () => {}, removeItem: () => {} });
const home: BarsState = { away: false, side: "right", down: 0.75, fresh: false, open: false };
const run = (from: BarsState, ...actions: BarsAction[]) => actions.reduce(barsReducer, from);

describe("the bars", () => {
  it("are as this device left them, and in their place where nothing whole is remembered", () => {
    expect(stored('{"away":true,"side":"left","down":0.2}')).toEqual({
      ...home,
      away: true,
      side: "left",
      down: 0.2,
    });
    for (const value of [null, "", "away", "null", '{"away":true}', '{"away":1,"side":"left"}'])
      expect(stored(value)).toEqual(home);
    // From a page that let the ball rest somewhere else.
    expect(stored('{"away":true,"side":"left","down":1.4}')).toEqual(home);
    expect(stored('{"away":true,"side":"top","down":0}')).toEqual(home);
  });

  it("open only while they are away, and are closed after going or coming", () => {
    const opened = { type: "open", open: true } as const;
    expect(run(home, opened).open).toBe(false);
    const away = run(home, { type: "put-away", away: true });
    expect(away).toEqual({ ...home, away: true, fresh: true });
    expect(run(away, opened).open).toBe(true);
    expect(run(away, opened, { type: "open", open: false }).open).toBe(false);
    expect(run(away, opened, { type: "put-away", away: false })).toEqual(home);
    expect(run(away, opened, { type: "put-away", away: true }).open).toBe(false);
  });

  it("keep the ball where it was moved, over putting them away again", () => {
    const place = { side: "left", down: 0.1 } as const;
    const moved = run({ ...home, away: true }, { type: "move", place });
    expect(moved).toMatchObject({ away: true, ...place });
    expect(
      run(moved, { type: "put-away", away: false }, { type: "put-away", away: true }),
    ).toMatchObject(place);
  });
});

describe("where the ball rests", () => {
  // The stretch between what a site has at the top and at the bottom of a phone.
  const rail = { left: 0, top: 56, width: 390, height: 676 };
  const at = (left: number, top: number, within = rail) =>
    restingPlace({ left, top, width: 44, height: 44 }, within);

  it("is the nearer side, as far down as it was let go", () => {
    expect(at(150, 56)).toEqual({ side: "left", down: 0 });
    expect(at(174, 372)).toEqual({ side: "right", down: 0.5 });
    expect(at(330, 688)).toEqual({ side: "right", down: 1 });
  });

  it("keeps off the ends of the window, wherever it was dropped", () => {
    expect(at(330, 2)).toEqual({ side: "right", down: 0 });
    // On the send button of a chat, or below the window.
    expect(at(330, 780)).toEqual({ side: "right", down: 1 });
    expect(at(-30, 1200)).toEqual({ side: "left", down: 1 });
  });

  it("is somewhere even where there is no room, as over a keyboard in landscape", () => {
    expect(at(700, 60, { left: 0, top: 56, width: 844, height: 44 })).toEqual({
      side: "right",
      down: 1,
    });
    expect(at(700, 40, { left: 0, top: 56, width: 844, height: 44 })).toEqual({
      side: "right",
      down: 0,
    });
  });
});

describe("the key of the bars", () => {
  const key = (change = {}) =>
    isBarsKey({
      code: "Backslash",
      ctrlKey: true,
      shiftKey: true,
      altKey: false,
      metaKey: false,
      ...change,
    });

  it("is Ctrl+Shift+\\ and nothing that a site or a password manager takes", () => {
    expect(key()).toBe(true);
    for (const other of [
      { shiftKey: false },
      { ctrlKey: false },
      { ctrlKey: false, metaKey: true },
      { altKey: true },
      { code: "KeyL" },
    ])
      expect(key(other)).toBe(false);
  });
});
