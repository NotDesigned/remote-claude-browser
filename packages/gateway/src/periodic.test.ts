import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { every } from "./periodic";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("periodic task", () => {
  it("waits for a slow run instead of starting another", async () => {
    let finish!: () => void;
    const task = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    const periodic = every(1000, task, () => {});
    await vi.advanceTimersByTimeAsync(3500);
    expect(task).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(1000);
    expect(task).toHaveBeenCalledTimes(2);
    finish();
    await periodic.stop();
  });

  it("reports a failure, thrown or rejected, and goes on", async () => {
    const onError = vi.fn();
    const task = vi
      .fn<() => unknown>()
      .mockImplementationOnce(() => {
        throw new Error("thrown");
      })
      .mockRejectedValueOnce(new Error("rejected"));
    const periodic = every(1000, task, onError);
    await vi.advanceTimersByTimeAsync(3000);
    expect(task).toHaveBeenCalledTimes(3);
    expect(onError.mock.calls).toEqual([[new Error("thrown")], [new Error("rejected")]]);
    await periodic.stop();
  });

  it("starts nothing once stopped, and says when the last run is over", async () => {
    let finish!: () => void;
    const task = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    const periodic = every(1000, task, () => {});
    await vi.advanceTimersByTimeAsync(1000);
    let stopped = false;
    const stopping = periodic.stop().then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(5000);
    expect(stopped).toBe(false);
    finish();
    await stopping;
    expect(task).toHaveBeenCalledTimes(1);
  });
});
