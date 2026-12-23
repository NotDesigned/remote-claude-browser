/**
 * The prediction overlay of single-writer input (mosh-style).
 *
 * What was typed into the proxy (proxy-input.ts) and is not in the replay yet is drawn at the
 * replay field, with the text after an edit moved where the edit puts it: an editing host's text
 * as predicted in the replay's own editor (predict-patch.ts), a text input's or textarea's in a
 * copy of the field laid over it; an IME's preedit underlined, a password as dots. Where neither
 * can be drawn, inserted text is drawn at the caret in the field's font and deleted text masked
 * with its background; where the caret cannot be measured, a small chip above the field shows the
 * pending text instead.
 *
 * The page stays the only writer. Each edit is dropped when the acknowledgement of its input has
 * settled (input-seq.ts: the replay has just applied the page's changes up to that input), in the
 * same callback, so no frame shows both. Before that, an edit the replay already shows is not
 * drawn: the overlay draws only the edits after the longest run of them whose result is the
 * replay's text. A "dispatch" acknowledgement (an old agent, a fence that timed out) says nothing
 * about the page: its edits go once the replay's field changes, or after max(150 ms, 2 RTT +
 * 500 ms), when they are shown as late for one frame first.
 */
import { editHash, expectHead, normalizeEditableText, type EditExpect } from "@mirror/protocol";
import type { SettledAck } from "./input-seq";
import { createFieldCopy, fillBehind } from "./predict-field-copy";
import { createPredictionModel, type PendingEdit, type PredictedText } from "./predict-model";
import { commonEnds } from "./proxy-plan";
import { createUndeliveredChip } from "./undelivered-chip";
import {
  caretRect,
  isValueField,
  localCaret,
  offsetAtPoint,
  rangeRects,
  selectionRects,
  type CaretBox,
} from "./caret";
import { viewText } from "./editable-view";
import { createInPlacePatch, replayEditableText, shownView, type PatchRun } from "./predict-patch";

export interface OverlayTarget {
  nodeId: number;
  password: boolean;
}

/** What the inputlab keeps about single-writer input (window.__mirrorInputLab.proxy). */
export interface ProxyLab {
  /** Event to first frame after the overlay was drawn, ms. */
  echo: number[];
  /** Event to the overlay being in the DOM, ms (inside the handler). */
  echoSync: number[];
  doubleFrames: number;
  /** Frames where the replay and the prediction together did not show what was typed last. */
  gapFrames: number;
  /** Frames where they showed something else (a page's input rule, until its ack). */
  mismatchFrames: number;
  /** Lengths of the runs of such frames, one per run. */
  gapRuns: number[];
  planFallback: number;
  hashMismatch: number;
  late: number;
  failed: number;
  blurs: number;
  reseeds: number;
  ops: number;
  /** Frames sampled by the overlay's own loop. */
  frames: number;
}

export function createProxyLab(): ProxyLab {
  return {
    echo: [],
    echoSync: [],
    doubleFrames: 0,
    gapFrames: 0,
    mismatchFrames: 0,
    gapRuns: [],
    planFallback: 0,
    hashMismatch: 0,
    late: 0,
    failed: 0,
    blurs: 0,
    reseeds: 0,
    ops: 0,
    frames: 0,
  };
}

export interface PredictOverlayOptions {
  /** The viewer document; the layer is appended to its body. */
  doc: Document;
  /** The replay node of a recorder id, in the replay on screen. */
  node(id: number): Node | null;
  rtt(): number | null;
  now?(): number;
  lab?: ProxyLab;
  /** The chip's 「重发」 and 「放回」. */
  resend?(text: string): void;
  putBack?(text: string): void;
  /** Measurement (caret.ts); replaced in tests. */
  measure?: {
    caret: typeof caretRect;
    rects: typeof rangeRects;
    selection?: typeof selectionRects;
    /** Where offset `offset` of a span of the prediction line is (viewer coordinates). */
    span?(span: HTMLElement, offset: number): { left: number; top: number; height: number } | null;
    /** Draw a text input's or textarea's prediction as a copy of the field (needs real layout). */
    ghost?: boolean;
  };
}

export interface OverlayState {
  /** iseqs (last of each edit) drawn now. */
  shown: number[];
  /** The newest page-mode acknowledgement settled. */
  settledPage: number;
  /** The text the overlay draws (inserted text and preedit). */
  text: string;
  /** What the person sees in the field: the replay's text with the prediction applied. */
  visible: string | null;
  /** What all edits so far make of the text at the last acknowledgement. */
  intended: string | null;
  pending: number;
  chip: string | null;
}

export interface PredictOverlay {
  setTarget(target: OverlayTarget | null): void;
  target(): OverlayTarget | null;
  push(edit: PendingEdit): void;
  /**
   * A predicted selection (a caret key, a press, a drag) until the ack of input `iseq` says where
   * the page has it. One right after another for the same input replaces it (a drag's moves).
   */
  select(anchor: number, head: number, iseq: number): void;
  preedit(text: string | null): void;
  settled(ack: SettledAck): void;
  /** The connection went: what was not acknowledged may not have arrived. */
  connectionLost(): void;
  /** A planned edit that could not be sent as keys: offered in the chip. */
  undelivered(text: string, maybe: boolean): void;
  /** Enter's submit guard: the field as the page will hold it once every edit so far arrived. */
  expectFor(): EditExpect | null;
  /** The page's text and selection with every edit applied (null without a target). */
  predicted(): { text: string; caret: number; anchor: number } | null;
  /** The caret where the page's next text goes, for the proxy's own position. */
  caret(): CaretBox | null;
  /** The proxy has focus: the caret and selection are drawn (and kept measured). */
  setFocused(focused: boolean): void;
  /**
   * The offset a line up or down from `head` on screen (null: not measurable, or no line there;
   * also while text typed is not in the replay yet). It keeps the x where a run of vertical moves
   * began, as a browser does: `again` continues that run.
   */
  vertical(head: number, direction: -1 | 1, again: boolean): number | null;
  pending(): number;
  /** The caret the page reported last for the target (offset into its text). */
  lastSelection(): [number, number] | null;
  render(): void;
  /**
   * The replay just played an event: what it changed is drawn over again before the next frame
   * (an editing host's prediction lives in the replay's own nodes).
   */
  replayed(): void;
  state(): OverlayState;
  /** The replay was rebuilt: keep the edits, measure again once it settles. */
  replayChanged(): void;
  clear(): void;
  dispose(): void;
}

/** A replay field's text as the page's hash counts it. */
export function replayFieldText(node: Node): string {
  const element = node as HTMLElement;
  if (isValueField(element)) return normalizeEditableText(element.value ?? "");
  return normalizeEditableText(replayEditableText(element));
}

/** The selection highlight drawn over a replay field. */
const SELECTION_COLOR = "rgba(0, 117, 255, 0.3)";
/** While the proxy has focus and nothing is pending, the caret is measured again this often. */
export const IDLE_REDRAW_MS = 120;

/** The caret's blink, once per document. */
function ensureCaretStyle(doc: Document): void {
  if (typeof doc.querySelector !== "function") return; // a test DOM
  if (doc.querySelector("style[data-proxy-caret]") !== null) return;
  const style = doc.createElement("style");
  style.setAttribute("data-proxy-caret", "true");
  style.textContent =
    "@keyframes proxy-caret-blink{0%{opacity:1}50%{opacity:0}}" +
    ".proxy-caret{animation:proxy-caret-blink 1.06s steps(1,end) 0.5s infinite}" +
    "@media (prefers-reduced-motion: reduce){.proxy-caret{animation:none}}";
  (doc.head ?? doc.body).appendChild(style);
}

/**
 * Where the prediction is shown, and with it the caret: in the replay's own field as it is, in a
 * line drawn at the edit, in a copy of a text field, or in an editing host's own nodes, with a
 * preedit of `length` at `at` that the predicted offsets do not count.
 */
type PredictionPlace =
  { in: "replay" } | { in: "line" } | { in: "copy" } | { in: "host"; at: number; length: number };

const LAYER_STYLE: Partial<CSSStyleDeclaration> = {
  position: "fixed",
  left: "0px",
  top: "0px",
  width: "0px",
  height: "0px",
  overflow: "visible",
  pointerEvents: "none",
  zIndex: "2147483000",
};

export function createPredictOverlay(options: PredictOverlayOptions): PredictOverlay {
  const now = options.now ?? (() => performance.now());
  const { doc, lab } = options;
  const measureCaret = options.measure?.caret ?? caretRect;
  const measureRects = options.measure?.rects ?? rangeRects;
  const measureSelection = options.measure?.selection ?? selectionRects;
  const layer = doc.createElement("div");
  layer.className = "proxy-predict";
  layer.setAttribute("aria-hidden", "true");
  Object.assign(layer.style, LAYER_STYLE);
  const masks = doc.createElement("div");
  const line = doc.createElement("div");
  const inserted = doc.createElement("span");
  const preeditSpan = doc.createElement("span");
  preeditSpan.style.textDecoration = "underline";
  line.append(inserted, preeditSpan);
  Object.assign(line.style, {
    position: "fixed",
    whiteSpace: "pre-wrap",
    overflowWrap: "break-word",
    pointerEvents: "none",
    margin: "0",
    padding: "0",
  });
  const chip = doc.createElement("div");
  Object.assign(chip.style, {
    position: "fixed",
    maxWidth: "min(80vw, 360px)",
    padding: "4px 8px",
    borderRadius: "8px",
    background: "rgba(32,32,32,0.88)",
    color: "#fff",
    font: "13px/1.4 system-ui, sans-serif",
    whiteSpace: "pre-wrap",
    overflowWrap: "anywhere",
    pointerEvents: "none",
    display: "none",
  });
  // The replay's fields never take focus (read-only.ts), so nothing draws their caret or
  // selection: the overlay does, at the selection the page reported with the predictions applied.
  const highlight = doc.createElement("div");
  highlight.className = "proxy-selection";
  const caretMark = doc.createElement("div");
  caretMark.className = "proxy-caret";
  Object.assign(caretMark.style, { position: "fixed", display: "none", pointerEvents: "none" });
  ensureCaretStyle(doc);
  // A text input or textarea: its whole text as predicted, in a copy of the field laid over it.
  const copy = createFieldCopy(doc);
  const undelivered = createUndeliveredChip(doc, options);
  const useCopy = options.measure === undefined || options.measure.ghost === true;
  // An editing host: its text as predicted, in the replay's own editor (needs real layout too).
  const inPlace = createInPlacePatch();
  let replayedQueued = false;
  layer.append(copy.element, highlight, masks, line, caretMark, chip, undelivered.element);
  doc.body.appendChild(layer);

  let target: OverlayTarget | null = null;
  /** The proxy has focus: the caret and selection are drawn. */
  let focused = false;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let caretBox: CaretBox | null = null;
  /** Where a run of Up and Down presses began, in the field's document (see vertical). */
  let goalX: number | null = null;
  let caretKey = "";
  const model = createPredictionModel({ now, rtt: options.rtt, ...(lab ? { lab } : {}) });
  let preedit: string | null = null;
  let frame: number | null = null;
  let hiddenUntilSettled = false;
  let last: OverlayState = {
    shown: [],
    settledPage: 0,
    text: "",
    visible: null,
    intended: null,
    pending: 0,
    chip: null,
  };

  const field = (): HTMLElement | null => {
    if (target === null || target.nodeId < 0) return null;
    const node = options.node(target.nodeId);
    return node !== null && node.nodeType === 1 && (node as Element).isConnected
      ? (node as HTMLElement)
      : null;
  };

  /** The field's text as the page's hash counts it, or null without one. */
  const fieldText = (): string | null => {
    const element = field();
    return element === null ? null : replayFieldText(element);
  };

  const hide = () => {
    inPlace.revert();
    line.style.display = "none";
    masks.replaceChildren();
    chip.style.display = "none";
    copy.hide();
  };

  const showChip = (text: string, near: HTMLElement | null) => {
    chip.textContent = text;
    chip.style.display = "block";
    let left = 16;
    let top = 16;
    if (near !== null) {
      const box = measureCaret(near, 0, doc);
      if (box !== null) {
        left = Math.max(8, box.box.left);
        top = Math.max(8, box.box.top - 32);
      }
    }
    chip.style.left = `${left}px`;
    chip.style.top = `${top}px`;
  };

  const draw = () => {
    const element = field();
    const password = target?.password === true;
    if (target === null) {
      hideCaret();
      caretBox = null;
      hide();
      last = { ...last, shown: [], text: "", visible: null, intended: null, pending: 0 };
      return;
    }
    /** What of the prediction may be shown: a password's as dots, as the replay has it. */
    const mask = (text: string) => (password ? "•".repeat(text.length) : text);
    const composed = mask(preedit ?? "");
    const edits = model.edits();
    // Nothing is left that the rebuilt replay may lack.
    if (edits.length === 0) hiddenUntilSettled = false;
    if (element === null) {
      // Cross-origin field, or not in the replay: only the chip can show the prediction.
      const text = mask(edits.map((edit) => edit.text).join("")) + composed;
      hideCaret();
      caretBox = null;
      if (text === "") hide();
      else showChip(text, null);
      last = {
        shown: edits.flatMap((edit) => edit.iseqs),
        settledPage: model.settledPage(),
        text,
        visible: null,
        intended: null,
        pending: edits.length,
        chip: text || null,
      };
      return;
    }
    const { start, remaining, predicted, intended } = model.project(replayFieldText(element));
    const { prefix, suffix } = commonEnds(start.text, predicted.text);
    const from = prefix;
    const to = start.text.length - suffix;
    const typed = predicted.text.slice(prefix, predicted.text.length - suffix);
    const insert = mask(typed);
    const drawn = insert + composed;
    last = {
      shown: remaining.flatMap((edit) => edit.iseqs),
      settledPage: model.settledPage(),
      text: drawn,
      visible: start.text.slice(0, from) + typed + start.text.slice(to),
      intended,
      pending: edits.length,
      chip: null,
    };
    const caretIn = (shownIn: PredictionPlace) =>
      drawCaret(element, start, predicted, from, typed.length, shownIn);
    if (hiddenUntilSettled) {
      hide();
      hideCaret();
      return;
    }
    if (drawn === "" && from === to) {
      hide();
      caretIn({ in: "replay" });
      return;
    }
    const late = remaining.some((edit) => edit.dispatch?.late === true);
    if (useCopy && !isValueField(element) && !password) {
      // The edit's text with the preedit at the caret, in place of what the replay has there.
      const at = predicted.caret;
      const pre = preedit ?? "";
      const delta = predicted.text.length - start.text.length;
      const lo = pre === "" ? from : Math.min(from, at);
      const hi = pre === "" ? from + typed.length : Math.max(from + typed.length, at);
      const style = late ? ("late" as const) : undefined;
      const runs: PatchRun[] =
        pre === ""
          ? [{ text: predicted.text.slice(lo, hi), style }]
          : [
              { text: predicted.text.slice(lo, at), style },
              { text: pre, style: "preedit" },
              { text: predicted.text.slice(at, hi), style },
            ];
      const shown =
        start.text.slice(0, lo) +
        runs.map((run) => run.text).join("") +
        start.text.slice(hi - delta);
      if (inPlace.apply(element, lo, hi - delta, runs, shown)) {
        line.style.display = "none";
        masks.replaceChildren();
        chip.style.display = "none";
        copy.hide();
        caretIn({ in: "host", at, length: pre.length });
        return;
      }
    }
    inPlace.revert();
    if (useCopy && isValueField(element)) {
      const text = {
        before: mask(start.text.slice(0, from)),
        insert,
        preedit: composed,
        after: mask(start.text.slice(to)),
        late,
      };
      if (copy.draw(element, text, predicted.caret)) {
        line.style.display = "none";
        masks.replaceChildren();
        chip.style.display = "none";
        caretIn({ in: "copy" });
        return;
      }
    }
    copy.hide();
    const caret = measureCaret(element, from, doc);
    if (caret === null || (!isValueField(element) && getComputedDirection(element) === "rtl")) {
      line.style.display = "none";
      masks.replaceChildren();
      showChip(drawn, element);
      last.chip = drawn;
      caretIn({ in: "replay" });
      return;
    }
    chip.style.display = "none";
    const style = element.ownerDocument.defaultView?.getComputedStyle(element);
    const scale = caret.scale;
    const color = style?.color ?? "#000";
    const fill = fillBehind(element);
    // Deleted text: covered with the field's own background.
    const rects = measureRects(element, from, to, doc);
    masks.replaceChildren(
      ...rects.map((rect) => {
        const mask = doc.createElement("div");
        Object.assign(mask.style, {
          position: "fixed",
          left: `${rect.left}px`,
          top: `${rect.top}px`,
          width: `${rect.width}px`,
          height: `${rect.height}px`,
          background: fill,
        });
        return mask;
      }),
    );
    const width = Math.max(1, caret.box.right - caret.box.left);
    Object.assign(line.style, {
      display: drawn === "" ? "none" : "block",
      left: `${caret.box.left}px`,
      top: `${caret.top}px`,
      width: `${width}px`,
      textIndent: `${Math.max(0, caret.left - caret.box.left)}px`,
      fontFamily: style?.fontFamily ?? "inherit",
      fontSize: `${(parseFloat(style?.fontSize ?? "16") || 16) * scale}px`,
      fontWeight: style?.fontWeight ?? "normal",
      fontStyle: style?.fontStyle ?? "normal",
      letterSpacing:
        style?.letterSpacing && style.letterSpacing !== "normal"
          ? `${(parseFloat(style.letterSpacing) || 0) * scale}px`
          : "normal",
      lineHeight: `${caret.height}px`,
      color,
    });
    inserted.textContent = insert;
    inserted.style.background = fill;
    inserted.style.textDecoration = late ? "underline dotted" : "none";
    preeditSpan.textContent = composed;
    preeditSpan.style.background = fill;
    // A prediction that runs out of the field is shown in the chip instead.
    if (caret.top + caret.height > caret.box.bottom + caret.height * 4) {
      line.style.display = "none";
      showChip(drawn, element);
      last.chip = drawn;
    }
    caretIn({ in: line.style.display === "none" ? "replay" : "line" });
  };

  const hideCaret = () => {
    caretMark.style.display = "none";
    highlight.replaceChildren();
    highlight.setAttribute("data-selected", "");
    caretKey = "";
  };

  /** The caret at `offset` of a span of the prediction line (null: not measurable). */
  const spanCaret = (span: HTMLElement, offset: number, near: CaretBox): CaretBox | null => {
    if (options.measure?.span !== undefined) {
      const at = options.measure.span(span, offset);
      return at === null ? null : { ...at, box: near.box, scale: near.scale };
    }
    const node = span.firstChild;
    if (!node || node.nodeType !== 3) return null;
    try {
      const range = doc.createRange();
      range.setStart(node, offset);
      range.collapse(true);
      let rect: DOMRect | undefined = [...range.getClientRects()].find((r) => r.height > 0);
      let left = rect?.left;
      if (rect === undefined && offset > 0) {
        range.setStart(node, offset - 1);
        range.setEnd(node, offset);
        rect = [...range.getClientRects()].filter((r) => r.height > 0).at(-1);
        left = rect?.right;
      }
      if (rect === undefined || left === undefined) return null;
      return { left, top: rect.top, height: rect.height, box: near.box, scale: near.scale };
    } catch {
      return null;
    }
  };

  /** The caret and selection, where the page reported them with every prediction applied. */
  const drawCaret = (
    element: HTMLElement,
    start: PredictedText,
    predicted: PredictedText,
    from: number,
    insertLength: number,
    shownIn: PredictionPlace,
  ) => {
    const head = predicted.caret;
    const anchor = predicted.anchor ?? head;
    const delta = predicted.text.length - start.text.length;
    const toReplay = (offset: number) =>
      shownIn.in === "host"
        ? shownIn.length > 0 && offset >= shownIn.at
          ? offset + shownIn.length
          : offset
        : offset <= from
          ? offset
          : offset >= from + insertLength
            ? Math.max(from, offset - delta)
            : from;
    let box: CaretBox | null = null;
    const near =
      shownIn.in === "copy" || shownIn.in === "line" ? measureCaret(element, from, doc) : null;
    if (near !== null && shownIn.in === "copy") {
      const point = copy.caret(head);
      if (point !== null) box = { ...point, box: near.box, scale: near.scale };
    } else if (near !== null) {
      if (preedit !== null && preeditSpan.textContent !== "")
        box = spanCaret(preeditSpan, preeditSpan.textContent!.length, near);
      else if (insertLength > 0 && head >= from && head <= from + insertLength)
        box = head === from ? near : spanCaret(inserted, head - from, near);
    }
    box ??= measureCaret(element, toReplay(head), doc);
    caretBox = box;
    if (!focused || box === null) {
      hideCaret();
      return;
    }
    const style = element.ownerDocument.defaultView?.getComputedStyle(element);
    if (anchor === head || (preedit !== null && preedit !== "")) {
      const width = Math.max(1, Math.round(box.scale * 1.5));
      const caretColor = style?.caretColor;
      const color =
        caretColor && caretColor !== "auto" && !/rgba\(.*,\s*0\)$/.test(caretColor)
          ? caretColor
          : (style?.color ?? "#000");
      const left = box.left - width / 2;
      Object.assign(caretMark.style, {
        display: "block",
        left: `${left}px`,
        top: `${box.top}px`,
        width: `${width}px`,
        height: `${box.height}px`,
        background: color,
      });
      const key = `${left},${box.top},${box.height}`;
      if (key !== caretKey) {
        // A caret that moved shows at once, then blinks again.
        caretKey = key;
        caretMark.style.animation = "none";
        void caretMark.offsetWidth;
        caretMark.style.animation = "";
      }
    } else {
      caretMark.style.display = "none";
      caretKey = "";
    }
    if (anchor !== head) {
      const lo = Math.min(anchor, head);
      const hi = Math.max(anchor, head);
      const rects =
        shownIn.in === "copy"
          ? copy.rects(lo, hi)
          : measureSelection(element, toReplay(lo), toReplay(hi), doc);
      highlight.replaceChildren(
        ...rects.map((rect) => {
          const mark = doc.createElement("div");
          Object.assign(mark.style, {
            position: "fixed",
            left: `${rect.left}px`,
            top: `${rect.top}px`,
            width: `${rect.width}px`,
            height: `${rect.height}px`,
            background: SELECTION_COLOR,
          });
          return mark;
        }),
      );
      highlight.setAttribute("data-selected", target?.password ? "" : predicted.text.slice(lo, hi));
    } else {
      highlight.replaceChildren();
      highlight.setAttribute("data-selected", "");
    }
  };

  const getComputedDirection = (element: Element) =>
    element.ownerDocument.defaultView?.getComputedStyle(element).direction ?? "ltr";

  let gapRun = 0;
  const endGapRun = () => {
    if (gapRun === 0 || !lab) return;
    lab.gapRuns.push(gapRun);
    if (lab.gapRuns.length > 10_000) lab.gapRuns.shift();
    gapRun = 0;
  };
  const tick = () => {
    frame = null;
    if (lab) {
      lab.frames += 1;
      if (last.shown.some((iseq) => iseq <= model.settledPage())) lab.doubleFrames += 1;
      const { visible, intended } = last;
      if (preedit === null && visible !== null && intended !== null && visible !== intended) {
        lab.mismatchFrames += 1;
        // A gap: what was typed last is missing from the screen (neither replay nor overlay).
        if (intended.startsWith(visible) || hiddenUntilSettled) {
          lab.gapFrames += 1;
          gapRun += 1;
        } else endGapRun();
      } else endGapRun();
    }
    model.expire(fieldText());
    draw();
    schedule();
  };
  const schedule = () => {
    if (frame !== null) return;
    if (model.edits().length === 0 && preedit === null) {
      endGapRun();
      // Nothing pending: the caret still follows the replay (a page scrolling, a field growing).
      if (focused && target !== null && idleTimer === null)
        idleTimer = setTimeout(() => {
          idleTimer = null;
          if (frame !== null) return;
          draw();
          schedule();
        }, IDLE_REDRAW_MS);
      return;
    }
    frame = doc.defaultView?.requestAnimationFrame(tick) ?? null;
  };

  const offerUndelivered = (text: string, maybe: boolean) => {
    // A press or a deletion typed nothing there is to offer.
    if (text !== "") undelivered.offer(text, maybe, target?.password === true);
  };

  const overlay: PredictOverlay = {
    setTarget(next) {
      if (next?.nodeId === target?.nodeId && next?.password === target?.password) return;
      // A password's text goes with its field: in the next one it would be drawn, and offered, as
      // that field's own.
      if (next === null || target?.password === true) model.drop();
      target = next;
      undelivered.fieldLeft();
      model.retarget(fieldText());
      draw();
      schedule();
    },
    target: () => target,
    select(anchor, head, iseq) {
      model.select(anchor, head, iseq);
      draw();
      schedule();
    },
    push(edit) {
      model.push(edit);
      draw();
      schedule();
    },
    preedit(text) {
      preedit = text === "" ? null : text;
      draw();
      schedule();
    },
    settled(ack) {
      const refused = model.settle(ack, target?.nodeId, fieldText());
      if (refused !== null) offerUndelivered(refused, false);
      if (ack.mode === "page") hiddenUntilSettled = false;
      draw();
      schedule();
    },
    connectionLost() {
      if (model.edits().length === 0) return;
      offerUndelivered(model.drop(), true);
      draw();
    },
    undelivered: offerUndelivered,
    expectFor() {
      if (target === null || target.nodeId < 0) return null;
      const element = field();
      if (element === null) return null;
      const state = model.project(replayFieldText(element)).predicted;
      const text = normalizeEditableText(state.text);
      if (target.password)
        return { node: target.nodeId, len: state.text.length, hash: "", head: "" };
      return {
        node: target.nodeId,
        len: text.length,
        hash: editHash(text),
        head: expectHead(text),
      };
    },
    predicted() {
      const element = field();
      if (element === null) return null;
      const state = model.project(replayFieldText(element)).predicted;
      return { text: state.text, caret: state.caret, anchor: state.anchor ?? state.caret };
    },
    caret() {
      if (caretBox !== null) return caretBox;
      const element = field();
      if (element === null) return null;
      const state = overlay.predicted();
      return state === null ? null : measureCaret(element, state.caret, doc);
    },
    setFocused(next) {
      if (focused === next) return;
      focused = next;
      if (!focused && idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      draw();
      schedule();
    },
    vertical(head, direction, again) {
      const element = field();
      const state = overlay.predicted();
      // What is on screen must be the text predicted (a host can show it before the replay has it).
      const shown =
        element === null || isValueField(element)
          ? null
          : normalizeEditableText(viewText(element, shownView(element)));
      if (
        element === null ||
        state === null ||
        (state.text !== replayFieldText(element) && state.text !== shown)
      )
        return null;
      try {
        const at = localCaret(element, head);
        if (at === null || at.height <= 0) return null;
        if (!again || goalX === null) goalX = at.left;
        const y = direction < 0 ? at.top - at.height / 2 : at.top + at.height * 1.5;
        const rect = element.getBoundingClientRect();
        if (y < rect.top || y > rect.bottom) return null;
        return offsetAtPoint(element, goalX, y);
      } catch {
        // A field that cannot be laid out (gone, or not a real DOM).
        return null;
      }
    },
    pending: () => model.edits().length,
    lastSelection: model.selection,
    render: draw,
    replayed() {
      // Only a prediction drawn into the replay's own nodes can be undone by what it plays (a
      // copy of a text field and the line are the overlay's own: its frame loop redraws them).
      // Once after the replay's batch of events (a microtask: before the frame is drawn).
      if (replayedQueued || inPlace.host() === null) return;
      replayedQueued = true;
      queueMicrotask(() => {
        replayedQueued = false;
        if (inPlace.host() !== null) draw();
      });
    },
    state: () => last,
    replayChanged() {
      hiddenUntilSettled = true;
      model.forgetBase();
      draw();
    },
    clear() {
      model.drop();
      model.forgetBase();
      preedit = null;
      hide();
      hideCaret();
      last = { ...last, shown: [], text: "", visible: null, intended: null, pending: 0 };
    },
    dispose() {
      overlay.clear();
      if (idleTimer !== null) clearTimeout(idleTimer);
      idleTimer = null;
      if (frame !== null) doc.defaultView?.cancelAnimationFrame(frame);
      frame = null;
      layer.remove();
    },
  };
  return overlay;
}
