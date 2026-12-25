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
function play(
  target: Element,
  { frames, timing, composite, time, rate, still }: ScriptAnimation,
) {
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

/** Plays what the page's scripts animate. */
export function scriptAnimationReplay() {
  const playing = new Map<Element, (Animation | null)[]>();
  const end = (target: Element) => {
    for (const animation of playing.get(target) ?? []) animation?.cancel();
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
        end(target);
        if (now.length > 0) playing.set(target, now);
      }
    },
  };
}
