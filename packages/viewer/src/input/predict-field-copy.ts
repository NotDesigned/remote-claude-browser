/**
 * A text input's or textarea's text as predicted, in a copy of the field's box laid over it (an
 * input centres its line, aligns and scrolls it: only a copy lays it out the same). Its spans hold
 * the text before the edit, what it inserts, an IME's preedit and the text after.
 */
import { frameTransform } from "./caret";

export interface CopyText {
  before: string;
  insert: string;
  preedit: string;
  after: string;
  /** The page may not have had the inserted text. */
  late: boolean;
}

/** A caret in viewer coordinates. */
interface CaretPoint {
  left: number;
  top: number;
  height: number;
}

export interface FieldCopy {
  readonly element: HTMLElement;
  /**
   * Shows `text` over `field`, scrolled so that the caret at `head` (an offset of the text without
   * the preedit) is in view. False when the field's frame cannot be reached.
   */
  draw(field: HTMLInputElement | HTMLTextAreaElement, text: CopyText, head: number): boolean;
  /** The caret at `head` of the text shown: after the preedit while there is one. */
  caret(head: number): CaretPoint | null;
  /** Rects covering [lo, hi) of the text shown. */
  rects(lo: number, hi: number): DOMRect[];
  hide(): void;
}

/** The colour behind an element: the nearest background that is not transparent. */
export function fillBehind(element: Element): string {
  let current: Element | null = element;
  while (current !== null) {
    const color = current.ownerDocument.defaultView?.getComputedStyle(current).backgroundColor;
    if (color && color !== "transparent" && !/rgba\(.*,\s*0\)$/.test(color)) return color;
    current = current.parentElement;
  }
  return "#fff";
}

export function createFieldCopy(doc: Document): FieldCopy {
  const element = doc.createElement("div");
  element.className = "proxy-ghost";
  const content = doc.createElement("div");
  const before = doc.createElement("span");
  const inserted = doc.createElement("span");
  const preedit = doc.createElement("span");
  preedit.style.textDecoration = "underline";
  const after = doc.createElement("span");
  content.append(before, inserted, preedit, after);
  element.append(content);
  Object.assign(element.style, {
    position: "fixed",
    display: "none",
    pointerEvents: "none",
    overflow: "hidden",
    boxSizing: "content-box",
    margin: "0",
    border: "0",
    transformOrigin: "0 0",
  });
  let shown: CopyText = { before: "", insert: "", preedit: "", after: "", late: false };

  /** The span `offset` of the text falls in, and where in it. */
  const spanAt = (offset: number) => {
    const from = shown.before.length;
    const to = from + shown.insert.length;
    if (offset <= from) return { span: before, offset };
    if (offset <= to) return { span: inserted, offset: offset - from };
    return { span: after, offset: offset - to };
  };

  /** Where `offset` of one of the copy's spans is (Infinity: its end), in viewer coordinates. */
  const pointIn = (
    span: HTMLElement,
    offset: number,
  ): { left: number; top: number; height: number } | null => {
    const text = span.firstChild;
    try {
      const range = doc.createRange();
      if (text !== null && text.nodeType === 3) {
        const length = (text as Text).data.length;
        range.setStart(text, Math.min(offset, length));
      } else range.setStart(span, 0);
      range.collapse(true);
      const rect = [...range.getClientRects()].find((r) => r.height > 0);
      if (rect !== undefined) return { left: rect.left, top: rect.top, height: rect.height };
      // An empty span: a zero-width mark in its place.
      const mark = doc.createElement("span");
      mark.textContent = "​";
      span.append(mark);
      const box = mark.getBoundingClientRect();
      mark.remove();
      return box.height > 0 ? { left: box.left, top: box.top, height: box.height } : null;
    } catch {
      return null;
    }
  };

  const caretPoint = (head: number) => {
    const at =
      shown.preedit !== "" ? { span: preedit, offset: shown.preedit.length } : spanAt(head);
    return pointIn(at.span, at.offset);
  };

  const draw = (
    field: HTMLInputElement | HTMLTextAreaElement,
    text: CopyText,
    head: number,
  ): boolean => {
    const view = field.ownerDocument.defaultView;
    const map = frameTransform(field.ownerDocument, doc);
    if (view === null || map === null) return false;
    const style = view.getComputedStyle(field);
    const rect = field.getBoundingClientRect();
    const textarea = field.tagName.toLowerCase() === "textarea";
    const px = (value: string) => parseFloat(value) || 0;
    const padding = {
      top: px(style.paddingTop),
      right: px(style.paddingRight),
      bottom: px(style.paddingBottom),
      left: px(style.paddingLeft),
    };
    const corner = (radius: string, border: string) => `${Math.max(0, px(radius) - px(border))}px`;
    // The content box from the border box and the computed borders and padding: an input's
    // clientLeft and clientWidth include its padding in newer Chromium (its inner editor is what
    // scrolls). A textarea's clientWidth leaves out its scrollbar, which its text does too.
    const border = {
      top: px(style.borderTopWidth),
      right: px(style.borderRightWidth),
      bottom: px(style.borderBottomWidth),
      left: px(style.borderLeftWidth),
    };
    const box = {
      width: textarea
        ? field.clientWidth - padding.left - padding.right
        : rect.width - border.left - border.right - padding.left - padding.right,
      height: textarea
        ? field.clientHeight - padding.top - padding.bottom
        : rect.height - border.top - border.bottom - padding.top - padding.bottom,
    };
    // The padding box, in the field's document, scaled as the replay is.
    Object.assign(element.style, {
      display: textarea ? "block" : "flex",
      alignItems: textarea ? "" : "center",
      left: `${map.x + (rect.left + border.left) * map.scale}px`,
      top: `${map.y + (rect.top + border.top) * map.scale}px`,
      width: `${Math.max(0, box.width)}px`,
      height: `${Math.max(0, box.height)}px`,
      paddingTop: `${padding.top}px`,
      paddingRight: `${padding.right}px`,
      paddingBottom: `${padding.bottom}px`,
      paddingLeft: `${padding.left}px`,
      transform: map.scale === 1 ? "none" : `scale(${map.scale})`,
      background: fillBehind(field),
      borderTopLeftRadius: corner(style.borderTopLeftRadius, style.borderLeftWidth),
      borderTopRightRadius: corner(style.borderTopRightRadius, style.borderRightWidth),
      borderBottomRightRadius: corner(style.borderBottomRightRadius, style.borderRightWidth),
      borderBottomLeftRadius: corner(style.borderBottomLeftRadius, style.borderLeftWidth),
      color: style.color,
      fontFamily: style.fontFamily,
      fontSize: style.fontSize,
      fontStyle: style.fontStyle,
      fontWeight: style.fontWeight,
      fontVariant: style.fontVariant,
      fontStretch: style.fontStretch,
      letterSpacing: style.letterSpacing,
      wordSpacing: style.wordSpacing,
      lineHeight: style.lineHeight,
      textTransform: style.textTransform,
      textIndent: style.textIndent,
      textAlign: style.textAlign,
      direction: style.direction,
      tabSize: style.tabSize,
      overflowWrap: textarea ? style.overflowWrap : "normal",
      wordBreak: style.wordBreak,
      whiteSpace: textarea ? "pre-wrap" : "pre",
    });
    Object.assign(content.style, {
      whiteSpace: textarea ? "pre-wrap" : "pre",
      overflow: textarea ? "visible" : "hidden",
      flex: textarea ? "" : "0 0 auto",
      width: textarea ? "" : "100%",
      minWidth: "0",
    });
    const empty = text.before + text.insert + text.preedit + text.after === "";
    const placeholder = empty ? (field.getAttribute("placeholder") ?? "") : "";
    if (placeholder !== "") {
      // An emptied field shows its placeholder again, as the page's will.
      before.textContent = "";
      after.textContent = placeholder;
      after.style.color = view.getComputedStyle(field, "::placeholder").color;
    } else {
      before.textContent = text.before;
      after.textContent = text.after;
      after.style.color = "";
    }
    inserted.textContent = text.insert;
    inserted.style.textDecoration = text.late ? "underline dotted" : "none";
    preedit.textContent = text.preedit;
    // Scrolled as the field is, then on to the caret as the page will scroll it.
    const scroller = textarea ? element : content;
    scroller.scrollLeft = field.scrollLeft;
    scroller.scrollTop = field.scrollTop;
    shown = text;
    const at = caretPoint(head);
    if (at !== null) {
      const bounds = scroller.getBoundingClientRect();
      const inset = textarea ? padding : { top: 0, right: 0, bottom: 0, left: 0 };
      const rightEdge = bounds.right - inset.right * map.scale;
      const leftEdge = bounds.left + inset.left * map.scale;
      if (at.left > rightEdge) scroller.scrollLeft += (at.left - rightEdge) / map.scale;
      else if (at.left < leftEdge) scroller.scrollLeft -= (leftEdge - at.left) / map.scale;
      const bottomEdge = bounds.bottom - inset.bottom * map.scale;
      const topEdge = bounds.top + inset.top * map.scale;
      if (at.top + at.height > bottomEdge)
        scroller.scrollTop += (at.top + at.height - bottomEdge) / map.scale;
      else if (at.top < topEdge) scroller.scrollTop -= (topEdge - at.top) / map.scale;
    }
    return true;
  };

  return {
    element,
    draw,
    caret: caretPoint,
    rects(lo, hi) {
      const point = (offset: number): [Node, number] => {
        const at = spanAt(offset);
        const text = at.span.firstChild;
        return text !== null && text.nodeType === 3
          ? [text, Math.min(at.offset, (text as Text).data.length)]
          : [at.span, 0];
      };
      try {
        const range = doc.createRange();
        range.setStart(...point(lo));
        range.setEnd(...point(hi));
        return [...range.getClientRects()].filter((rect) => rect.width > 0 && rect.height > 0);
      } catch {
        return [];
      }
    },
    hide() {
      element.style.display = "none";
    },
  };
}
