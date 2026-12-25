import {
  EventType,
  SCRIPT_ANIMATIONS,
  type AnimatedElement,
  type ScriptAnimation,
  type eventWithTime,
} from "@mirror/protocol";
import type { Replayer } from "@rrweb/replay";

/** Null where the browser does not know something in it. */
function play(target: Element, { frames, timing, time, rate, still }: ScriptAnimation) {
  try {
    const animation = target.animate(frames, {
      ...(timing as KeyframeEffectOptions),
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
  const playing = new WeakMap<Element, (Animation | null)[]>();
  return {
    handler(event: eventWithTime, _isSync: boolean, { replayer }: { replayer: Replayer }) {
      if (event.type !== EventType.Custom || event.data.tag !== SCRIPT_ANIMATIONS) return;
      for (const { id, animations } of event.data.payload as AnimatedElement[]) {
        const target = replayer.getMirror().getNode(id) as Element | null;
        if (target === null) continue;
        const before = playing.get(target) ?? [];
        playing.set(
          target,
          animations.map((animation) => play(target, animation)),
        );
        for (const animation of before) animation?.cancel();
      }
    },
  };
}
