/**
 * Hybrid input's planning: what the page is sent for an edit the person made natively in the
 * replay's own field, and for a move of its selection. Pure: no DOM.
 *
 * The page's field is driven as a keyboard drives it: the caret is moved with arrow presses
 * (Shift held to select), a typed key or Input.insertText types, Backspace deletes. Positions are
 * offsets into the field's text; one arrow press moves one grapheme (as in a textarea and in
 * contenteditable, where a line or paragraph break counts as one). An edit next to the caret is
 * planned by proxy-plan.ts (Backspaces, Deletes, the text); any other edit selects the range it
 * replaced and types the new text over it.
 */
import type { Sel } from "./caret-moves";
import { arrowWalk, commonEnds, planEdit } from "./proxy-plan";

export type { Sel } from "./caret-moves";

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
  /** Shift+Enter: a line break, as the page's editor makes one. */
  | { t: "newline" };

/** The key the person pressed just before an edit, if it types what the edit inserted. */
export interface LastKey {
  key: string;
  shift: boolean;
}

const lo = (sel: Sel) => Math.min(sel.anchor, sel.head);
const hi = (sel: Sel) => Math.max(sel.anchor, sel.head);
const clamp = (at: number, text: string) => Math.max(0, Math.min(at, text.length));
const sameSel = (a: Sel, b: Sel) => a.anchor === b.anchor && a.head === b.head;

/** What starting from an end of the field (Select All, then an arrow) costs beyond its presses. */
const ABSOLUTE_PENALTY = 4;

/** Arrow presses (one per grapheme) from `from` to `to` in `text`. */
function arrows(text: string, from: number, to: number, shift: boolean): HybridOp[] {
  if (from === to) return [];
  const { key, count } = arrowWalk(text, from, to);
  const ops: HybridOp[] = [];
  for (let index = 0; index < count; index++)
    ops.push(shift ? { t: "key", key, shift: true } : { t: "key", key });
  return ops;
}

/**
 * The presses that take the page's selection from `from` (null: not known) to `to`. The cheapest
 * of: walking from where it is (a selection first collapses to the end nearer the target), or from
 * either end of the field (Select All, then an arrow collapses it there), which needs no knowledge
 * of where the page's caret is. All of the text selected is Select All itself.
 */
export function walkOps(text: string, from: Sel | null, to: Sel): HybridOp[] {
  const target = { anchor: clamp(to.anchor, text), head: clamp(to.head, text) };
  if (from !== null && sameSel(from, target)) return [];
  if (text.length === 0) return [];
  if (lo(target) === 0 && hi(target) === text.length && target.anchor !== target.head)
    return [{ t: "selectAll" }];
  const starts: Array<{ pre: HybridOp[]; at: number }> = [
    { pre: [{ t: "selectAll" }, { t: "key", key: "ArrowLeft" }], at: 0 },
    { pre: [{ t: "selectAll" }, { t: "key", key: "ArrowRight" }], at: text.length },
  ];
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
 * The ops that make the page's field go from `prev` to `next`, the page's selection being
 * `prev`'s, and leave its selection at `next`'s. An edit at the caret is told as keys (proxy-plan);
 * any other selects what it replaced and types over it.
 */
export function planHybridEdit(
  prev: FieldState,
  next: FieldState,
  lastKey?: LastKey | null,
): HybridOp[] {
  const prevSel = { anchor: clamp(prev.anchor, prev.text), head: clamp(prev.head, prev.text) };
  const nextSel = { anchor: clamp(next.anchor, next.text), head: clamp(next.head, next.text) };
  if (prev.text === next.text) return walkOps(next.text, prevSel, nextSel);
  const shiftEnter = lastKey?.key === "Enter" && lastKey.shift;
  const planned = planEdit(
    { value: prev.text, selStart: lo(prevSel), selEnd: hi(prevSel) },
    { value: next.text, selStart: lo(nextSel), selEnd: hi(nextSel) },
    shiftEnter ? undefined : lastKey?.key,
  );
  const ops: HybridOp[] = [];
  let caret: number;
  // An edit away from the caret types what is between them again, which cannot be done with HIDDEN.
  if (planned !== "fallback" && !planned.some((op) => "text" in op && HIDDEN.test(op.text))) {
    for (const op of planned) {
      if (op.t === "press") ops.push({ t: "key", key: op.key });
      else if (op.t === "char") ops.push({ t: "char", text: op.text });
      else if (op.t === "insert") ops.push(...insertOps(op.text, shiftEnter));
      else if (op.t === "selectAll") ops.push({ t: "selectAll" });
    }
    // proxy-plan leaves the caret at next's selection end.
    caret = hi(nextSel);
  } else {
    const replaced = replaceOps(prev.text, prevSel, next.text, shiftEnter);
    ops.push(...replaced.ops);
    caret = replaced.caret;
  }
  ops.push(...walkOps(next.text, { anchor: caret, head: caret }, nextSel));
  return ops;
}

/**
 * The ops that select what changed from `before` to `after` (the page's selection being `sel`,
 * null when not known) and type the new text over it, or delete it; and where the caret ends.
 */
function replaceOps(
  before: string,
  sel: Sel | null,
  after: string,
  shiftEnter: boolean,
): { ops: HybridOp[]; caret: number } {
  const { prefix, suffix } = commonEnds(before, after);
  const from = prefix;
  const to = before.length - suffix;
  const inserted = after.slice(prefix, after.length - suffix);
  const ops = walkOps(before, sel, { anchor: from, head: to });
  if (inserted !== "") ops.push(...insertOps(inserted, shiftEnter));
  else if (to > from) ops.push({ t: "key", key: "Backspace" });
  return { ops, caret: from + inserted.length };
}

/** Text as it is typed: Shift+Enter's line break as that key, the rest as Input.insertText. */
function insertOps(text: string, shiftEnter: boolean): HybridOp[] {
  if (shiftEnter && text === "\n") return [{ t: "newline" }];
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
  return after.length - suffix;
}

export function mapSel(before: string, after: string, sel: Sel): Sel {
  return { anchor: mapOffset(before, after, sel.anchor), head: mapOffset(before, after, sel.head) };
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
  // Typed as text, a line break included: this is no Shift+Enter of the person's.
  const { ops, caret: at } = replaceOps(page, pageSel, wanted, false);
  ops.push(...walkOps(wanted, { anchor: at, head: at }, { anchor: caret, head: caret }));
  return ops;
}
