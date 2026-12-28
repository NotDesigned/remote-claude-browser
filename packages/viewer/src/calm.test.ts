import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createCalm, REST_MS } from "./calm";

const FRAME_MS = 16;

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function setup() {
  const page = new EventTarget();
  const view = Object.assign(page, {
    ...{ performance, setTimeout, clearTimeout },
    requestAnimationFrame: (frame: () => void) => setTimeout(frame, FRAME_MS),
  }) as unknown as Window;
  const hand = { on: false };
  const stirred = vi.fn();
  const calm = createCalm(view, () => hand.on, stirred);
  const done: string[] = [];
  return {
    ...{ page, hand, calm, done, stirred },
    add: (...names: string[]) => names.forEach((name) => calm(() => void done.push(name))),
  };
}

it("does one thing after each frame, in their order", () => {
  const { add, done } = setup();
  add("a", "b");
  expect(done).toEqual([]);
  vi.advanceTimersByTime(FRAME_MS + 1);
  expect(done).toEqual(["a"]);
  vi.advanceTimersByTime(FRAME_MS + 1);
  expect(done).toEqual(["a", "b"]);
});

it("does nothing while a hand is on the picture, nor right after it or a press", () => {
  const { hand, page, add, done } = setup();
  /** How long until so many are done. */
  const until = (count: number) => {
    let ms = 0;
    for (; done.length < count && ms < 1_000; ms++) vi.advanceTimersByTime(1);
    return ms;
  };
  hand.on = true;
  add("a", "b");
  expect(until(1)).toBe(1_000);
  hand.on = false;
  const after = until(1);
  expect(after).toBeGreaterThan(REST_MS - 2 * FRAME_MS);
  expect(after).toBeLessThan(REST_MS + 2 * FRAME_MS);
  page.dispatchEvent(new Event("pointerdown"));
  expect(until(2)).toBeGreaterThan(REST_MS - 2 * FRAME_MS);
  expect(done).toEqual(["a", "b"]);
});

it("does nothing more once it is over", () => {
  const { calm, add, done } = setup();
  add("a");
  calm.dispose();
  vi.advanceTimersByTime(1_000);
  expect(done).toEqual([]);
});

it("says that somebody does something after a rest: a key before it is heard, a hand once it is answered", () => {
  const { page, hand, calm, stirred } = setup();
  const isTold = (type: string) => {
    stirred.mockClear();
    page.dispatchEvent(new Event(type));
    const atOnce = stirred.mock.calls.length;
    vi.advanceTimersByTime(2 * FRAME_MS);
    return [atOnce, stirred.mock.calls.length];
  };
  vi.advanceTimersByTime(REST_MS);
  expect(calm.still()).toBe(true);
  expect(isTold("keydown")).toEqual([1, 1]);
  expect(calm.still()).toBe(false);
  // Once only, until they rest again.
  expect(isTold("pointerdown")).toEqual([0, 0]);
  vi.advanceTimersByTime(REST_MS);
  expect(isTold("wheel")).toEqual([0, 1]);
  vi.advanceTimersByTime(REST_MS);
  hand.on = true;
  expect(calm.still()).toBe(false);
});

it("knows how long somebody has been still", () => {
  const { page, calm } = setup();
  vi.advanceTimersByTime(5_000);
  page.dispatchEvent(new Event("pointerdown"));
  vi.advanceTimersByTime(REST_MS);
  expect([calm.still(), calm.still(2_000)]).toEqual([true, false]);
  vi.advanceTimersByTime(2_000);
  expect(calm.still(2_000)).toBe(true);
});
