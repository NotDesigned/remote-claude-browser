import { describe, expect, it } from "vitest";
import { createHandScroll } from "./px-hand";

const FRAME_MS = 16;

/** A page of 400 by 700 shown at that size, whose scroll does what it is told. */
function setup({
  follows = true,
  scrollable = true,
  low = -10_000,
  high = 10_000,
  delay = 200,
  /** So far down the page is found not to follow, and the picture stops. */
  refusedAt = Infinity,
} = {}) {
  let clock = 0;
  const frames: (() => void)[] = [];
  const sent: { dx: number; dy: number; event: string }[] = [];
  let shown = 0;
  let told = 0;
  const clamp = (value: number) => Math.min(high, Math.max(low, value));
  let count = 0;
  const hand = createHandScroll<string>({
    scroll: {
      begin: () => follows,
      move(dy) {
        if (shown >= refusedAt) return 0;
        const before = shown;
        shown = clamp(shown + dy);
        return shown - before;
      },
      toTell: (ahead) => clamp(shown + ahead) - told,
      told: (dy) => (told += dy),
      number: () => ++count,
      delay: () => delay,
      scrollable: () => scrollable,
    },
    boxes: () => ({ page: { width: 400, height: 700 }, shown: { width: 400, height: 700 } }),
    toPage: (point) => point,
    tell: (_at, dx, dy, _n, event) => sent.push({ dx, dy, event }),
    now: () => clock,
    nextFrame: (callback) => frames.push(callback),
  });
  const page = () => sent.reduce((sum, { dy }) => sum + dy, 0);
  return {
    hand,
    sent,
    page,
    now: () => clock,
    shown: () => shown,
    frame() {
      clock += FRAME_MS;
      for (const callback of frames.splice(0)) callback();
    },
    rest(this: void) {
      for (let count = 0; frames.length > 0 && count < 1000; count++) {
        clock += FRAME_MS;
        for (const callback of frames.splice(0)) callback();
      }
      expect(frames).toHaveLength(0);
    },
  };
}
type Setup = ReturnType<typeof setup>;

/** Up by so many pixels a frame. */
function flick({ hand, frame }: Setup, speed: number, steps = 10) {
  hand.down({ x: 200, y: 500 }, "down");
  for (let step = 1; step <= steps; step++) {
    frame();
    hand.move({ x: 200, y: 500 - step * speed }, "move");
  }
  return hand.up({ x: 200, y: 500 - steps * speed }, "up");
}

describe("a finger on the picture", () => {
  it("moves the picture with it at once, and tells the page ahead of it", () => {
    const page = setup();
    page.hand.down({ x: 200, y: 500 }, "down");
    for (let step = 1; step <= 10; step++) {
      page.frame();
      page.hand.move({ x: 200, y: 500 - step * 8 }, "move");
    }
    expect(page.shown()).toBe(80);
    // It goes half a pixel a millisecond, and a picture takes 200 of them: that far, but no further
    // ahead than it has come itself.
    expect(page.page()).toBeGreaterThan(150);
    expect(page.page()).toBeLessThanOrEqual(160);
  });

  it("that goes slowly may stop any moment, and the page is not told ahead", () => {
    const page = setup();
    page.hand.down({ x: 200, y: 600 }, "down");
    for (let step = 1; step <= 40; step++) {
      page.frame();
      page.hand.move({ x: 200, y: 600 - step * 5 }, "move");
      expect(page.page()).toBeLessThanOrEqual(page.shown());
    }
    for (let frame = 0; frame < 6; frame++) page.frame();
    page.hand.up({ x: 200, y: 400 }, "up");
    page.rest();
    expect(page.page()).toBeCloseTo(200);
    expect(page.sent.every(({ dy }) => dy >= 0)).toBe(true);
  });

  it("has the page come back to it when it rests, in one step", () => {
    const page = setup();
    page.hand.down({ x: 200, y: 500 }, "down");
    for (let step = 1; step <= 10; step++) {
      page.frame();
      page.hand.move({ x: 200, y: 500 - step * 8 }, "move");
    }
    const count = page.sent.length;
    for (let frame = 0; frame < 6; frame++) page.frame();
    expect(page.page()).toBeCloseTo(80);
    expect(page.sent.slice(count).filter(({ dy }) => dy < 0)).toHaveLength(1);
    expect(page.hand.up({ x: 200, y: 420 }, "up")).toBe(true);
    page.rest();
    expect(page.shown()).toBe(80);
    expect(page.page()).toBeCloseTo(80);
  });

  it("leaves momentum behind, and the page ends where the picture does", () => {
    const page = setup();
    flick(page, 16);
    page.rest();
    // One pixel a millisecond goes on for about half a second's worth of it, as on iOS.
    expect(page.shown()).toBeGreaterThan(160 + 460);
    expect(page.shown()).toBeLessThan(160 + 520);
    expect(page.page()).toBeCloseTo(page.shown());
    // Never the other way on its way there.
    expect(page.sent.every(({ dy }) => dy > 0)).toBe(true);
  });

  it("stops a glide it is put down on, which is no tap", () => {
    const page = setup();
    flick(page, 16);
    for (let frame = 0; frame < 5; frame++) page.frame();
    const at = page.shown();
    expect(page.page()).toBeGreaterThan(at + 50);
    expect(page.hand.down({ x: 200, y: 300 }, "down")).toBe(true);
    expect(page.page()).toBeCloseTo(at);
    expect(page.hand.up({ x: 200, y: 300 }, "up")).toBe(false);
    page.rest();
    expect(page.shown()).toBe(at);
    expect(page.hand.down({ x: 200, y: 300 }, "down")).toBe(false);
  });

  it("stops at the page's end, where the page is told no more than that", () => {
    const page = setup({ high: 200 });
    flick(page, 16);
    page.rest();
    expect(page.shown()).toBe(200);
    expect(page.page()).toBeCloseTo(200);
  });

  it("passes on what it does past the known end: there may be more by now", () => {
    const page = setup({ high: 100 });
    page.hand.down({ x: 200, y: 500 }, "down");
    page.frame();
    page.hand.move({ x: 200, y: 350 }, "move");
    expect(page.shown()).toBe(100);
    expect(page.page()).toBeCloseTo(150);
  });

  it("goes straight up when it is not quite straight, and slantwise when it is not", () => {
    const straight = setup();
    straight.hand.down({ x: 200, y: 500 }, "down");
    straight.hand.move({ x: 210, y: 460 }, "move");
    expect(straight.sent.every(({ dx }) => dx === 0)).toBe(true);
    const slanting = setup();
    slanting.hand.down({ x: 200, y: 500 }, "down");
    slanting.hand.move({ x: 230, y: 460 }, "move");
    expect(slanting.sent[0]!.dx).toBe(-30);
  });

  it("is a tap until it has moved", () => {
    const page = setup();
    page.hand.down({ x: 200, y: 500 }, "down");
    expect(page.hand.move({ x: 204, y: 505 }, "move")).toBe(false);
    expect(page.hand.up({ x: 204, y: 505 }, "up")).toBe(false);
    expect(page.sent).toEqual([]);
  });

  it("does not go on throwing a page that is found not to follow", () => {
    const page = setup({ refusedAt: 250 });
    flick(page, 16);
    page.rest();
    expect(page.page()).toBeLessThan(270);
  });

  it("glides over a page of its own kind too, told as it goes, but not over a map", () => {
    const frame = setup({ follows: false });
    flick(frame, 16);
    frame.rest();
    expect(frame.page()).toBeGreaterThan(600);
    const map = setup({ follows: false, scrollable: false });
    flick(map, 16);
    map.rest();
    expect(map.page()).toBeCloseTo(160);
  });
});

describe("a wheel on the picture", () => {
  const at = { x: 200, y: 300 };

  it("goes to the page as it is, one notch of a mouse at a time", () => {
    const page = setup();
    page.hand.wheel(at, 0, 120, true, "wheel");
    expect(page.shown()).toBe(120);
    expect(page.sent).toEqual([{ dx: 0, dy: 120, event: "wheel" }]);
    page.rest();
    expect(page.sent).toHaveLength(1);
  });

  it("of a trackpad is told ahead, and the page ends where the picture does", () => {
    const page = setup();
    for (let step = 0; step < 20; step++) {
      page.hand.wheel(at, 0, 16, true, "wheel");
      page.frame();
    }
    expect(page.shown()).toBe(320);
    expect(page.page()).toBeGreaterThan(450);
    page.rest();
    expect(page.page()).toBeCloseTo(320);
  });

  it.each([
    ["as it comes", () => true],
    // A page at work hears late of some, and then of several at once.
    ["heard of late", (step: number) => step % 5 !== 1 && step % 5 !== 2],
  ])("of a trackpad that fades out never has the page go back, %s", (_, heard) => {
    for (const fade of [8, 12, 20]) {
      const page = setup({ delay: 440 });
      const late: (() => void)[] = [];
      for (let step = 0; step < 90; step++) {
        const share = step < 9 ? (step + 1) / 10 : Math.exp((9 - step) / fade);
        const dy = Math.round(30 * share);
        const time = page.now();
        if (dy > 0) late.push(() => page.hand.wheel(at, 0, dy, true, "wheel", time));
        if (heard(step)) for (const wheel of late.splice(0)) wheel();
        page.frame();
      }
      page.rest();
      expect(page.sent.filter(({ dy }) => dy < 0)).toEqual([]);
      expect(page.page()).toBeCloseTo(page.shown());
    }
  });

  it("that zooms moves nothing here", () => {
    const page = setup();
    page.hand.wheel(at, 0, 30, false, "ctrl");
    expect(page.shown()).toBe(0);
    expect(page.sent).toEqual([{ dx: 0, dy: 30, event: "ctrl" }]);
  });
});
