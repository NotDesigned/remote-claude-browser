/**
 * The prediction itself, apart from how it is drawn (predict-overlay.ts): what the page's field
 * holds once every edit sent so far has arrived. Pure: `text` is always what the replay's field
 * shows now, as the page's hash counts it (null: the field is not in the replay).
 */
import { editHash } from "@mirror/protocol";
import type { SettledAck } from "./input-seq";
import type { ProxyLab } from "./predict-overlay";
import { applyOps, type PlanOp } from "./proxy-plan";

export interface PendingEdit {
  /** The iseqs its messages were stamped with. */
  first: number;
  last: number;
  ops: PlanOp[];
  /** Per op, the iseq of the message that has its effect (a key's press, a text). */
  iseqs: number[];
  /** The text it typed, for the chip if it is not delivered. */
  text: string;
  /** Set by a dispatch-only acknowledgement. */
  dispatch?: { deadline: number; hash: string; late?: boolean };
}

/** A text with its selection, from `anchor` (the caret itself when there is none) to `caret`. */
export interface PredictedText {
  text: string;
  caret: number;
  anchor?: number;
}

export interface Projection {
  /** The replay's text, with the selection as far as it is known in it. */
  start: PredictedText;
  /** The edits the replay does not show yet, and the text they make of `start`. */
  remaining: PendingEdit[];
  predicted: PredictedText;
  /** What all edits so far make of the text at the last acknowledgement. */
  intended: string;
}

export interface PredictionModel {
  /** Sent and not settled yet, oldest first. */
  edits(): readonly PendingEdit[];
  /** The newest page-mode acknowledgement settled. */
  settledPage(): number;
  /** The selection the page reported last for this field (offsets into its text). */
  selection(): [number, number] | null;
  project(text: string): Projection;
  /** Another field is typed into now. */
  retarget(text: string | null): void;
  /** What the edits started from is not known any more (a rebuilt replay): the replay's text is. */
  forgetBase(): void;
  push(edit: PendingEdit): void;
  /** A selection until the ack of `iseq`; one right after another for the same input replaces it. */
  select(anchor: number, head: number, iseq: number): void;
  /** Takes the edits an acknowledgement covers out; returns the text of those the page refused. */
  settle(ack: SettledAck, nodeId: number | undefined, text: string | null): string | null;
  /** Dispatch-only edits go once the replay's field changed, or after their deadline. */
  expire(text: string | null): void;
  /** Gives every edit up; returns their text. */
  drop(): string;
}

export function createPredictionModel(options: {
  now(): number;
  rtt(): number | null;
  lab?: ProxyLab;
}): PredictionModel {
  const { now, lab } = options;
  let edits: PendingEdit[] = [];
  /** The field's text and caret at the newest page acknowledgement (or when it was targeted). */
  let base: PredictedText | null = null;
  let selection: [number, number] | null = null;
  let settledPage = 0;

  /** With nothing pending, the replay as it is now is what the next edit starts from. */
  const rebase = (text: string | null) => {
    if (text === null || edits.length > 0) return;
    const caret = Math.min(selection?.[1] ?? base?.caret ?? text.length, text.length);
    const anchor = Math.min(selection?.[0] ?? base?.anchor ?? caret, text.length);
    base = { text, caret, anchor };
  };

  const settlePage = (ack: SettledAck, nodeId: number | undefined, text: string | null) => {
    settledPage = Math.max(settledPage, ack.iseq);
    // What the page should hold now, by this viewer's own account: every op whose message the ack
    // covers is on the page (a key's release may not be yet). The replay may already show later ops
    // too (the ack's marker plays after everything the replay was given).
    let expected = base;
    const kept: PendingEdit[] = [];
    for (const edit of edits) {
      const done = edit.iseqs.filter((iseq) => iseq <= ack.iseq).length;
      if (expected !== null && done > 0) expected = applyOps(expected, edit.ops.slice(0, done));
      if (done < edit.ops.length && edit.last > ack.iseq)
        kept.push({ ...edit, ops: edit.ops.slice(done), iseqs: edit.iseqs.slice(done) });
    }
    edits = kept;
    const edit = ack.edit;
    if (!edit || edit.node !== nodeId) {
      base = expected ?? (text === null ? base : { text, caret: text.length });
      return;
    }
    selection = [edit.sel[0], edit.sel[1]];
    const at = (value: string): PredictedText => ({
      text: value,
      caret: Math.min(edit.sel[1], value.length),
      anchor: Math.min(edit.sel[0], value.length),
    });
    // A password: the replay shows a mask, never its text.
    if (edit.hash === "") base = at(expected?.text ?? text ?? "");
    else if (expected !== null && editHash(expected.text) === edit.hash) base = at(expected.text);
    else {
      // The page made something else of it (an input rule, a page of its own mind).
      if (lab) lab.hashMismatch += 1;
      const shown = text !== null && editHash(text) === edit.hash ? text : (expected?.text ?? text);
      if (shown !== null) base = at(shown);
    }
  };

  return {
    edits: () => edits,
    settledPage: () => settledPage,
    selection: () => selection,
    project(text) {
      const states: PredictedText[] = [base ?? { text, caret: text.length }];
      for (const edit of edits) states.push(applyOps(states.at(-1)!, edit.ops));
      // The longest run of edits whose result the replay already shows.
      let shown = states.length - 1;
      while (shown > 0 && (base === null || states[shown]!.text !== text)) shown -= 1;
      let start = states[shown]!;
      if (start.text !== text)
        start = {
          text,
          caret: Math.min(start.caret, text.length),
          anchor: Math.min(start.anchor ?? start.caret, text.length),
        };
      const remaining = edits.slice(shown);
      let predicted = start;
      for (const edit of remaining) predicted = applyOps(predicted, edit.ops);
      return { start, remaining, predicted, intended: states.at(-1)!.text };
    },
    retarget(text) {
      selection = null;
      base = null;
      rebase(text);
    },
    forgetBase() {
      base = null;
    },
    push(edit) {
      edits.push(edit);
      if (lab) lab.ops += edit.ops.length;
    },
    select(anchor, head, iseq) {
      const op = { t: "select" as const, anchor, head };
      const previous = edits.at(-1);
      if (
        previous !== undefined &&
        previous.last === iseq &&
        previous.ops.length === 1 &&
        previous.ops[0]!.t === "select"
      )
        previous.ops = [op];
      else edits.push({ first: iseq, last: iseq, ops: [op], iseqs: [iseq], text: "" });
    },
    settle(ack, nodeId, text) {
      // What the page took of a failed edit stays on the page.
      const refused = (edit: PendingEdit) =>
        ack.failed.some((iseq) => iseq >= edit.first && iseq <= edit.last);
      const failed = edits.filter(refused);
      if (failed.length > 0) {
        if (lab) lab.failed += failed.length;
        edits = edits.filter((edit) => !refused(edit));
      }
      if (ack.mode === "page") settlePage(ack, nodeId, text);
      else {
        const deadline = now() + Math.max(150, 2 * (options.rtt() ?? 0) + 500);
        const hash = text === null ? "" : editHash(text);
        for (const edit of edits)
          if (edit.last <= ack.iseq && edit.dispatch === undefined)
            edit.dispatch = { deadline, hash };
      }
      return failed.length === 0 ? null : failed.map((edit) => edit.text).join("");
    },
    expire(text) {
      if (edits.every((edit) => edit.dispatch === undefined)) return;
      const hash = text === null ? null : editHash(text);
      const before = edits.length;
      edits = edits.filter((edit) => {
        if (edit.dispatch === undefined) return true;
        if (hash !== null && hash !== edit.dispatch.hash) return false;
        if (now() < edit.dispatch.deadline) return true;
        if (edit.dispatch.late) return false;
        edit.dispatch.late = true;
        if (lab) lab.late += 1;
        return true;
      });
      if (edits.length !== before) rebase(text);
    },
    drop() {
      const text = edits.map((edit) => edit.text).join("");
      edits = [];
      return text;
    },
  };
}
