/**
 * What scripts animate (`element.animate`). The DOM does not say so: without this, a text that the
 * page fades out before it removes it stands in a replay, as readable as the one in its place.
 */
export const SCRIPT_ANIMATIONS = "mirror:script-animations";

export interface ScriptAnimation {
  /** Each with its `offset`, its `easing`, its `composite` and what it says of the element's style. */
  frames: Record<string, string | number>[];
  timing: {
    delay: number;
    direction: string;
    duration: number;
    easing: string;
    fill: string;
    iterationStart: number;
    /** Infinity is null on the wire. */
    iterations: number | null;
  };
  /** Whether it takes the place of the element's own style or is added to it. */
  composite: "replace" | "add" | "accumulate";
  /** Where it was when this was told, in milliseconds. */
  time: number;
  rate: number;
  /** It stays there: paused, or at its end. */
  still: boolean;
}

/** All that is in effect on an element, in place of what was told of it before. */
export interface AnimatedElement {
  id: number;
  animations: ScriptAnimation[];
}
