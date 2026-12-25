/**
 * Tells of what the page animates with `element.animate`, which changes nothing in the DOM.
 *
 * Only what passes through here is followed. Asking the page for its animations walks all it has and
 * brings its style up to date: beside the thousands of a long conversation, a third of its main
 * thread. So these are not told of: one made with `new Animation()`, and one that a page plays again
 * after it was over or cancelled.
 */
import {
  EventType,
  IncrementalSource,
  type AnimatedElement,
  type ScriptAnimation,
  type eventWithTime,
} from "@mirror/protocol";
import {
  apply,
  native,
  setAdd,
  setDelete,
  setForEach,
  weakMapGet,
  weakMapHas,
  weakMapSet,
} from "./captured";
import { replaceMethod, type NativeMask } from "./native-mask";

/**
 * What puts a thing out of sight or elsewhere. Not what lays the page out anew: the viewer keeps
 * what is read in place from change to change, not from frame to frame.
 */
const FOLLOWED = [
  "opacity",
  "visibility",
  "transform",
  "translate",
  "rotate",
  "scale",
  "filter",
  "clipPath",
] as const;
/**
 * How often to look whether one has ended, was paused or was cancelled. A replay holds the end of
 * each until it hears of it, so that a text does not flash up between its last frame and its removal.
 */
const TICK_MS = 125;
/** After a look, this many times as long without one: with thousands of them it comes less often. */
const REST = 20;

interface Followed {
  /** In the order they were started: a later one wins. */
  playing: Animation[];
  /** What was told last; null when the viewer has none of it. */
  told: string | null;
}

export interface ScriptAnimationOptions {
  mask: NativeMask | undefined;
  /** The recorder's id of a node, or a negative number. */
  idOf(node: Node): number;
  /** The node with this id that the viewer has. */
  nodeOf(id: number): Node | null;
  tell(elements: AnimatedElement[]): void;
}

/** What it returns is called with each event of the recorder. */
export function followScriptAnimations(
  realm: Window & typeof globalThis,
  { mask, idOf, nodeOf, tell }: ScriptAnimationOptions,
): (event: eventWithTime) => void {
  const { queueMicrotask, setInterval, clearInterval, performance } = realm;
  const ofAnimation = realm.Animation.prototype;
  const ofEffect = realm.AnimationEffect.prototype;
  const ofKeyframes = realm.KeyframeEffect.prototype;
  const clock = native<Performance, number>(realm.Performance.prototype, "now");
  const connected = native<Node, boolean>(realm.Node.prototype, "isConnected");
  const effectOf = native<Animation, KeyframeEffect | null>(ofAnimation, "effect");
  const playStateOf = native<Animation, AnimationPlayState>(ofAnimation, "playState");
  const replaceStateOf = native<Animation, AnimationReplaceState>(ofAnimation, "replaceState");
  const timeOf = native<Animation, CSSNumberish | null>(ofAnimation, "currentTime");
  const rateOf = native<Animation, number>(ofAnimation, "playbackRate");
  const timingOf = native<AnimationEffect, EffectTiming>(ofEffect, "getTiming");
  const computedOf = native<AnimationEffect, ComputedEffectTiming>(ofEffect, "getComputedTiming");
  const compositeOf = native<KeyframeEffect, CompositeOperation>(ofKeyframes, "composite");
  const keyframesOf = native<KeyframeEffect, ComputedKeyframe[]>(ofKeyframes, "getKeyframes");
  const pseudoOf = native<KeyframeEffect, string | null>(ofKeyframes, "pseudoElement");

  const followed = new WeakMap<Node, Followed>();
  /** Those of them that are in the page, with something in effect. */
  const active = new Set<Element>();
  /** Those to look at when this task ends: by then the recorder has told what else it did. */
  let fresh: Element[] = [];
  let timer: number | null = null;
  let restUntil = 0;
  let changes: AnimatedElement[] = [];

  /** Null for one without what is followed. */
  const framesOf = (effect: KeyframeEffect): ScriptAnimation["frames"] | null => {
    const frames: ScriptAnimation["frames"] = [];
    let any = false;
    const keyframes = keyframesOf(effect);
    for (let at = 0; at < keyframes.length; at++) {
      const keyframe = keyframes[at]!;
      const frame: ScriptAnimation["frames"][number] = {
        offset: keyframe.computedOffset,
        easing: keyframe.easing,
        composite: keyframe.composite,
      };
      for (let property = 0; property < FOLLOWED.length; property++) {
        const value = keyframe[FOLLOWED[property]!];
        if (typeof value !== "string") continue;
        frame[FOLLOWED[property]!] = value;
        any = true;
      }
      frames[at] = frame;
    }
    return any ? frames : null;
  };

  /** What of it matters to a replay that plays it too; null once it has no effect. */
  const stateOf = (animation: Animation): string | null => {
    const effect = effectOf(animation);
    const state = playStateOf(animation);
    if (effect === null || state === "idle" || replaceStateOf(animation) === "removed") return null;
    if (state === "finished" && computedOf(effect).progress === null) return null;
    const time = state === "running" ? "" : String(timeOf(animation));
    return `${state} ${time} ${rateOf(animation)} ${timingOf(effect).iterations};`;
  };

  const describe = (animation: Animation): ScriptAnimation => {
    const effect = effectOf(animation)!;
    return {
      // As they are now: a page may give the same animation others before it plays it again.
      frames: framesOf(effect) ?? [],
      timing: timingOf(effect) as ScriptAnimation["timing"],
      composite: compositeOf(effect),
      time: timeOf(animation) as number,
      rate: rateOf(animation),
      still: playStateOf(animation) !== "running",
    };
  };

  const look = (element: Element) => {
    const of = weakMapGet(followed, element)!;
    const playing: Animation[] = [];
    let state = "";
    for (let at = 0; at < of.playing.length; at++) {
      const now = stateOf(of.playing[at]!);
      if (now === null) continue;
      state += now;
      playing[playing.length] = of.playing[at]!;
    }
    of.playing = playing;
    if (playing.length === 0 || !connected(element)) setDelete(active, element);
    const id = idOf(element);
    // The viewer may not have it yet, or no longer: it is told of all when the recorder adds it.
    if (state === of.told || nodeOf(id) !== element) return;
    of.told = state;
    const animations: ScriptAnimation[] = [];
    for (let at = 0; at < playing.length; at++) animations[at] = describe(playing[at]!);
    changes[changes.length] = { id, animations };
  };
  const send = () => {
    if (changes.length === 0) return;
    const elements = changes;
    changes = [];
    tell(elements);
  };

  const onTick = () => {
    const start = clock(performance);
    if (start < restUntil) return;
    let any = false;
    setForEach(active, (element) => {
      any = true;
      look(element);
    });
    send();
    restUntil = start + REST * (clock(performance) - start);
    if (any || timer === null) return;
    apply(clearInterval, realm, [timer]);
    timer = null;
  };
  const onTaskEnd = () => {
    const elements = fresh;
    fresh = [];
    for (let at = 0; at < elements.length; at++) look(elements[at]!);
    send();
    // Not in the page's own call: there it could miss the number that the timer takes.
    timer ??= apply(setInterval, realm, [onTick, TICK_MS]) as unknown as number;
  };
  const renew = (element: Element) => {
    const of = weakMapGet(followed, element)!;
    if (of.playing.length === 0) return;
    of.told = null;
    setAdd(active, element);
    if (fresh.length === 0) apply(queueMicrotask, realm, [onTaskEnd]);
    fresh[fresh.length] = element;
  };

  const { prototype } = realm.Element;
  const nativeAnimate = prototype.animate;
  prototype.animate = replaceMethod(
    "animate",
    function (this: Element, ...args: Parameters<Element["animate"]>): Animation {
      const animation = apply(nativeAnimate, this, args) as Animation;
      const effect = effectOf(animation)!;
      // One that goes with a scroller has its time in percent; and no node is a pseudo-element.
      if (typeof timeOf(animation) !== "number" || pseudoOf(effect) !== null) return animation;
      if (framesOf(effect) === null) return animation;
      const of = weakMapGet(followed, this) ?? { playing: [], told: null };
      of.playing[of.playing.length] = animation;
      weakMapSet(followed, this, of);
      renew(this);
      return animation;
    },
    nativeAnimate,
    mask,
  );

  return ({ type, data }) => {
    if (type === EventType.FullSnapshot) setForEach(active, renew);
    if (type !== EventType.IncrementalSnapshot || data.source !== IncrementalSource.Mutation)
      return;
    // Also one that was only moved is built anew in a replay.
    for (let at = 0; at < data.adds.length; at++) {
      const node = nodeOf(data.adds[at]!.node.id);
      if (weakMapHas(followed, node)) renew(node as Element);
    }
  };
}
