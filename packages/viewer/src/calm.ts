/**
 * What is done for the page behind its picture, once nobody waits for this browser: not while a hand
 * is on the picture or what it scrolled still glides, nor right after a press or a key anywhere, where
 * a phone has no time to spare. One thing after each frame, so that a hand that comes back is answered
 * at once.
 */
import { afterFrame } from "./mirror-parts";

/** Somebody who has been still for less may be on the way to the next stroke. */
export const REST_MS = 250;
/** What somebody does with a hand, and on a keyboard: that of a phone names no keys. */
const HAND = ["pointerdown", "pointerup", "touchstart", "wheel"];
export const STIRS = [...HAND, "keydown", "beforeinput", "compositionstart"];

export interface Calm {
  (work: () => void): void;
  /** Whether somebody has been still for a moment, or for so long. */
  still(ms?: number): boolean;
  /** Somebody does something, where the window does not hear of it. */
  stir(event: Pick<Event, "type">): void;
  dispose(): void;
}

/**
 * `stirred`: somebody does something after having been still. For a hand that is told once it has been
 * answered: a picture that is taken along waits for nothing.
 */
export function createCalm(view: Window, busy: () => boolean, stirred = () => {}): Calm {
  let waiting: (() => void)[] = [];
  let asked = false;
  /** When somebody did something last, or waited for something. */
  let last = -Infinity;
  const noted = () => (last = view.performance.now());
  const still = (ms = REST_MS) => !busy() && view.performance.now() - last >= ms;
  const stir = ({ type }: Pick<Event, "type">) => {
    const was = still();
    noted();
    if (!was) return;
    if (HAND.includes(type)) afterFrame(view, stirred);
    else stirred();
  };
  const ask = () => {
    if (asked || waiting.length === 0) return;
    asked = true;
    afterFrame(view, () => {
      asked = false;
      if (busy()) noted();
      if (view.performance.now() - last >= REST_MS) waiting.shift()?.();
      ask();
    });
  };
  const over = new AbortController();
  for (const type of STIRS)
    view.addEventListener(type, stir, { capture: true, passive: true, signal: over.signal });
  const calm = (work: () => void) => {
    waiting.push(work);
    ask();
  };
  const dispose = () => {
    waiting = [];
    over.abort();
  };
  return Object.assign(calm, { still, stir, dispose });
}
