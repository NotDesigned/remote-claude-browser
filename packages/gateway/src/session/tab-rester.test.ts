import { describe, expect, it, vi } from "vitest";
import { createTabRester, type RestingSession } from "./tab-rester";

function setup(candidates: Record<string, string[]>, afterMs = 1000) {
  const live = new Set(Object.keys(candidates));
  const state = { stopping: false };
  const isBusy = vi.fn(async (_tab: string) => false);
  const rest = vi.fn(async (_tab: string) => true);
  const keepAwake = vi.fn();
  const onRested = vi.fn();
  const onError = vi.fn();
  const rester = createTabRester({
    afterMs,
    sids: () => Object.keys(candidates),
    session: (sid): RestingSession | undefined =>
      live.has(sid)
        ? { tabs: { restCandidates: () => candidates[sid]!, keepAwake, rest }, isBusy }
        : undefined,
    isStopping: () => state.stopping,
    onRested,
    onError,
  });
  return { rester, live, state, isBusy, rest, keepAwake, onRested, onError };
}

describe("tab rester", () => {
  it("rests idle tabs and starts a busy one's time in the background again", async () => {
    const { rester, isBusy, rest, keepAwake, onRested } = setup({ a: ["1", "2"], b: ["3"] });
    isBusy.mockImplementation(async (tab) => tab === "2");
    await rester.sweep();
    expect(rest.mock.calls).toEqual([["1"], ["3"]]);
    expect(keepAwake.mock.calls).toEqual([["2"]]);
    expect(onRested.mock.calls).toEqual([["a"], ["b"]]);
  });

  it("keeps a tab whose page cannot be asked", async () => {
    const { rester, isBusy, rest, keepAwake, onError } = setup({ a: ["1"] });
    isBusy.mockRejectedValue(new Error("timed out"));
    await rester.sweep();
    expect(rest).not.toHaveBeenCalled();
    expect(keepAwake).toHaveBeenCalledWith("1");
    expect(onError).not.toHaveBeenCalled();
  });

  it("leaves a session alone that ended while its page answered", async () => {
    const { rester, live, isBusy, rest } = setup({ a: ["1", "2"], b: ["3"] });
    isBusy.mockImplementation(async (tab) => {
      if (tab === "1") live.delete("a");
      return false;
    });
    await rester.sweep();
    expect(isBusy.mock.calls).toEqual([["1"], ["3"]]);
    expect(rest.mock.calls).toEqual([["3"]]);
  });

  it("goes on to the next tab when one fails", async () => {
    const { rester, rest, onRested, onError } = setup({ a: ["1", "2"] });
    rest.mockRejectedValueOnce(new Error("gone"));
    await rester.sweep();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onRested).toHaveBeenCalledTimes(1);
  });

  it("runs one sweep at a time, and none when off or stopping", async () => {
    const { rester, state, isBusy } = setup({ a: ["1"] });
    await Promise.all([rester.sweep(), rester.sweep()]);
    expect(isBusy).toHaveBeenCalledTimes(1);
    state.stopping = true;
    await rester.sweep();
    expect(isBusy).toHaveBeenCalledTimes(1);
    const off = setup({ a: ["1"] }, 0);
    await off.rester.sweep();
    expect(off.isBusy).not.toHaveBeenCalled();
  });
});
