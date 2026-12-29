/**
 * Hybrid input's planning: what the page is sent for an edit the person made natively in the
 * replay's own field, and for a move of its selection. Pure: no DOM.
 *
 * The page's field is driven as a keyboard drives it: the caret is moved with arrow presses
 * (Shift held to select), a typed key or Input.insertText types, Backspace deletes. Positions are
 * offsets into the field's text; one arrow press moves one grapheme (as in a textarea and in
 * contenteditable, where a line or paragraph break counts as one). An edit next to the caret is
 * told as a keyboard would (keyedEdit); any other edit selects the range it replaced and types the
 * new text over it.
 */

import { Mod, type CaretPlace, type InputUp } from "@mirror/protocol";

/** A selection as offsets into a field's text: the anchor stays, the head moves. */
export interface Sel {
  anchor: number;
  head: number;
}

/** A field's text and selection: `anchor` stays, `head` is where the caret is drawn. */
export interface FieldState {
  text: string;
  anchor: number;
  head: number;
}

/** A password's character that is not known here (hybrid-field.ts): it can be kept, never typed. */
export const HIDDEN = /[\ue000-\uf8ff]/;

export type ArrowKey = "ArrowLeft" | "ArrowRight";

export type HybridOp =
  /** A key that types nothing; Shift held for an arrow that extends the selection. */
  | { t: "key"; key: ArrowKey | "Backspace" | "Delete"; shift?: boolean }
  /** One grapheme typed by the key just pressed: sent as that key, with its text. */
  | { t: "char"; text: string }
  /** Any other text: Input.insertText. */
  | { t: "insert"; text: string }
  /** Ctrl/Cmd+A (the gateway sends the page's own shortcut and the selectAll command). */
  | { t: "selectAll" }
  /** Enter, or Shift+Enter: a line break, as the page's field makes one. */
  | { t: "newline"; shift: boolean };

/** The key the person pressed just before an edit, if it types what the edit inserted. */
export interface LastKey {
  key: string;
  shift: boolean;
}

const lo = (sel: Sel) => Math.min(sel.anchor, sel.head);
const hi = (sel: Sel) => Math.max(sel.anchor, sel.head);
const clamp = (at: number, text: string) => Math.max(0, Math.min(at, text.length));
const sameSel = (a: Sel, b: Sel) => a.anchor === b.anchor && a.head === b.head;

/** More presses than this for one edit, and the range it replaced is selected instead. */
const MAX_EDIT_PRESSES = 48;
/** What starting from an end of the field (Select All, then an arrow) costs beyond its presses. */
const ABSOLUTE_PENALTY = 4;

const graphemes =
  typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

/** Grapheme clusters in `text`, or its code points in a browser without Intl.Segmenter. */
function graphemeCount(text: string): number {
  return [...(graphemes === null ? text : graphemes.segment(text))].length;
}

/** `count` presses of a key. */
const presses = (key: Extract<HybridOp, { t: "key" }>["key"], count: number, shift = false) =>
  Array.from({ length: count }, (): HybridOp =>
    shift ? { t: "key", key, shift: true } : { t: "key", key },
  );

/** Arrow presses (one per grapheme) from `from` to `to` in `text`. */
function arrows(text: string, from: number, to: number, shift: boolean): HybridOp[] {
  const count = graphemeCount(text.slice(Math.min(from, to), Math.max(from, to)));
  return presses(to < from ? "ArrowLeft" : "ArrowRight", count, shift);
}

const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/**
 * The common prefix (no longer than `most`) and suffix of a and b, never splitting a surrogate pair.
 */
export function commonEnds(
  a: string,
  b: string,
  most = Infinity,
): { prefix: number; suffix: number } {
  const max = Math.min(a.length, b.length);
  let prefix = 0;
  while (prefix < Math.min(max, most) && a.charCodeAt(prefix) === b.charCodeAt(prefix)) prefix++;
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

/** The length of the grapheme that ends at `at`, or begins there; 0 at that end of the text. */
function graphemeAt(text: string, at: number, before: boolean): number {
  // A line break is one by itself, and only what is joined to a grapheme makes one longer than this.
  const near = before ? text.slice(Math.max(0, at - 64), at) : text.slice(at, at + 64);
  const all = graphemes === null ? [...near] : [...graphemes.segment(near)].map((it) => it.segment);
  return (before ? all.at(-1) : all[0])?.length ?? 0;
}

/**
 * What a field that holds `at` holds once this is typed into it, as a browser does it: an arrow moves
 * by a grapheme and collapses a selection to the side it points to, with Shift it moves only the head;
 * Backspace and Delete take out a selection or a grapheme; text and a line break replace the selection.
 */
export function play(at: FieldState, op: HybridOp): FieldState {
  const { text, anchor, head } = at;
  const [from, to] = [lo(at), hi(at)];
  const put = (start: number, end: number, insert: string): FieldState => {
    const caret = start + insert.length;
    return { text: text.slice(0, start) + insert + text.slice(end), anchor: caret, head: caret };
  };
  if (op.t === "selectAll") return { text, anchor: 0, head: text.length };
  if (op.t === "newline") return put(from, to, "\n");
  if (op.t !== "key") return put(from, to, op.text);
  const isBack = op.key === "Backspace" || op.key === "ArrowLeft";
  if (op.key === "Backspace" || op.key === "Delete") {
    if (from !== to) return put(from, to, "");
    const by = graphemeAt(text, head, isBack);
    return isBack ? put(head - by, head, "") : put(head, head + by, "");
  }
  const by = graphemeAt(text, head, isBack);
  const moved = head + (isBack ? -by : by);
  if (op.shift === true) return { text, anchor, head: moved };
  const caret = from === to ? moved : isBack ? from : to;
  return { text, anchor: caret, head: caret };
}

/** They type nothing. */
export const MODIFIER_KEYS = new Set([
  "Shift",
  "Control",
  "Alt",
  "AltGraph",
  "Meta",
  "CapsLock",
  "NumLock",
  "ScrollLock",
  "Fn",
  "OS",
]);

/** What a field that holds `at` holds once this input has come to it (play); null for one that is no typing. */
export function playInput(at: FieldState, input: InputUp): FieldState | null {
  if (input.t === "text") return play(at, { t: "insert", text: input.insert });
  if (input.t !== "key") return null;
  const { kind, key, mods } = input;
  if (kind === "up" || MODIFIER_KEYS.has(key)) return at;
  const [isPlain, shift] = [(mods & ~Mod.Shift) === 0, (mods & Mod.Shift) !== 0];
  const text = input.text ?? (isPlain && [...key].length === 1 ? key : undefined);
  if (text !== undefined) return play(at, { t: "insert", text });
  if (mods === Mod.Ctrl && key === "a") return play(at, { t: "selectAll" });
  if (!isPlain) return null;
  if (key === "Enter") return play(at, { t: "newline", shift });
  if (key === "Backspace" || key === "Delete") return play(at, { t: "key", key });
  return key === "ArrowLeft" || key === "ArrowRight" ? play(at, { t: "key", key, shift }) : null;
}

/**
 * The presses that take the page's selection from `from` (null: not known) to `to`. The cheapest
 * of: walking from where it is (a selection first collapses to the end nearer the target), or from
 * either end of the field (Select All, then an arrow collapses it there), which needs no knowledge
 * of where the page's caret is. All of the text selected is Select All itself. While it is `open`
 * what else the page's field has before the text, or after it, no end of that is counted from but the
 * last one, and only where the caret is not known.
 */
export function walkOps(text: string, from: Sel | null, to: Sel, open = false): HybridOp[] {
  const target = { anchor: clamp(to.anchor, text), head: clamp(to.head, text) };
  if (from !== null && sameSel(from, target)) return [];
  if (text.length === 0 && !(open && from === null)) return [];
  const isAll = (sel: Sel) => lo(sel) === 0 && hi(sel) === text.length;
  // Whichever end its caret is at: Select All leaves it where the page has it.
  if (text !== "" && isAll(target)) return from !== null && isAll(from) ? [] : [{ t: "selectAll" }];
  const starts: Array<{ pre: HybridOp[]; at: number }> = [
    { pre: [{ t: "selectAll" }, { t: "key", key: "ArrowRight" }], at: text.length },
    { pre: [{ t: "selectAll" }, { t: "key", key: "ArrowLeft" }], at: 0 },
  ];
  if (open) starts.length = from === null ? 1 : 0;
  if (from !== null) {
    const current = { anchor: clamp(from.anchor, text), head: clamp(from.head, text) };
    if (current.anchor === current.head) starts.unshift({ pre: [], at: current.head });
    else
      starts.unshift(
        { pre: [{ t: "key", key: "ArrowLeft" }], at: lo(current) },
        { pre: [{ t: "key", key: "ArrowRight" }], at: hi(current) },
      );
  }
  let best: HybridOp[] | null = null;
  let bestCost = Infinity;
  for (const start of starts) {
    const ops = [
      ...start.pre,
      ...arrows(text, start.at, target.anchor, false),
      ...arrows(text, target.anchor, target.head, true),
    ];
    // Select All flashes a selection on the page: a walk of a few more presses is preferred.
    const cost = ops.length + (start.pre[0]?.t === "selectAll" ? ABSOLUTE_PENALTY : 0);
    if (cost < bestCost) {
      best = ops;
      bestCost = cost;
    }
  }
  return best!;
}

/**
 * Where in `text` the arrows of such a walk set out, the caret being at `head` before it: after Select
 * All, which leaves the caret where it was, at an end. Null without arrows.
 */
export function walkStart(ops: readonly HybridOp[], text: string, head: number): number | null {
  const arrow = ops.find((op) => op.t === "key");
  if (arrow === undefined) return null;
  if (arrow === ops[0]) return head;
  return arrow.key === "ArrowLeft" ? 0 : text.length;
}

/** The way to offset `at` of `text` from its nearer end, for a caret that may be anywhere in it. */
export function fromNearerEnd(text: string, at: number): Pick<CaretPlace, "from" | "presses"> {
  const [before, after] = [graphemeCount(text.slice(0, at)), graphemeCount(text.slice(at))];
  return before <= after ? { from: "start", presses: before } : { from: "end", presses: after };
}

/**
 * The ops that make the page's field go from `prev` to `next`, the page's selection being
 * `prev`'s, and leave its selection at `next`'s. An edit at the caret is told as keys (keyedEdit);
 * any other selects what it replaced and types over it.
 */
export function planHybridEdit(
  prev: FieldState,
  next: FieldState,
  lastKey?: LastKey | null,
  open = false,
): HybridOp[] {
  const prevSel = { anchor: clamp(prev.anchor, prev.text), head: clamp(prev.head, prev.text) };
  const nextSel = { anchor: clamp(next.anchor, next.text), head: clamp(next.head, next.text) };
  if (prev.text === next.text) return walkOps(next.text, prevSel, nextSel, open);
  const enter = lastKey?.key === "Enter" ? lastKey : undefined;
  const from = { text: prev.text, ...prevSel };
  const to = { text: next.text, ...nextSel };
  const keyed = keyedEdit(from, to, lastKey?.key, enter);
  const { ops, caret } =
    keyed === null
      ? replaceOps(prev.text, prevSel, next.text, enter, open)
      : { ops: keyed, caret: hi(nextSel) };
  return [...ops, ...walkOps(next.text, { anchor: caret, head: caret }, nextSel, open)];
}

/**
 * The edit from `prev` to `next` as a keyboard tells it: Backspaces up to the caret, Deletes after
 * it, the new text (the key `typed` when it is what that types), then arrows to the end of next's
 * selection. The range between their common ends is widened to take in the caret, so an edit away
 * from it (autocorrect of the word before, an IME re-composing the previous word) is deleted and
 * typed again from the caret; over a selection, the text replaces it. Null when that takes too many
 * presses, the edit reaches outside the selection, or HIDDEN characters would be typed again.
 */
function keyedEdit(
  prev: FieldState,
  next: FieldState,
  typed: string | undefined,
  enter: LastKey | undefined,
): HybridOp[] | null {
  const [start, end] = [lo(prev), hi(prev)];
  // Up to the caret: a character typed before one like it is not taken for typed after that one.
  const { prefix, suffix } = commonEnds(prev.text, next.text, start);
  const kept = prev.text.length - suffix;
  if (start !== end && (prefix < start || kept > end)) return null;
  const from = Math.min(prefix, start);
  const to = Math.max(kept, end);
  const inserted =
    prev.text.slice(from, prefix) +
    next.text.slice(prefix, next.text.length - suffix) +
    prev.text.slice(kept, to);
  if (HIDDEN.test(inserted)) return null;
  const ops: HybridOp[] = [];
  if (start === end) {
    ops.push(...presses("Backspace", graphemeCount(prev.text.slice(from, start))));
    ops.push(...presses("Delete", graphemeCount(prev.text.slice(start, to))));
  } else if (inserted === "") ops.push(...presses("Backspace", 1));
  if (inserted !== "") {
    if (inserted === typed && graphemeCount(inserted) === 1)
      ops.push({ t: "char", text: inserted });
    else ops.push(...insertOps(inserted, enter));
  }
  ops.push(...arrows(next.text, from + inserted.length, hi(next), false));
  return ops.filter((op) => op.t === "key").length > MAX_EDIT_PRESSES ? null : ops;
}

/**
 * The ops that select what changed from `before` to `after` (the page's selection being `sel`,
 * null when not known) and type the new text over it, or delete it; and where the caret ends.
 */
function replaceOps(
  before: string,
  sel: Sel | null,
  after: string,
  enter?: LastKey,
  open = false,
): { ops: HybridOp[]; caret: number } {
  const { prefix, suffix } = commonEnds(before, after);
  const from = prefix;
  const to = before.length - suffix;
  const inserted = after.slice(prefix, after.length - suffix);
  const ops = walkOps(before, sel, { anchor: from, head: to }, open);
  if (inserted !== "") ops.push(...insertOps(inserted, enter));
  else if (to > from) ops.push({ t: "key", key: "Backspace" });
  return { ops, caret: from + inserted.length };
}

/** Text as it is typed: the line break of an Enter as that key, the rest as Input.insertText. */
function insertOps(text: string, enter?: LastKey): HybridOp[] {
  if (enter !== undefined && text === "\n") return [{ t: "newline", shift: enter.shift }];
  return [{ t: "insert", text }];
}

/**
 * Where an offset of `before` is in `after`, the text having changed in one place (their common
 * prefix and suffix are unchanged): before the change it stays, after it it moves by the change in
 * length, inside it it goes to the end of the new text.
 */
export function mapOffset(before: string, after: string, offset: number): number {
  if (before === after) return clamp(offset, after);
  const { prefix, suffix } = commonEnds(before, after);
  if (offset <= prefix) return clamp(offset, after);
  if (offset >= before.length - suffix) return clamp(offset + after.length - before.length, after);
  // Letters written otherwise, as in capitals, are where they were.
  return before.length === after.length ? offset : after.length - suffix;
}

export function mapSel(before: string, after: string, sel: Sel): Sel {
  return { anchor: mapOffset(before, after, sel.anchor), head: mapOffset(before, after, sel.head) };
}

/**
 * Where a selection of `before` is in `after` when all that changed is that Enter broke its lines,
 * once or more: behind the breaks made in its place. Null when anything else changed.
 */
export function brokenLines(before: string, after: string, sel: Sel): Sel | null {
  const { prefix, suffix } = commonEnds(before, after);
  const rest = before.slice(hi(sel));
  const at = after.length - rest.length;
  if (at > lo(sel) && after === before.slice(0, lo(sel)).padEnd(at, "\n") + rest)
    return { anchor: at, head: at };
  return prefix + suffix === before.length &&
    /^\n+$/.test(after.slice(prefix, -suffix || undefined))
    ? mapSel(before, after, sel)
    : null;
}

/**
 * Where a selection of `before` is in `after` when the page made a block of the lines under one that said so,
 * as "```" does of code: that line is gone, and an empty one stands under the block. Null when anything else
 * changed: under a rule that the page makes of "---", one types in the empty line.
 */
export function inBlock(before: string, after: string, sel: Sel): Sel | null {
  if (!after.endsWith("\n")) return null;
  const lines = before.split("\n");
  let start = 0;
  for (const [nth, line] of lines.entries()) {
    const end = start + line.length + 1;
    if (end > lo(sel)) return null;
    const rest = lines.filter((_, index) => index !== nth);
    if (/^(```|~~~)/.test(line) && after === `${rest.join("\n")}\n`)
      return { anchor: sel.anchor - end + start, head: sel.head - end + start };
    start = end;
  }
  return null;
}

/** Text without its whitespace, which editors spread over blocks and spaces as they like. */
export function compact(text: string): string {
  return text.replace(/[\s\u00a0]+/g, "");
}

/** Whether `text` holds `part`, whitespace aside. */
export function holds(text: string, part: string): boolean {
  return compact(text).includes(compact(part));
}

/**
 * The ops that put back into the page's field (holding `page`, its selection `pageSel` or not
 * known) what the person typed after Enter (`wanted`), when the page cleared its field after that
 * text had reached it. Only `wanted`'s own text is typed: the page must hold nothing but a part of
 * it (null otherwise: the page's own change wins). The page's selection ends at `caret`.
 */
export function restoreOps(
  page: string,
  pageSel: Sel | null,
  wanted: string,
  caret: number,
): HybridOp[] | null {
  if (page === wanted || HIDDEN.test(wanted) || !holds(wanted, page)) return null;
  // Typed as text, a line break included: this is no Enter of the person's.
  const { ops, caret: at } = replaceOps(page, pageSel, wanted);
  ops.push(...walkOps(wanted, { anchor: at, head: at }, { anchor: caret, head: caret }));
  return ops;
}
