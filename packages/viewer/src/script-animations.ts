import {
  EventType,
  IncrementalSource,
  SCRIPT_ANIMATIONS,
  type AnimatedElement,
  type ScriptAnimation,
  type eventWithTime,
} from "@mirror/protocol";
import type { Replayer } from "@rrweb/replay";

/** Null where the browser does not know something in it. */
function play(target: Element, { frames, timing, composite, time, rate, still }: ScriptAnimation) {
  try {
    const animation = target.animate(frames, {
      ...(timing as KeyframeEffectOptions),
      composite,
      iterations: timing.iterations ?? Infinity,
      // Until the page says that it is over (agent/src/script-animations.ts).
      fill: /both|backwards/.test(timing.fill) ? "both" : "forwards",
    });
    animation.playbackRate = rate;
    if (still) animation.pause();
    animation.currentTime = time;
    return animation;
  } catch {
    return null;
  }
}

/** Plays what the page's scripts animate, except while that is `quiet`: a picture lies over it. */
export function scriptAnimationReplay(quiet: () => boolean) {
  const playing = new Map<Element, (Animation | null)[]>();
  /** What goes on once the copy is seen again. */
  const resting = new Set<Animation>();
  const quieten = (animation: Animation | null) => {
    if (animation?.playState !== "running" || animation.playbackRate === 0) return;
    // As good as over, if it ever is.
    if (animation.effect?.getComputedTiming().endTime !== Infinity) return animation.finish();
    animation.pause();
    resting.add(animation);
  };
  const end = (target: Element) => {
    for (const animation of playing.get(target) ?? []) {
      animation?.cancel();
      if (animation) resting.delete(animation);
    }
    playing.delete(target);
  };
  /** Nothing more is told of these, and an endless one would go on costing time out of the page. */
  const endRemoved = () => {
    for (const target of playing.keys()) if (!target.isConnected) end(target);
  };
  return {
    handler(event: eventWithTime, _isSync: boolean, { replayer }: { replayer: Replayer }) {
      if (event.type === EventType.FullSnapshot) endRemoved();
      if (event.type === EventType.IncrementalSnapshot)
        if (event.data.source === IncrementalSource.Mutation && event.data.removes.length > 0)
          endRemoved();
      if (event.type !== EventType.Custom || event.data.tag !== SCRIPT_ANIMATIONS) return;
      for (const { id, animations } of event.data.payload as AnimatedElement[]) {
        const target = replayer.getMirror().getNode(id) as Element | null;
        if (target === null) continue;
        // The new ones first: between the two the element would show its own style.
        const now = animations.map((animation) => play(target, animation));
        if (quiet()) now.forEach(quieten);
        end(target);
        if (now.length > 0) playing.set(target, now);
      }
    },
    /** `quiet` says something else than before. */
    quietened() {
      if (quiet()) for (const all of playing.values()) all.forEach(quieten);
      else {
        for (const animation of resting) animation.play();
        resting.clear();
      }
    },
  };
}
