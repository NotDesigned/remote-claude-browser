import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWheelReports } from "./px-wheels";

describe("wheel reports", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  const setup = (behind = () => false) => {
    const sent: [number, boolean][] = [];
    const reports = createWheelReports((viewer, message) => {
      expect([viewer, message.tab]).toEqual(["viewer", "tab"]);
      sent.push([message.n, message.shown === true]);
    }, behind);
    return { sent, reports, take: (n: number) => reports.taken("viewer", "tab", n) };
  };

  it("say at once what was taken, and later that the pictures show it", () => {
    const { sent, take } = setup();
    take(3);
    expect(sent).toEqual([[3, false]]);
    vi.advanceTimersByTime(1_000);
    expect(sent).toEqual([
      [3, false],
      [3, true],
    ]);
  });

  it("go on while the hand does, and end with the last", () => {
    const { sent, take } = setup();
    for (let n = 1; n <= 40; n++) {
      take(n);
      vi.advanceTimersByTime(20);
    }
    vi.advanceTimersByTime(2_000);
    const shown = sent.filter(([, isShown]) => isShown).map(([n]) => n);
    expect(shown.length).toBeGreaterThan(2);
    expect(shown.length).toBeLessThan(6);
    expect(shown.at(-1)).toBe(40);
    // A wheel is not called shown before its pictures can have left.
    expect(shown[0]).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("do not say so while no pictures are taken", () => {
    let behind = true;
    const { sent, take } = setup(() => behind);
    take(1);
    vi.advanceTimersByTime(1_000);
    expect(sent).toEqual([[1, false]]);
    behind = false;
    vi.advanceTimersByTime(1_000);
    expect(sent).toEqual([
      [1, false],
      [1, true],
    ]);
  });
});
