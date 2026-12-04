/**
 * Single-writer input: turns an edit of the local proxy (proxy-input.ts) into the presses and text
 * the remote page gets as trusted input. Pure: no DOM.
 *
 * `prev` is what the page holds around its caret as far as the viewer knows (the proxy's model),
 * `next` what the proxy holds now. Their common prefix and suffix leave a deleted range [a, b) of
 * `prev` and an inserted string. The page is told the way a keyboard would tell it: Backspaces up
 * to the caret, Deletes after it, the new text, then arrows to where the proxy's caret ended up.
 * The range is widened to take in the caret, so an edit away from it (autocorrect of the word
 * before, an IME re-composing the previous word) is deleted and typed again from the caret.
 */

export interface ProxyState {
  value: string;
  selStart: number;
  selEnd: number;
}

export type EditKey = "Backspace" | "Delete" | "ArrowLeft" | "ArrowRight";

export type PlanOp =
  /** One press of a key that types nothing. */
  | { t: "press"; key: EditKey }
  /** One grapheme typed by the key just pressed: goes to the page as that key, with its text. */
  | { t: "char"; text: string }
  /** Any other text (an IME's commit, a soft keyboard's word, a paste): Input.insertText. */
  | { t: "insert"; text: string }
  /** Ctrl/Cmd+A: the whole field selected (the gateway sends the page's own shortcut). */
  | { t: "selectAll" }
  /**
   * Where a caret key, a press or a drag puts the selection, as this viewer predicts it (offsets
   * into the text it applies to): drawn until the page's acknowledgement says where it is. Never
   * sent: its message is the key or pointer input itself.
   */
  | { t: "select"; anchor: number; head: number };

/** More presses than this for one edit and the edit is not replayed (the caller falls back). */
export const MAX_PLAN_PRESSES = 48;

export interface Segmenter {
  segment(text: string): Iterable<{ segment: string; index: number; isWordLike?: boolean }>;
}
const segmenters = new Map<"grapheme" | "word", Segmenter | null>();

/**
 * The Intl.Segmenter for `granularity`, made once; null in a browser without one, where each
 * caller falls back on its own rule.
 */
export function segmenter(granularity: "grapheme" | "word"): Segmenter | null {
  let found = segmenters.get(granularity);
  if (found === undefined) {
    const Intl_ = (globalThis as { Intl?: { Segmenter?: new (...args: unknown[]) => Segmenter } })
      .Intl;
    found = Intl_?.Segmenter === undefined ? null : new Intl_.Segmenter(undefined, { granularity });
    segmenters.set(granularity, found);
  }
  return found;
}

/** Grapheme clusters in `text`, by Intl.Segmenter where there is one, else code points. */
export function graphemeCount(text: string): number {
  if (text === "") return 0;
  const graphemes = segmenter("grapheme");
  if (graphemes === null) return [...text].length;
  let count = 0;
  for (const _ of graphemes.segment(text)) count++;
  return count;
}

/** The arrow, and how many presses of it (one per grapheme), that move a caret from `from` to `to`. */
export function arrowWalk(
  text: string,
  from: number,
  to: number,
): { key: "ArrowLeft" | "ArrowRight"; count: number } {
  return {
    key: to < from ? "ArrowLeft" : "ArrowRight",
    count: graphemeCount(text.slice(Math.min(from, to), Math.max(from, to))),
  };
}

const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;
/** A low (trailing) surrogate: a code unit that never starts a character. */
export const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** The common prefix and suffix of a and b, never splitting a surrogate pair. */
export function commonEnds(a: string, b: string): { prefix: number; suffix: number } {
  const max = Math.min(a.length, b.length);
  let prefix = 0;
  while (prefix < max && a.charCodeAt(prefix) === b.charCodeAt(prefix)) prefix++;
  // The prefix is the same in both: ending on a high half splits a pair.
  if (prefix > 0 && isHigh(a.charCodeAt(prefix - 1))) prefix--;
  let suffix = 0;
  while (
    suffix < max - prefix &&
    a.charCodeAt(a.length - 1 - suffix) === b.charCodeAt(b.length - 1 - suffix)
  )
    suffix++;
  // Starting on a low half splits a pair whose high halves differ (or lie in the prefix).
  if (suffix > 0 && isLow(a.charCodeAt(a.length - suffix))) suffix--;
  return { prefix, suffix };
}

/**
 * The ops that make the page's text go from `prev` to `next`, or "fallback" when the edit cannot
 * be told as a keyboard would (too far from the caret, or a selection the page may not have).
 * `lastKey` is the printable key pressed just before this edit, if any.
 */
export function planEdit(
  prev: ProxyState,
  next: ProxyState,
  lastKey?: string,
): PlanOp[] | "fallback" {
  if (prev.value === next.value) return [];
  const { prefix, suffix } = commonEnds(prev.value, next.value);
  let a = prefix;
  let b = prev.value.length - suffix;
  let inserted = next.value.slice(prefix, next.value.length - suffix);
  const ops: PlanOp[] = [];
  let presses = 0;
  const press = (key: EditKey, count: number) => {
    for (let index = 0; index < count; index++) ops.push({ t: "press", key });
    presses += count;
  };

  if (prev.selStart !== prev.selEnd) {
    // The page has this selection too (the proxy was seeded with it): what replaces it exactly
    // is typed over it; anything else cannot be told.
    const [start, end] = [
      Math.min(prev.selStart, prev.selEnd),
      Math.max(prev.selStart, prev.selEnd),
    ];
    if (a < start || b > end) return "fallback";
    inserted = prev.value.slice(start, a) + inserted + prev.value.slice(b, end);
    a = start;
    b = end;
    // Typing over a selection replaces it; deleting it is one press.
    if (inserted === "") press("Backspace", 1);
    else ops.push(textOp(inserted, lastKey));
    return finish(ops, presses, a + inserted.length, next);
  }

  const caret = Math.max(0, Math.min(prev.selStart, prev.value.length));
  const from = Math.min(a, caret);
  const to = Math.max(b, caret);
  inserted = prev.value.slice(from, a) + inserted + prev.value.slice(b, to);
  press("Backspace", graphemeCount(prev.value.slice(from, caret)));
  press("Delete", graphemeCount(prev.value.slice(caret, to)));
  if (inserted !== "") ops.push(textOp(inserted, lastKey));
  return finish(ops, presses, from + inserted.length, next);
}

/** The arrows that take the page's caret from `at` to where the proxy's caret is. */
function finish(
  ops: PlanOp[],
  presses: number,
  at: number,
  next: ProxyState,
): PlanOp[] | "fallback" {
  const target = Math.max(0, Math.min(next.selEnd, next.value.length));
  const { key, count } = arrowWalk(next.value, at, target);
  for (let index = 0; index < count; index++) ops.push({ t: "press", key });
  presses += count;
  return presses > MAX_PLAN_PRESSES ? "fallback" : ops;
}

/**
 * An edit too far from the caret to tell with presses, of a field whose whole text the proxy
 * holds: select all of it and type the new text over it (trusted, as a person would), then the
 * arrows back to the caret. Null when the caret would take too many of those as well.
 */
export function planReplaceAll(next: ProxyState): PlanOp[] | null {
  const ops: PlanOp[] = [{ t: "selectAll" }];
  ops.push(
    next.value === "" ? { t: "press", key: "Backspace" } : { t: "insert", text: next.value },
  );
  const caret = Math.max(0, Math.min(next.selEnd, next.value.length));
  const { key, count } = arrowWalk(next.value, next.value.length, caret);
  if (count > MAX_PLAN_PRESSES) return null;
  for (let index = 0; index < count; index++) ops.push({ t: "press", key });
  return ops;
}

function textOp(text: string, lastKey: string | undefined): PlanOp {
  return lastKey !== undefined && text === lastKey && graphemeCount(text) === 1
    ? { t: "char", text }
    : { t: "insert", text };
}

/** Applies ops to a text and caret as the page would (a press per grapheme). */
export function applyOps(
  state: { text: string; caret: number; anchor?: number },
  ops: readonly PlanOp[],
): { text: string; caret: number; anchor: number } {
  let { text, caret } = state;
  caret = Math.max(0, Math.min(caret, text.length));
  // A selection (anchor to caret): the first op replaces it, deletes it or collapses it.
  let anchor =
    state.anchor === undefined ? caret : Math.max(0, Math.min(state.anchor, text.length));
  for (const op of ops) {
    if (op.t === "select") {
      anchor = Math.max(0, Math.min(op.anchor, text.length));
      caret = Math.max(0, Math.min(op.head, text.length));
      continue;
    }
    if (op.t === "selectAll") {
      anchor = 0;
      caret = text.length;
      continue;
    }
    if (anchor !== caret) {
      const [from, to] = [Math.min(anchor, caret), Math.max(anchor, caret)];
      anchor = caret;
      if (op.t === "press" && (op.key === "ArrowLeft" || op.key === "ArrowRight")) {
        caret = anchor = op.key === "ArrowLeft" ? from : to;
        continue;
      }
      text = text.slice(0, from) + text.slice(to);
      caret = anchor = from;
      if (op.t === "press") continue;
    }
    if (op.t === "press") {
      if (op.key === "Backspace" || op.key === "ArrowLeft") {
        const step = previousGrapheme(text, caret);
        if (op.key === "Backspace") text = text.slice(0, caret - step) + text.slice(caret);
        caret -= step;
      } else {
        const step = nextGrapheme(text, caret);
        if (op.key === "Delete") text = text.slice(0, caret) + text.slice(caret + step);
        else caret += step;
      }
    } else {
      text = text.slice(0, caret) + op.text + text.slice(caret);
      caret += op.text.length;
    }
    anchor = caret;
  }
  return { text, caret, anchor };
}

/** The text an op types (none for presses and selections). */
export function opText(op: PlanOp): string {
  return op.t === "char" || op.t === "insert" ? op.text : "";
}

/** Code units of the grapheme before `at` (0 at the start). */
export function previousGrapheme(text: string, at: number): number {
  if (at <= 0) return 0;
  return graphemes(text.slice(Math.max(0, at - 64), at)).at(-1)?.length ?? 0;
}

/** Code units of the grapheme after `at` (0 at the end). */
export function nextGrapheme(text: string, at: number): number {
  if (at >= text.length) return 0;
  return graphemes(text.slice(at, at + 64))[0]?.length ?? 0;
}

/** The grapheme clusters of `text`, or its code points without Intl.Segmenter. */
function graphemes(text: string): string[] {
  const segments = segmenter("grapheme");
  if (segments === null) return [...text];
  return Array.from(segments.segment(text), (part) => part.segment);
}

/** One arrow press of a selection walk: Shift held extends the selection. */
export interface SelectPress {
  key: "ArrowLeft" | "ArrowRight";
  shift: boolean;
}

/** More presses than this and a selection is not walked with arrows (the caller falls back). */
export const MAX_SELECT_PRESSES = 240;

/**
 * The arrow presses that take the page's selection from `from` to `to` (anchor and head, offsets
 * into `text`): a selection first collapses to the end nearer the new anchor (a plain arrow,
 * which every platform takes to that end), the caret walks to the anchor, and Shift+arrows walk
 * on to the head. Whatever direction the page gave its old selection, the new one's anchor is
 * known. Null when that takes more than `max` presses.
 */
export function selectionPresses(
  text: string,
  from: { anchor: number; head: number },
  to: { anchor: number; head: number },
  max = MAX_SELECT_PRESSES,
): SelectPress[] | null {
  const clamp = (at: number) => Math.max(0, Math.min(at, text.length));
  const anchor = clamp(to.anchor);
  const head = clamp(to.head);
  const presses: SelectPress[] = [];
  const lo = clamp(Math.min(from.anchor, from.head));
  const hi = clamp(Math.max(from.anchor, from.head));
  let at = clamp(from.head);
  if (lo !== hi) {
    // To the end nearer the new anchor.
    const left = Math.abs(lo - anchor) <= Math.abs(hi - anchor);
    presses.push({ key: left ? "ArrowLeft" : "ArrowRight", shift: false });
    at = left ? lo : hi;
  }
  const walk = (start: number, end: number, shift: boolean) => {
    const { key, count } = arrowWalk(text, start, end);
    for (let index = 0; index < count && presses.length <= max; index++)
      presses.push({ key, shift });
  };
  walk(at, anchor, false);
  walk(anchor, head, true);
  return presses.length > max ? null : presses;
}
