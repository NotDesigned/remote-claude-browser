// @vitest-environment node
import {
  EventType,
  IncrementalSource,
  SCRIPT_ANIMATIONS,
  type ScriptAnimation,
  type eventWithTime,
} from "@mirror/protocol";
import { expect, it } from "vitest";
import { scriptAnimationReplay } from "./script-animations";

class Part {
  isConnected = true;
  readonly running = new Set<{ playState: string }>();
  states = () => [...this.running].map(({ playState }) => playState);
  readonly asked: unknown[][] = [];
  animate(...args: unknown[]) {
    this.asked.push(args);
    const { iterations } = args[1] as { iterations: number };
    const animation = {
      playState: "running",
      effect: { getComputedTiming: () => ({ endTime: iterations * 900 }) },
      cancel: () => void this.running.delete(animation),
      pause: () => void (animation.playState = "paused"),
      play: () => void (animation.playState = "running"),
      finish: () => void (animation.playState = "finished"),
    };
    this.running.add(animation);
    return animation;
  }
}
const pulse: ScriptAnimation = {
  frames: [
    { offset: 0, easing: "linear", composite: "auto", opacity: "0" },
    { offset: 1, easing: "linear", composite: "replace", opacity: "1" },
  ],
  timing: {
    delay: 0,
    direction: "normal",
    duration: 900,
    easing: "linear",
    fill: "auto",
    iterationStart: 0,
    iterations: null,
  },
  composite: "add",
  time: 20,
  rate: 1,
  still: false,
};

function replay(parts: Part[], quiet = () => false) {
  const { handler, quietened } = scriptAnimationReplay(quiet);
  const replayer = { getMirror: () => ({ getNode: (id: number) => parts[id] ?? null }) };
  const send = (event: unknown) =>
    handler(event as eventWithTime, false, { replayer: replayer as never });
  return {
    quietened,
    tell: (id: number, animations: ScriptAnimation[]) =>
      send({
        type: EventType.Custom,
        data: { tag: SCRIPT_ANIMATIONS, payload: [{ id, animations }] },
      }),
    mutate: (removes: object[]) =>
      send({
        type: EventType.IncrementalSnapshot,
        data: { source: IncrementalSource.Mutation, removes },
      }),
  };
}

it("plays what is told of an element in place of what was told before", () => {
  const part = new Part();
  const { tell } = replay([part]);
  tell(0, [pulse, pulse]);
  tell(0, [pulse]);
  expect(part.running.size).toBe(1);
  expect(part.asked.at(-1)).toEqual([
    pulse.frames,
    { ...pulse.timing, composite: "add", iterations: Infinity, fill: "forwards" },
  ]);
  tell(0, []);
  expect(part.running.size).toBe(0);
});

it("ends the animations of an element that is removed, and no other", () => {
  const [gone, stays] = [new Part(), new Part()];
  const { tell, mutate } = replay([gone, stays]);
  tell(0, [pulse]);
  tell(1, [pulse]);
  gone.isConnected = false;
  mutate([]);
  expect(gone.running.size).toBe(1);
  mutate([{}]);
  expect([gone.running.size, stays.running.size]).toEqual([0, 1]);
});

it("moves nothing while a picture lies over the page, and goes on after that", () => {
  const [before, during] = [new Part(), new Part()];
  const fade = { ...pulse, timing: { ...pulse.timing, iterations: 1 } };
  let quiet = false;
  const { tell, quietened } = replay([before, during], () => quiet);
  tell(0, [pulse, fade, { ...pulse, still: true }]);
  quiet = true;
  quietened();
  expect(before.states()).toEqual(["paused", "finished", "paused"]);
  tell(1, [fade, pulse]);
  expect(during.states()).toEqual(["finished", "paused"]);
  // Another tab came between, and the picture with it.
  quietened();
  quiet = false;
  quietened();
  // What the page holds still stays so.
  expect(before.states()).toEqual(["running", "finished", "paused"]);
  expect(during.states()).toEqual(["finished", "running"]);
});
