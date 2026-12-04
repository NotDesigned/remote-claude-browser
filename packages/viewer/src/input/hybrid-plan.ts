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
import { commonEnds, graphemeCount, nextGrapheme, planEdit, previousGrapheme } from "./proxy-plan";

/** A field's text and selection: `anchor` stays, `head` is where the caret is drawn. */
export interface FieldState {
  text: string;
  anchor: number;
  head: number;
}

export interface Sel {
  anchor: number;
  head: number;
}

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
  const key: ArrowKey = to < from ? "ArrowLeft" : "ArrowRight";
  const count = graphemeCount(text.slice(Math.min(from, to), Math.max(from, to)));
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
  if (planned !== "fallback") {
    for (const op of planned) {
      if (op.t === "press") ops.push({ t: "key", key: op.key });
      else if (op.t === "char") ops.push({ t: "char", text: op.text });
      else if (op.t === "insert") ops.push(...insertOps(op.text, shiftEnter));
      else if (op.t === "selectAll") ops.push({ t: "selectAll" });
    }
    // proxy-plan leaves the caret at next's selection end.
    caret = hi(nextSel);
  } else {
    // Select what the edit replaced and type the new text over it.
    const { prefix, suffix } = commonEnds(prev.text, next.text);
    const from = prefix;
    const to = prev.text.length - suffix;
    const inserted = next.text.slice(prefix, next.text.length - suffix);
    ops.push(...walkOps(prev.text, prevSel, { anchor: from, head: to }));
    if (inserted !== "") ops.push(...insertOps(inserted, shiftEnter));
    else if (to > from) ops.push({ t: "key", key: "Backspace" });
    caret = from + inserted.length;
  }
  ops.push(...walkOps(next.text, { anchor: caret, head: caret }, nextSel));
  return ops;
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
  return text.replace(/[\s ]+/g, "");
}

/** Whether `text` holds `part`, whitespace aside. */
export function holds(text: string, part: string): boolean {
  return compact(text).includes(compact(part));
}

/**
 * What the person typed after Enter: `now` is the field as they have it, `sent` the field as it was
 * when Enter went out. Text typed around the sent text, without what was sent.
 */
export function typedAfter(sent: string, now: string): string {
  if (now.startsWith(sent)) return now.slice(sent.length);
  if (now.endsWith(sent)) return now.slice(0, now.length - sent.length);
  const { prefix, suffix } = commonEnds(sent, now);
  return now.slice(prefix, now.length - suffix);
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
  if (page === wanted || !holds(wanted, page)) return null;
  const { prefix, suffix } = commonEnds(page, wanted);
  const from = prefix;
  const to = page.length - suffix;
  const inserted = wanted.slice(prefix, wanted.length - suffix);
  const ops = walkOps(page, pageSel, { anchor: from, head: to });
  if (inserted !== "") ops.push({ t: "insert", text: inserted });
  else if (to > from) ops.push({ t: "key", key: "Backspace" });
  const at = from + inserted.length;
  ops.push(...walkOps(wanted, { anchor: at, head: at }, { anchor: caret, head: caret }));
  return ops;
}

/**
 * Applies ops to a field as a browser does (tests, and checking a plan): arrows move by a
 * grapheme and collapse a selection to the side they point to, Shift+arrows move only the head,
 * Backspace and Delete remove a selection or a grapheme, text replaces the selection.
 */
export function simulate(state: FieldState, ops: readonly HybridOp[]): FieldState {
  let { text } = state;
  let anchor = clamp(state.anchor, text);
  let head = clamp(state.head, text);
  const replace = (insert: string) => {
    const from = Math.min(anchor, head);
    const to = Math.max(anchor, head);
    text = text.slice(0, from) + insert + text.slice(to);
    anchor = head = from + insert.length;
  };
  for (const op of ops) {
    if (op.t === "selectAll") {
      anchor = 0;
      head = text.length;
    } else if (op.t === "char" || op.t === "insert") replace(op.text);
    else if (op.t === "newline") replace("\n");
    else if (op.key === "Backspace" || op.key === "Delete") {
      if (anchor !== head) replace("");
      else if (op.key === "Backspace") {
        const step = previousGrapheme(text, head);
        anchor = head - step;
        replace("");
      } else {
        const step = nextGrapheme(text, head);
        head += step;
        replace("");
      }
    } else if (op.shift === true) {
      head += op.key === "ArrowLeft" ? -previousGrapheme(text, head) : nextGrapheme(text, head);
    } else if (anchor !== head) {
      anchor = head = op.key === "ArrowLeft" ? Math.min(anchor, head) : Math.max(anchor, head);
    } else {
      head += op.key === "ArrowLeft" ? -previousGrapheme(text, head) : nextGrapheme(text, head);
      anchor = head;
    }
  }
  return { text, anchor, head };
}
