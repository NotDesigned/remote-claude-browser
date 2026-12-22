import {
  WORKING_MARK_ANIMATION,
  type WorkingMarkTrack,
  type WorkingMarkUpdate,
} from "@mirror/protocol";

interface SampledAnimation {
  animation: Animation;
  effect: KeyframeEffect;
  state: AnimationPlayState;
  iterations: number;
}

const MARK = '[data-testid="TurnStatusClayMark"]';
const TICK_MS = 125;
/** While nothing changes, only every fourth tick looks. */
const QUIET_TICKS = 4;

/**
 * Reports the script animations of Claude's status marks. A long conversation has a mark for every
 * turn and thousands of animations of its own (each scrolling code block has some), so the page's
 * animations are walked once for all marks: asking each mark for its own walked them all each time,
 * which took a third of the main thread.
 */
export function startWorkingMarkCapture(
  getId: (node: Node) => number,
  emit: (tag: string, data: WorkingMarkUpdate) => void,
) {
  let previous = new Map<number, SampledAnimation[]>();
  let wait = 1;
  let left = 1;
  function sample() {
    const current = new Map<number, SampledAnimation[]>();
    let changed = false;
    // Listing the animations brings the page's style up to date, so not without a mark.
    const animations = document.querySelector(MARK) === null ? [] : document.getAnimations();
    for (const animation of animations) {
      if (animation instanceof CSSAnimation || animation instanceof CSSTransition) continue;
      const effect = animation.effect;
      if (!(effect instanceof KeyframeEffect) || !(effect.target instanceof HTMLElement)) continue;
      if (effect.target.closest(MARK) === null) continue;
      const id = getId(effect.target);
      if (id < 0 || typeof animation.currentTime !== "number") continue;
      const entries = current.get(id) ?? [];
      entries.push({
        animation,
        effect,
        state: animation.playState,
        iterations: effect.getTiming().iterations ?? 1,
      });
      current.set(id, entries);
    }
    for (const [id, entries] of current) {
      const before = previous.get(id);
      if (
        before?.length === entries.length &&
        entries.every(
          (entry, i) =>
            entry.animation === before[i]?.animation &&
            entry.state === before[i]?.state &&
            entry.iterations === before[i]?.iterations,
        )
      )
        continue;
      changed = true;
      const tracks: WorkingMarkTrack[] = [];
      for (const { animation, effect, state, iterations } of entries) {
        const { duration, easing } = effect.getTiming();
        if (typeof duration !== "number" || duration <= 0) continue;
        const frames = effect
          .getKeyframes()
          .map(({ computedOffset, easing, transform, opacity }) => ({
            offset: computedOffset,
            easing,
            ...(typeof transform === "string" && { transform }),
            ...(typeof opacity === "string" && { opacity }),
          }));
        if (
          !frames.some(({ transform, opacity }) => transform !== undefined || opacity !== undefined)
        )
          continue;
        tracks.push({
          frames,
          duration,
          easing: easing ?? "linear",
          iterations: iterations === Infinity ? null : iterations,
          time: Number(animation.currentTime),
          paused: state !== "running",
        });
      }
      emit(WORKING_MARK_ANIMATION, { id, tracks });
    }
    for (const id of previous.keys()) {
      if (current.has(id)) continue;
      changed = true;
      emit(WORKING_MARK_ANIMATION, { id, tracks: [] });
    }
    previous = current;
    wait = changed ? 1 : Math.min(wait * 2, QUIET_TICKS);
    left = wait;
  }
  window.setInterval(() => {
    if (--left <= 0) sample();
  }, TICK_MS);
  return () => {
    previous.clear();
    queueMicrotask(sample);
  };
}
