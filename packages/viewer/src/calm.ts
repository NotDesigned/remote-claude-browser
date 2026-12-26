/**
 * What is done for the page behind its picture, once nobody waits for this browser: not while a hand
 * is on the picture or what it scrolled still glides, nor right after a press or a key anywhere, where
 * a phone has no time to spare. One thing after each frame, so that a hand that comes back is answered
 * at once.
 */
import { afterFrame } from "./mirror-parts";

/** Somebody who has been still for less may be on the way to the next stroke. */
export const REST_MS = 250;

export interface Calm {
  (work: () => void): void;
  dispose(): void;
}

export function createCalm(view: Window, busy: () => boolean): Calm {
  let waiting: (() => void)[] = [];
  let asked = false;
  /** When somebody did something last, or waited for something. */
  let last = -Infinity;
  const noted = () => (last = view.performance.now());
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
  for (const type of ["pointerdown", "pointerup", "wheel", "keydown"])
    view.addEventListener(type, noted, { capture: true, passive: true, signal: over.signal });
  const calm = (work: () => void) => {
    waiting.push(work);
    ask();
  };
  const dispose = () => {
    waiting = [];
    over.abort();
  };
  return Object.assign(calm, { dispose });
}
